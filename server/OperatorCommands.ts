import type {
  ClientFrame,
  ClientPayloads,
  LiveDanmakuSource,
  MemoryOp,
  Payload,
  QueueAction,
  Settings,
  StageSync,
} from '../contracts/index'
import { saveSettings, saveStageState, type Config } from './config'
import type { ContextManager } from './ContextManager'
import type { Metrics } from './Metrics'
import { validateModelAssets, type ModelAssetValidation } from './modelAssets'
import type { StandaloneWSServer } from './StandaloneWSServer'

export interface OperatorDeps {
  config: Pick<Config, 'modelUrl'>
  metrics: Pick<Metrics, 'health' | 'setFaultSource' | 'clearFaultSource'>
  context: Pick<ContextManager, 'applyMemoryOp' | 'getMemorySnapshot' | 'resetDiscussion' | 'setViewerProfilesEnabled'>
  runtimeDirectory: string
  initialSettings: Settings
  initialStageState: StageSync
  voices: string[]
  flushMemory?: () => Promise<boolean>
  validateModelUrl?: (modelUrl: string) => Promise<ModelAssetValidation>
  switchDanmakuSource?: (source: LiveDanmakuSource) => Promise<void>
  controlBlivechatHost?: (action: 'start' | 'stop') => Promise<string>
  controlAstra?: (frame: ClientPayloads['ASTRA_SET']) => Promise<{ ok: boolean; message: string }>
}

interface OperatorActions extends Pick<StandaloneWSServer, 'updateSettings' | 'updateStageState'> {
  emit: StandaloneWSServer['publish']
  shuttingDown(): boolean
  interrupt(clear: boolean): Promise<void>
  controlQueue(action: QueueAction): string | null
  canPreview(voice: string): boolean
  preview(voice: string): Promise<boolean>
  memoryChanged(op: MemoryOp): void
  settingsChanged(): void
}

type Ack = (ok: boolean, message: string) => void
type CommandResult = void | { writeError: unknown }
type SettingsWrite = Payload<ClientPayloads, 'SETTINGS_SET' | 'DANMAKU_SOURCE_SET'>
  | Extract<ClientFrame, { type: 'MOOD_SET'; op: 'write' }>

/** Handles validated operator frames. The WebSocket hub serializes durable writes. */
export class OperatorCommands {
  settings: Settings
  stageState: StageSync
  discussionStartedAt = 0

  constructor(private readonly deps: OperatorDeps, private readonly actions: OperatorActions) {
    this.settings = deps.initialSettings
    this.stageState = deps.initialStageState
  }

  async handle(frame: ClientFrame, admittedByHub: boolean): Promise<CommandResult> {
    if (frame.type === 'PONG') return
    if (frame.type === 'BARGE_IN') {
      await this.actions.interrupt(frame.scope !== 'current')
      return
    }
    const ack = (ok: boolean, message: string) => {
      this.actions.emit(
        { type: 'ack', requestId: frame.requestId, ok, revision: this.settings.revision, message },
        'operator'
      )
    }
    const canDrainDuringShutdown =
      admittedByHub &&
      (frame.type === 'STAGE_SYNC' ||
        frame.type === 'SETTINGS_SET' ||
        (frame.type === 'MEMORY_OP' && frame.op !== 'flush_summary') ||
        (frame.type === 'MOOD_SET' && frame.op === 'write'))
    if (this.actions.shuttingDown() && !canDrainDuringShutdown && !(frame.type === 'MOOD_SET' && frame.op === 'read')) {
      ack(false, '服务正在关闭')
      return
    }
    if (frame.type === 'QUEUE_CONTROL') {
      const error = this.actions.controlQueue(frame)
      ack(error === null, error ?? '队列已更新')
      return
    }
    if (frame.type === 'STAGE_SYNC') return this.syncStage(frame, ack)
    if (frame.type === 'ASTRA_SET') {
      if (!this.deps.controlAstra) return ack(false, '当前运行模式不支持 Astra')
      try {
        const result = await this.deps.controlAstra(frame)
        return ack(result.ok, result.message)
      } catch (error) {
        ack(false, 'Astra 操作失败，请检查运行目录权限和内核日志。')
        console.error('astra.control', error instanceof Error ? error.name : 'unknown')
        return { writeError: error }
      }
    }
    if (frame.type === 'BLIVECHAT_HOST_SET') {
      if (!this.deps.controlBlivechatHost) {
        ack(false, '当前运行模式不支持托管 BliveChat 进程')
        return
      }
      try {
        const message = await this.deps.controlBlivechatHost(frame.action)
        ack(true, message)
      } catch (error) {
        ack(false, `${frame.action === 'start' ? '启动' : '停止'}失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    if (frame.type === 'MEMORY_READ') {
      this.actions.emit({ type: 'memory_snapshot', requestId: frame.requestId, ...this.deps.context.getMemorySnapshot() }, 'operator')
      return
    }
    if (frame.type === 'MEMORY_OP') return this.applyMemory(frame, ack)
    if (frame.type === 'MOOD_SET' && frame.op === 'read') {
      this.actions.emit({
        type: 'baseline',
        revision: this.settings.revision,
        mood_baseline: this.settings.mood_baseline,
      })
      return
    }
    if (frame.type === 'PREVIEW') {
      if (!this.actions.canPreview(frame.voice)) {
        ack(false, '直播忙或音色不可用')
        return
      }
      try {
        const ok = await this.actions.preview(frame.voice)
        ack(ok, ok ? '试听结束' : '试听未完整播放')
      } catch (error) {
        ack(false, `试听失败：${String(error)}`)
      }
      return
    }
    return this.writeSettings(frame, ack)
  }

  private async syncStage(frame: Payload<ClientPayloads, 'STAGE_SYNC'>, ack: Ack): Promise<CommandResult> {
    const previousModel = this.stageState.modelUrl || this.deps.config.modelUrl || 'default'
    if (frame.modelUrl !== undefined) {
      if (frame.modelUrl === '') {
        ack(false, '模型路径不能为空')
        return
      }
      const validate = this.deps.validateModelUrl ?? (url => validateModelAssets(url))
      const validation = await validate(frame.modelUrl)
      if (!validation.ok) {
        ack(false, `模型不可用：${validation.reason}`)
        return
      }
    }
    const targetModel = frame.modelUrl ?? previousModel
    if (
      frame.viewport !== undefined &&
      frame.viewportModelId !== undefined &&
      frame.viewportModelId !== targetModel
    ) {
      ack(false, '模型已切换，已忽略过期视口更新')
      return
    }
    if (frame.calibration !== undefined && frame.calibration.modelId !== targetModel) {
      ack(false, '模型已切换，已忽略过期校准更新')
      return
    }
    const nextStage: StageSync = {
      ...this.stageState,
      ...(frame.viewport !== undefined ? { viewport: frame.viewport } : {}),
      ...(frame.calibration !== undefined ? { calibration: frame.calibration } : {}),
      ...(frame.modelUrl !== undefined ? { modelUrl: frame.modelUrl } : {}),
    }
    const nextModel = nextStage.modelUrl || this.deps.config.modelUrl || 'default'
    if (nextModel !== previousModel) {
      if (frame.calibration === undefined && nextStage.calibration?.modelId !== nextModel) delete nextStage.calibration
      if (frame.viewport === undefined) delete nextStage.viewport
    }
    try {
      const persisted = nextStage.viewport && !nextStage.modelUrl
        ? { ...nextStage, viewportModelId: nextModel }
        : nextStage
      await saveStageState(persisted, this.deps.runtimeDirectory)
      this.deps.metrics.clearFaultSource('config_io', 'stage_state_save')
      this.deps.metrics.clearFaultSource('config_io', 'stage_state_load')
    } catch (error) {
      this.deps.metrics.setFaultSource('config_io', 'stage_state_save')
      console.error('stage-state.save', String(error))
      this.actions.emit({ type: 'health', ...this.deps.metrics.health() })
      ack(false, '舞台状态写入失败')
      return { writeError: error }
    }
    this.stageState = nextStage
    this.actions.updateStageState(this.stageState, frame.viewport ? frame.requestId : undefined)
    ack(true, '舞台状态已保存')
  }

  private async applyMemory(frame: Payload<ClientPayloads, 'MEMORY_OP'>, ack: Ack): Promise<CommandResult> {
    const result = this.deps.context.applyMemoryOp(frame)
    if (!result.ok) {
      ack(false, result.message)
      return
    }
    // Cancel before the first await, including when persistence later fails.
    this.actions.memoryChanged(frame)
    this.actions.emit({ type: 'memory_snapshot', ...this.deps.context.getMemorySnapshot() }, 'operator')
    if (frame.op !== 'flush_summary' && this.deps.flushMemory) {
      const flushed = await this.deps.flushMemory()
      if (!flushed) {
        this.actions.emit({ type: 'health', ...this.deps.metrics.health() })
        ack(false, '记忆已更新，但写入磁盘失败')
        return { writeError: new Error('memory flush failed') }
      }
    }
    ack(true, result.message)
  }

  private async writeSettings(frame: SettingsWrite, ack: Ack): Promise<CommandResult> {
    let next: Settings
    if (frame.type === 'DANMAKU_SOURCE_SET') {
      if (!this.deps.switchDanmakuSource) {
        ack(false, '当前运行模式不支持热切换弹幕源')
        return
      }
      try {
        await this.deps.switchDanmakuSource(frame.source)
      } catch (error) {
        ack(false, `切换失败：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      next = { ...this.settings, danmakuSource: frame.source, revision: this.settings.revision + 1 }
    } else {
      if (frame.revision !== this.settings.revision) {
        this.actions.updateSettings(this.settings)
        ack(false, 'revision 冲突，已返回最新配置')
        return
      }
      next =
        frame.type === 'SETTINGS_SET'
          ? { ...this.settings, ...frame.patch, revision: this.settings.revision + 1 }
          : { ...this.settings, mood_baseline: frame.mood_baseline, revision: this.settings.revision + 1 }
      if (frame.type === 'SETTINGS_SET' && frame.patch.voice !== undefined && !this.deps.voices.includes(next.voice)) {
        ack(false, '音色不可用')
        return
      }
    }

    let failure: { writeError: unknown } | undefined
    try {
      await saveSettings(next, this.deps.runtimeDirectory)
      this.deps.metrics.clearFaultSource('config_io', 'settings_save')
      this.deps.metrics.clearFaultSource('config_io', 'settings_load')
    } catch (error) {
      failure = { writeError: error }
      this.deps.metrics.setFaultSource('config_io', 'settings_save')
      console.error('settings.save', String(error))
      if (frame.type !== 'DANMAKU_SOURCE_SET') {
        this.actions.emit({ type: 'health', ...this.deps.metrics.health() })
        ack(false, '配置写入失败')
        return failure
      }
    }

    // A hot switch is already live even when persistence failed. Report both outcomes.
    if (frame.type === 'DANMAKU_SOURCE_SET') {
      this.settings = next
      this.actions.updateSettings(this.settings)
      this.actions.emit({ type: 'health', ...this.deps.metrics.health() })
      const label = frame.source === 'blivechat' ? 'BliveChat 身份码' : 'Web 直连'
      ack(true, failure === undefined ? `已切换至${label}并保存` : `已切换至${label}（配置写入失败，重启后可能恢复）`)
      return failure
    }

    if ((next.streamTopic ?? '') !== (this.settings.streamTopic ?? '') ||
        (next.streamActivity ?? '') !== (this.settings.streamActivity ?? '')) {
      this.discussionStartedAt = performance.now()
      this.deps.context.resetDiscussion(next.revision)
    }
    this.settings = next
    if (frame.type === 'SETTINGS_SET' && frame.patch.viewerProfilesEnabled !== undefined) {
      this.deps.context.setViewerProfilesEnabled(frame.patch.viewerProfilesEnabled)
    }
    this.actions.updateSettings(this.settings)
    this.actions.settingsChanged()
    ack(true, '下一轮起生效')
  }
}
