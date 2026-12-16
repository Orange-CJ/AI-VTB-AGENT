import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createWriteStream, statSync, type WriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type { BliveChatHostState, BliveChatHostStatus } from '../contracts/index'
import { defaultBlivechatPort } from './config-source.mjs'
import { sanitizeChildEnv } from './types'

export type BliveChatStartOutcome = 'started' | 'already_running' | 'external'
export type BliveChatStopOutcome = 'stopped' | 'already_stopped'
type HostProbe = 'offline' | 'blivechat' | 'occupied'

export interface BliveChatHostManagerDeps {
  executablePath: string | null
  port?: number
  runtimeDirectory: string
  onStatusChange?: (status: BliveChatHostStatus) => void
  probeUrl?: (url: string, signal: AbortSignal) => Promise<HostProbe>
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  killTree?: (child: ChildProcess) => Promise<void>
  startTimeoutMs?: number
  pollIntervalMs?: number
  stopTimeoutMs?: number
}

function isFileSafe(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

/** Resolves explicit executable path or infers the host executable beside the live2d-input plugin. */
export function resolveBliveChatExecutable(
  explicitPath?: string | null,
  blivechatConfigPath?: string | null
): string | null {
  const trimmedExplicit = explicitPath?.trim()
  if (trimmedExplicit) return resolve(trimmedExplicit)
  const trimmedConfig = blivechatConfigPath?.trim()
  if (!trimmedConfig) return null
  const binaryName = process.platform === 'win32' ? 'blivechat.exe' : 'blivechat'
  const inferred = resolve(dirname(resolve(trimmedConfig)), '../../..', binaryName)
  return isFileSafe(inferred) ? inferred : null
}

async function defaultProbeUrl(url: string, signal: AbortSignal): Promise<HostProbe> {
  let response: Response
  try {
    response = await fetch(new URL('/api/plugin/plugins', url), { signal, redirect: 'manual' })
  } catch {
    return 'offline'
  }
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json')) {
    await response.body?.cancel().catch(() => {})
    return 'occupied'
  }
  try {
    const body: unknown = await response.json()
    if (body !== null && typeof body === 'object' && 'plugins' in body && Array.isArray(body.plugins) &&
        body.plugins.every(plugin => plugin !== null && typeof plugin === 'object' &&
          typeof plugin.id === 'string' && typeof plugin.enabled === 'boolean' &&
          typeof plugin.isStarted === 'boolean' && typeof plugin.isConnected === 'boolean')) return 'blivechat'
  } catch {
    return 'occupied'
  }
  return 'occupied'
}

interface ChildSpawnWindow {
  minStartMs: number
  maxStartMs: number
}

const childSpawnWindows = new WeakMap<ChildProcess, ChildSpawnWindow>()

function resolvePwshExecutable(): string | null {
  const candidates: string[] = []
  for (const base of [process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files']) {
    if (!base) continue
    const candidate = join(base, 'PowerShell', '7', 'pwsh.exe')
    if (!candidates.includes(candidate) && isFileSafe(candidate)) return candidate
    if (!candidates.includes(candidate)) candidates.push(candidate)
  }
  if (process.env.LOCALAPPDATA) {
    // Store/WinGet app execution aliases can reject statSync with EACCES; let execFile probe directly.
    return join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe')
  }
  return null
}

export function isTaskkillProcessNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 128
}

async function defaultKillTree(child: ChildProcess, stopTimeoutMs = 2500): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    // taskkill /T may block when Windows management services are unavailable.
    // PowerShell 7 can terminate a process tree directly via .NET.
    const env = sanitizeChildEnv()
    const now = Date.now()
    const spawnWindow = childSpawnWindows.get(child) ?? { minStartMs: 0, maxStartMs: now }
    const deadlineMs = now + Math.max(800, stopTimeoutMs - 300)
    const pwshPath = resolvePwshExecutable()
    if (pwshPath !== null) {
      const pwshTimeout = Math.min(1200, Math.max(400, Math.floor((deadlineMs - Date.now()) * 0.55)))
      const script = [
        "$ErrorActionPreference = 'Stop'",
        'try { $p = [Diagnostics.Process]::GetProcessById([int]$env:BLIVE_CHILD_PID) } catch [ArgumentException] { exit 0 }',
        'try {',
        '  if ($p.HasExited) { exit 0 }',
        '  $started = ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()',
        '  if ($started -ge [long]$env:BLIVE_MIN_START_MS -and $started -le [long]$env:BLIVE_MAX_START_MS) { $p.Kill($true) }',
        '} catch [InvalidOperationException] { exit 0 }',
      ].join('; ')
      const stopped = await new Promise<boolean>(done => {
        execFile(pwshPath, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
          env: {
            ...env,
            BLIVE_CHILD_PID: String(child.pid),
            BLIVE_MIN_START_MS: String(spawnWindow.minStartMs),
            BLIVE_MAX_START_MS: String(spawnWindow.maxStartMs),
          },
          windowsHide: true,
          timeout: pwshTimeout,
        }, error => done(!error))
      })
      if (stopped || child.exitCode !== null || child.signalCode !== null) return
    }
    const taskkillTimeout = Math.max(400, deadlineMs - Date.now())
    await new Promise<void>((resolveKill, rejectKill) => {
      execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { env, windowsHide: true, timeout: taskkillTimeout }, error => {
          if (!error || isTaskkillProcessNotFound(error)) resolveKill()
          else rejectKill(error)
        })
    })
    return
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGTERM')
    } catch {}
  }
  await Promise.race([
    new Promise<void>(resolveExit => child.once('close', () => resolveExit())),
    delay(1500, undefined, { ref: false }),
  ])
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

/** Manages an optional local BliveChat child process tree and cleans it up on kernel shutdown. */
export class BliveChatHostManager {
  readonly executablePath: string | null
  readonly port: number
  readonly available: boolean
  readonly baseUrl: string
  private readonly probeUrl: NonNullable<BliveChatHostManagerDeps['probeUrl']>
  private readonly spawnProcess: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  private readonly killTree: (child: ChildProcess) => Promise<void>
  private readonly startTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly stopTimeoutMs: number

  private state: BliveChatHostState = 'stopped'
  private managed = false
  private pid: number | null = null
  private error: string | undefined
  private child: ChildProcess | null = null
  private childExited = true
  private childDone: Promise<void> = Promise.resolve()
  private readonly pendingLogs = new Set<WriteStream>()
  private serial: Promise<void> = Promise.resolve()
  private startAbort: AbortController | null = null
  private closed = false
  private closing: Promise<void> | null = null

  constructor(private readonly deps: BliveChatHostManagerDeps) {
    this.executablePath = deps.executablePath?.trim() ? resolve(deps.executablePath.trim()) : null
    this.port = deps.port ?? defaultBlivechatPort
    this.available = Boolean(this.executablePath && isFileSafe(this.executablePath))
    this.baseUrl = `http://127.0.0.1:${this.port}`
    this.probeUrl = deps.probeUrl ?? defaultProbeUrl
    this.spawnProcess = deps.spawnProcess ?? ((command, args, options) => spawn(command, args, options))
    this.startTimeoutMs = deps.startTimeoutMs ?? 30000
    this.pollIntervalMs = deps.pollIntervalMs ?? 250
    this.stopTimeoutMs = deps.stopTimeoutMs ?? 2500
    this.killTree = deps.killTree ?? (child => defaultKillTree(child, this.stopTimeoutMs))
  }

  get status(): BliveChatHostStatus {
    return {
      available: this.available,
      state: this.state,
      url: this.available || this.state === 'external' ? this.baseUrl : null,
      managed: this.managed,
      pid: this.pid,
      ...(this.error !== undefined ? { error: this.error } : {}),
    }
  }

  private emitStatus(): void {
    this.deps.onStatusChange?.(this.status)
  }

  private async probeWithTimeout(timeoutMs: number, signal?: AbortSignal): Promise<HostProbe> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    return this.probeUrl(this.baseUrl, combined)
  }

  private isIdle(): boolean {
    return this.child === null && this.state !== 'starting' && this.state !== 'stopping' && !this.closed
  }

  async refreshProbe(): Promise<BliveChatHostStatus> {
    if (!this.isIdle()) {
      return this.status
    }
    const probe = await this.probeWithTimeout(500)
    if (!this.isIdle()) {
      return this.status
    }
    if (probe === 'blivechat') {
      const changed = this.state !== 'external' || this.error !== undefined
      this.state = 'external'
      this.managed = false
      this.pid = null
      this.error = undefined
      if (changed) this.emitStatus()
    } else if (this.state === 'external') {
      this.state = 'stopped'
      this.managed = false
      this.pid = null
      this.emitStatus()
    }
    return this.status
  }

  private setStopped(error?: string): void {
    this.child = null
    this.childExited = true
    this.state = 'stopped'
    this.managed = false
    this.pid = null
    this.error = error
    this.emitStatus()
  }

  private async stopChild(child: ChildProcess, startupError?: string): Promise<void> {
    if (this.childExited || child.exitCode !== null || child.signalCode !== null) {
      this.setStopped(startupError)
      return
    }
    this.state = 'stopping'
    this.error = undefined
    this.emitStatus()
    const deadline = new AbortController()
    const stopAttempt = this.killTree(child).then(() => this.childDone)
    stopAttempt.catch(() => {})
    try {
      await Promise.race([
        stopAttempt,
        delay(this.stopTimeoutMs, undefined, { signal: deadline.signal }).then(() => {
          throw new Error(`等待 BliveChat 进程退出超时（PID ${child.pid}）`)
        }),
      ])
    } catch (error) {
      if (this.childExited) {
        this.setStopped(startupError)
        return
      }
      this.state = 'error'
      this.error = error instanceof Error ? error.message : String(error)
      this.emitStatus()
      throw error
    } finally {
      deadline.abort()
    }
    this.setStopped(startupError)
  }

  start(): Promise<BliveChatStartOutcome> {
    const task = this.serial.catch(() => {}).then(async (): Promise<BliveChatStartOutcome> => {
      if (this.closed) throw new Error('内核正在关闭')
      if (this.child !== null) {
        if (this.state === 'running') return 'already_running'
        throw new Error('仍有受管 BliveChat 进程，请重试停止')
      }
      const probe = await this.probeWithTimeout(600)
      if (this.closed) throw new Error('内核正在关闭')
      if (probe === 'occupied') throw new Error(`端口 ${this.port} 已被其他 HTTP 服务占用`)
      if (probe === 'blivechat') {
        this.state = 'external'
        this.managed = false
        this.pid = null
        this.error = undefined
        this.emitStatus()
        return 'external'
      }
      if (!this.available || this.executablePath === null) {
        throw new Error('未找到本地 blivechat.exe，请先在 config.local.json 配置 blivechatExecutable')
      }

      this.state = 'starting'
      this.managed = true
      this.pid = null
      this.error = undefined
      this.emitStatus()

      const abort = new AbortController()
      this.startAbort = abort
      let openingLog: WriteStream | null = null
      try {
        await mkdir(this.deps.runtimeDirectory, { recursive: true })
        abort.signal.throwIfAborted()
        const logStream = createWriteStream(join(this.deps.runtimeDirectory, 'blivechat-host.log'), { flags: 'a' })
        openingLog = logStream
        logStream.on('error', error => console.error('blivechat.log', String(error)))
        const opening = AbortSignal.any([abort.signal, AbortSignal.timeout(this.startTimeoutMs)])
        await new Promise<void>((resolveWrite, rejectWrite) => {
          const cancel = () => rejectWrite(opening.reason)
          opening.addEventListener('abort', cancel, { once: true })
          logStream.write(`\n--- blivechat launch ${new Date().toISOString()} ---\n`, error => {
            opening.removeEventListener('abort', cancel)
            if (error) rejectWrite(error)
            else resolveWrite()
          })
        })
        abort.signal.throwIfAborted()

        const env = { ...sanitizeChildEnv(), PYTHONIOENCODING: 'utf-8' }
        const spawnBeforeMs = Date.now()
        const child = this.spawnProcess(this.executablePath, ['--host', '127.0.0.1', '--port', String(this.port)], {
          cwd: dirname(this.executablePath),
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const spawnAfterMs = Date.now()
        childSpawnWindows.set(child, { minStartMs: spawnBeforeMs - 2000, maxStartMs: spawnAfterMs + 2000 })
        this.child = child
        this.childExited = false
        openingLog = null
        this.pendingLogs.add(logStream)
        logStream.once('close', () => this.pendingLogs.delete(logStream))
        this.pid = child.pid ?? null
        let spawnError: Error | null = null
        let stderrTail = ''
        let droppedBytes = 0
        const reportDrops = () => {
          if (!droppedBytes || logStream.destroyed || logStream.writableEnded) return
          logStream.write(`\n[blivechat.log dropped ${droppedBytes} bytes]\n`)
          droppedBytes = 0
        }
        logStream.on('drain', reportDrops)
        this.childDone = new Promise<void>(resolveDone => {
          // Descendants can inherit the pipes. Only the parent owns this launch.
          let drainTimer: ReturnType<typeof setTimeout>
          const exited = (code: number | null, signal: NodeJS.Signals | null) => {
            resolveDone()
            if (this.child !== child) return
            this.childExited = true
            if (this.state === 'running' || this.state === 'error') {
              this.setStopped(`BliveChat 进程已退出（code=${code} signal=${signal}）`)
            }
          }
          child.once('exit', (code, signal) => {
            exited(code, signal)
            drainTimer = setTimeout(() => {
              child.stdout?.destroy()
              child.stderr?.destroy()
            }, 250)
            drainTimer.unref()
          })
          child.once('close', (code, signal) => {
            clearTimeout(drainTimer)
            reportDrops()
            logStream.end()
            exited(code, signal)
          })
          child.on('error', error => {
            spawnError = error
            if (!logStream.destroyed && !logStream.writableEnded) logStream.write(`spawn error: ${String(error)}\n`)
            if (child.pid === undefined) exited(null, null)
          })
        })
        // Keep draining both pipes even when the shared log file stalls.
        const writeLog = (chunk: Buffer) => {
          if (logStream.destroyed || logStream.writableEnded) return
          if (logStream.writableNeedDrain) droppedBytes += chunk.length
          else logStream.write(chunk)
        }
        child.stdout?.on('data', writeLog)
        child.stderr?.on('data', chunk => {
          writeLog(chunk)
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-400)
        })

        const deadline = Date.now() + this.startTimeoutMs
        while (Date.now() < deadline) {
          abort.signal.throwIfAborted()
          const probe = await this.probeWithTimeout(800, abort.signal)
          abort.signal.throwIfAborted()
          if (spawnError !== null) {
            throw spawnError
          }
          if (child.exitCode !== null || child.signalCode !== null) {
            const detail = stderrTail.trim() ? `：${stderrTail.trim()}` : ''
            throw new Error(`BliveChat 启动后提前退出（code=${child.exitCode}）${detail}`)
          }
          if (probe === 'blivechat') {
            this.state = 'running'
            this.emitStatus()
            return 'started'
          }
          await delay(this.pollIntervalMs, undefined, { signal: abort.signal, ref: false })
        }
        throw new Error('等待 BliveChat 启动超时（请查看 runtime/blivechat-host.log）')
      } catch (error) {
        openingLog?.destroy()
        const cause = abort.signal.aborted ? abort.signal.reason : error
        const message = this.closed ? undefined : cause instanceof Error ? cause.message : String(cause)
        if (this.child !== null) await this.stopChild(this.child, message)
        else this.setStopped(message)
        throw cause
      } finally {
        if (this.startAbort === abort) this.startAbort = null
      }
    })
    this.serial = task.then(
      () => {},
      () => {}
    )
    return task
  }

  stop(): Promise<BliveChatStopOutcome> {
    const task = this.serial.catch(() => {}).then(async (): Promise<BliveChatStopOutcome> => {
      if (this.child === null) {
        if (await this.probeWithTimeout(500) === 'blivechat') {
          this.state = 'external'
          this.managed = false
          this.pid = null
          this.error = undefined
          this.emitStatus()
          throw new Error('当前 BliveChat 由外部手动启动，为避免误关请自行关闭')
        }
        const changed = this.state !== 'stopped' || this.error !== undefined
        this.state = 'stopped'
        this.managed = false
        this.pid = null
        this.error = undefined
        if (changed) this.emitStatus()
        return 'already_stopped'
      }

      await this.stopChild(this.child)
      return 'stopped'
    })
    this.serial = task.then(
      () => {},
      () => {}
    )
    return task
  }

  close(): Promise<void> {
    if (this.closing !== null) return this.closing
    this.closing = (async () => {
      this.closed = true
      this.startAbort?.abort(new Error('内核正在关闭'))
      await this.serial.catch(() => {})
      if (this.child !== null) await this.stopChild(this.child)
      else this.setStopped()
      // Releasing the PID on exit must not let managed shutdown cut off the final log writes.
      if (!this.pendingLogs.size) return
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), this.stopTimeoutMs)
      try {
        await Promise.all([...this.pendingLogs].map(async log => {
          try {
            await finished(log, { cleanup: true, signal: deadline.signal })
          } catch (error) {
            console.error('blivechat.log', deadline.signal.aborted ? '等待日志写入超时' : String(error))
            log.destroy()
          }
        }))
      } finally {
        clearTimeout(timer)
      }
    })().catch(error => {
      this.closing = null
      throw error
    })
    return this.closing
  }
}
