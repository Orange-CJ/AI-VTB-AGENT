import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { shutdownMs } from '../contracts/shutdown.mjs'
import { sanitizeChildEnv } from './types'
/** 只负责进程 IO；各协议由具体入口解析，stdout 严禁混入日志。 */
export class WorkerProcess {
  child!: ChildProcessWithoutNullStreams
  private completion!: Promise<void>
  stdoutDrained!: Promise<void>
  private closing: Promise<void> | null = null
  private pluginPid: number | null = null
  get pid(): number | null {
    return this.options.pluginJobPython ? this.pluginPid : this.child?.pid ?? null
  }
  private readonly pendingWrites = new Set<(error: Error) => void>()
  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly onLine: (raw: unknown) => Promise<void>,
    private readonly onExit: (reason: string) => void,
    private readonly secrets: Record<string, string> = {},
    private readonly options: {
      cwd?: string
      isolatedEnv?: boolean
      pluginJobPython?: string
      maxFrameBytes?: number
      writeTimeoutMs?: number
      stderr?: Writable
      stderrMaxBytesPerSec?: number
    } = {}
  ) {}
  start(): void {
    const env: NodeJS.ProcessEnv = this.options.isolatedEnv ? {} :
      { ...sanitizeChildEnv(), PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' }
    for (const [key, value] of Object.entries(this.secrets)) {
      if (key.toLowerCase() === 'path') {
        const existingKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH'
        env[existingKey] = value
      } else {
        env[key] = value
      }
    }
    const python = this.options.pluginJobPython
    const args = python
      ? ['-I', '-S', fileURLToPath(new URL('../workers/plugin-job.py', import.meta.url)), this.command, ...this.args]
      : this.args
    this.child = spawn(python ?? this.command, args, {
      windowsHide: true,
      stdio: python ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      env,
      cwd: this.options.cwd,
    })
    this.completion = new Promise<void>(resolve => {
      this.child.once('close', () => resolve())
      this.child.on('error', () => {
        if (this.child.pid === undefined) resolve()
      })
    })
    const { stderr = process.stderr, stderrMaxBytesPerSec } = this.options
    let stderrWindowEndsAt = 0
    let stderrBytesLeft = stderrMaxBytesPerSec ?? Infinity
    let droppedStderrBytes = 0
    // Drain worker stderr even when the log sink is slow, so diagnostics cannot stall worker IPC.
    this.child.stderr.on('data', (data: Buffer) => {
      if (stderr.destroyed || stderr.writableEnded) return
      if (stderrMaxBytesPerSec !== undefined) {
        const now = performance.now()
        if (now >= stderrWindowEndsAt) {
          stderrWindowEndsAt = now + 1000
          stderrBytesLeft = stderrMaxBytesPerSec
        }
      }
      if (stderr.writableNeedDrain || data.length > stderrBytesLeft) {
        droppedStderrBytes += data.length
        return
      }
      if (droppedStderrBytes > 0) {
        const marker = `\n[worker stderr dropped ${droppedStderrBytes} bytes]\n`
        stderr.write(marker)
        droppedStderrBytes = 0
        // Charge the marker to the same window so repeated notices cannot flood the sink.
        stderrBytesLeft -= marker.length
        if (stderr.destroyed || stderr.writableEnded) return
        if (stderr.writableNeedDrain) {
          droppedStderrBytes += data.length
          return
        }
      }
      stderr.write(data)
      stderrBytesLeft -= data.length
    })
    this.child.stdin.on('error', error => this.onExit(String(error)))
    this.child.on('error', error => this.onExit(String(error)))
    let supervisorFailed = false
    this.child.once('exit', (code, signal) => {
      const report = () => {
        if (!supervisorFailed) this.onExit(`exit=${code} signal=${signal}`)
      }
      // An early exit can precede the launch diagnostic on fd 3. Close drains it.
      if (python && this.pluginPid === null) void this.completion.then(report)
      else report()
    })
    if (python && this.child.pid !== undefined) {
      // The supervisor alone gets fd 3. The host owns it for this generation.
      const control = this.child.stdio[3]!
      let status = ''
      control.on('error', error => this.onExit('plugin supervisor: ' + String(error)))
      const readStatus = (chunk: Buffer) => {
        status += chunk.toString('ascii')
        if (!status.includes('\n')) return
        control.off('data', readStatus)
        const line = status.trim()
        if (/^[1-9]\d*$/u.test(line)) this.pluginPid = Number(line)
        else {
          supervisorFailed = true
          this.onExit(line)
        }
      }
      control.on('data', readStatus)
    }
    this.stdoutDrained = this.consume(this.boundedLines(this.options.maxFrameBytes ?? 1048576))
  }
  private async *boundedLines(maxBytes: number): AsyncGenerator<string> {
    const parts: Buffer[] = []
    let bytes = 0
    for await (const chunk of this.child.stdout as AsyncIterable<Buffer>) {
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start)
        const end = newline === -1 ? chunk.length : newline
        bytes += end - start
        if (bytes > maxBytes) throw new Error('oversized worker frame')
        if (end > start) parts.push(chunk.subarray(start, end))
        if (newline === -1) break
        const line = Buffer.concat(parts, bytes).toString('utf8')
        parts.length = 0
        bytes = 0
        start = newline + 1
        yield line
      }
    }
    if (bytes !== 0) throw new Error('unterminated worker frame')
  }
  private async consume(lines: AsyncIterable<string>): Promise<void> {
    try {
      for await (const line of lines) {
        let raw: unknown
        try {
          raw = JSON.parse(line)
        } catch (error) {
          this.onExit(`invalid JSONL: ${String(error)}`)
          void this.close()
          return
        }
        await this.onLine(raw)
      }
    } catch (error) {
      this.onExit(`worker protocol/IO: ${String(error)}`)
      void this.close()
    }
  }
  async send(message: object): Promise<void> {
    if (this.closing !== null) throw new Error('worker is closing')
    const child = this.child
    const { stdin } = child
    const { writeTimeoutMs } = this.options
    const line = JSON.stringify(message) + '\n'
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const closed = () => finish(new Error('worker stdin closed before write completed'))
      const finish = (error?: Error | null) => {
        if (!this.pendingWrites.delete(finish)) return
        stdin.off('close', closed)
        child.off('exit', closed)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      stdin.once('close', closed)
      child.once('exit', closed)
      this.pendingWrites.add(finish)
      if (writeTimeoutMs !== undefined) {
        timer = setTimeout(() => finish(new Error(`worker stdin write timeout after ${writeTimeoutMs} ms`)), writeTimeoutMs)
      }
      try {
        stdin.write(line, finish)
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
  close(): Promise<void> {
    if (this.closing !== null) return this.closing
    const child = this.child
    if (child === undefined) return Promise.resolve()
    const error = new Error('worker closed before write completed')
    for (const finish of this.pendingWrites) finish(error)
    this.closing = (async () => {
      const completed = this.completion.then(() => true)
      const { pid } = child
      if (pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          child.stdin.end()
        } catch {}
        if (await Promise.race([completed, delay(shutdownMs.workerStop, false, { ref: false })])) return
        if (child.exitCode === null && child.signalCode === null) {
          // A supervised plugin's job dies with the supervisor handle. Never
          // look up the previous generation or its children by numeric PID.
          if (process.platform === 'win32' && !this.options.pluginJobPython) {
            const taskkill = process.env.SystemRoot
              ? join(process.env.SystemRoot, 'System32', 'taskkill.exe')
              : 'taskkill'
            await new Promise<void>(resolve => {
              execFile(taskkill, ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                timeout: shutdownMs.taskkill,
                env: sanitizeChildEnv(),
              }, error => {
                if (error && error.code !== 128) console.error('worker.taskkill', String(error))
                resolve()
              })
            })
          }
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL')
            } catch (error) {
              console.error('worker.kill', pid, String(error))
            }
          }
        }
      }
      if (await Promise.race([completed, delay(shutdownMs.workerDrain, false, { ref: false })])) return
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      if (this.options.pluginJobPython) child.stdio[3]?.destroy()
      child.unref()
      if (this.options.pluginJobPython && child.exitCode === null && child.signalCode === null)
        throw new Error('plugin supervisor shutdown timeout')
    })()
    return this.closing
  }
}
