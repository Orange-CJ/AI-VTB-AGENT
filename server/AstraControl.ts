import childProcess from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { astraModelPattern, type AstraStatus, type ClientPayloads } from '../contracts/index'
import { astraOptions, astraProcess, hasAstraCredentials, type Astra } from './Astra'
import { writeJsonAtomic } from './config'

type Preferences = Pick<AstraStatus, 'enabled' | 'model'>
const filename = 'astra.json'

/** Only the operator's opt-in and model ID belong to the instance. Never accept a Codex home over WS. */
export async function loadAstraControl(runtime: string, hasKey: boolean, env = process.env,
  lifecycle?: { signal: AbortSignal; publish: () => void }) {
  const model = env.VTUBER_ASTRA_MODEL?.trim()
  let prefs: Preferences = {
    enabled: env.VTUBER_ASTRA_ENABLED === '1',
    model: model && astraModelPattern.test(model) ? model : '',
  }
  let revision = 0
  let writing = false
  let issue = ''
  try {
    const raw = JSON.parse(await readFile(join(runtime, filename), 'utf8'))
    if (typeof raw?.enabled !== 'boolean' || typeof raw.model !== 'string' ||
        (!astraModelPattern.test(raw.model) && (raw.enabled || raw.model !== ''))) throw Error('invalid')
    prefs = { enabled: raw.enabled, model: raw.model }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      prefs.enabled = false
      issue = '无法读取 astra.json，已停用。请重新保存设置。'
      console.error('astra.settings.read')
    }
  }

  const home = env.VTUBER_ASTRA_HOME?.trim() || (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'vtuber-astra') : '')
  let login: AstraStatus['login'] = hasAstraCredentials(home) ? 'stored' : 'missing'
  const options = (id: string) => astraOptions({
    VTUBER_ASTRA_ENABLED: '1', VTUBER_ASTRA_MODEL: id, VTUBER_ASTRA_HOME: home,
    VTUBER_ASTRA_KEYWORDS: env.VTUBER_ASTRA_KEYWORDS,
  })
  const config = prefs.enabled && hasKey ? options(prefs.model) : undefined
  const homeIssue = '请先完成独立登录。自定义目录必须与现用 Codex 隔离。'
  const keyIssue = '需要配置备用回复模型的密钥后重启内核。'
  if (prefs.enabled && !config) {
    issue = !hasKey ? keyIssue : !prefs.model ? '请填写模型 ID。' : homeIssue
    console.warn('astra.disabled', issue)
  }

  function startLogin() {
    let isolated
    try { isolated = astraProcess(home, true) }
    catch (error) {
      return { ok: false, message: error instanceof Error && error.message === 'cli'
        ? '找不到 Codex CLI，请检查 PATH 或 npm 安装后重试。'
        : '独立目录不可用，请检查目录权限和隔离设置。' }
    }
    // The CLI opens the browser itself. Never put OAuth links or account details in logs or frames.
    const child = childProcess.spawn(isolated.executable, ['-c', 'cli_auth_credentials_store="file"', '-c', 'analytics.enabled=false',
      '-c', 'check_for_update_on_startup=false', 'login'], {
      cwd: isolated.cwd, env: isolated.env, windowsHide: true, stdio: 'ignore', timeout: 240_000, signal: lifecycle?.signal,
    })
    login = 'waiting'
    let settled = false
    function finish(code: number | null) {
      if (settled || lifecycle?.signal.aborted) return
      settled = true
      login = code === 0 && hasAstraCredentials(home) ? 'success' : 'failed'
      if (login === 'success' && issue === homeIssue) issue = ''
      lifecycle?.publish()
    }
    child.once('error', () => {
      if (lifecycle?.signal.aborted) return
      console.error('astra.login.spawn_failed')
      finish(null)
    })
    child.once('close', finish)
    return { ok: true, message: '' }
  }

  return {
    config,
    status(astra?: Astra): AstraStatus {
      return { ...prefs, revision, issue, login, state: astra?.state ?? 'off', runningModel: config?.model ?? '' }
    },
    async control(frame: ClientPayloads['ASTRA_SET'], astra: Astra | undefined, persona: string, busy: boolean) {
      if (writing) return { ok: false, message: '正在保存 Astra 设置，请稍后重试。' }
      if (frame.revision !== revision) return { ok: false, message: '设置已变化，请核对后重试。' }
      if (login === 'waiting') return { ok: false, message: '请先在浏览器完成独立登录。' }
      if (frame.action === 'login') {
        if (lifecycle?.signal.aborted) return { ok: false, message: '内核正在退出。' }
        if (busy || (astra && astra.state !== 'fallback')) return { ok: false, message: '请在空闲且 Astra 未连接时登录。' }
        return startLogin()
      }
      if (frame.action === 'reload') {
        if (!astra || !prefs.enabled || config?.model !== prefs.model)
          return { ok: false, message: '请先重启内核应用已保存的设置。' }
        if (busy) return { ok: false, message: '当前轮结束后再重载。' }
        if (!astra.reload(persona)) return { ok: false, message: '正在预热、关闭或等待额度恢复。' }
        return { ok: true, message: '已开始重载，预热完成前由备用模型回复。' }
      }
      if (frame.enabled && !hasKey) return { ok: false, message: keyIssue }
      if (frame.enabled && !options(frame.model)) return { ok: false, message: homeIssue }
      const next = { enabled: frame.enabled, model: frame.model }
      writing = true
      try {
        await writeJsonAtomic(runtime, filename, 'astra', next, 'astra.temp_cleanup')
        prefs = next
        revision++
        issue = ''
      } finally {
        writing = false
      }
      const restart = (prefs.enabled ? prefs.model : '') !== (config?.model ?? '')
      return { ok: true, message: restart ? '已保存，请重启内核生效。' : '已保存。' }
    },
  }
}
