import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createWriteStream, type WriteStream } from 'node:fs'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { basename, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { shutdownMs } from '../contracts/shutdown.mjs'
import { sanitizeChildEnv } from './types'

interface LoopbackCapture {
  child: ChildProcessByStdio<Writable, Readable, null>
  closed: Promise<void>
  status: { ready: boolean; clock: number | null; error: string | null }
  devicePid: number
  launchCount: number
  captureFile: string
}

/** Manages optional --demo-audit JSONL event journaling and WASAPI process loopback capture. */
export class AuditSession {
  readonly directory: string | null
  private journal: WriteStream | null = null
  private capture: LoopbackCapture | null = null
  private readonly retiringCaptures = new Set<Promise<void>>()
  private lastDeviceLaunch = 0
  private closing: Promise<void> | null = null
  private deviceActive = false
  private tapEnded = false
  private journalBytes = 0
  private journalCapped = false
  private journalFailed = false
  private readonly journalLimit = 32 * 1024 * 1024

  constructor(enabled: boolean, runtimeDirectory: string, auditRoot = 'artifacts/audits') {
    this.directory = enabled
      ? resolve(auditRoot, basename(resolve(runtimeDirectory)), `stage-demo-${Date.now()}-${randomUUID().slice(0, 8)}`)
      : null
  }

  private assertCanOpen(): void {
    if (this.journal !== null || this.closing !== null) throw new Error('AuditSession cannot be reopened')
  }

  async open(): Promise<void> {
    if (this.directory === null) return
    this.assertCanOpen()
    await mkdir(this.directory, { recursive: true })
    this.assertCanOpen() // Another open or close may have completed during mkdir.
    this.journal = createWriteStream(`${this.directory}/events.jsonl`, { flags: 'wx' })
    this.journal.on('error', error => {
      this.journalFailed = true
      console.error('audit.io', String(error))
    })
    await once(this.journal, 'open')
  }

  get renderTapPath(): string | null {
    return this.directory === null ? null : `${this.directory}/render`
  }

  observe = (source: string, raw: Record<string, unknown>): void => {
    if (source === 'device') {
      this.deviceActive = true
      if (raw.type === 'tap_end') this.tapEnded = true
    }
    if (this.journal === null || this.journal.writableEnded || this.journalCapped || this.journalFailed ||
        (raw.type === 'control' && raw.reasoning_chunk !== undefined)) return
    const { data: _omitted, ...event } = raw
    const line = `${JSON.stringify({ ...event, source, observedAt: Date.now() })}\n`
    const bytes = Buffer.byteLength(line)
    if (this.journalBytes + bytes > this.journalLimit - 128) {
      this.journalCapped = true
      this.journal.write(`${JSON.stringify({ type: 'audit.limit', limitBytes: this.journalLimit })}\n`)
      console.error('audit.limit', this.directory)
      return
    }
    this.journalBytes += bytes
    this.journal.write(line)
  }

  onDeviceWorkerReady(devicePid: number, launchCount: number): void {
    if (this.directory === null || this.closing !== null || devicePid <= 0 || launchCount <= this.lastDeviceLaunch) return
    const captureFile = launchCount === 1 ? 'loopback.wav' : `loopback-${launchCount}.wav`
    if (this.lastDeviceLaunch > 0) {
      this.observe('loopback', { type: 'device_restarted', newDevicePid: devicePid, launchCount, captureFile })
    }
    this.lastDeviceLaunch = launchCount
    this.tapEnded = false
    const previous = this.capture
    this.capture = this.startLoopback(`${this.directory}/${captureFile}`, { devicePid, launchCount, captureFile })
    if (previous !== null) {
      const retiring = this.stopLoopback(previous).finally(() => this.retiringCaptures.delete(retiring))
      this.retiringCaptures.add(retiring)
    }
  }

  async waitForLoopback(signal: AbortSignal): Promise<void> {
    const deadline = performance.now() + 10000
    for (;;) {
      signal.throwIfAborted()
      const capture = this.capture
      if (!capture || capture.launchCount !== 1) throw new Error('回环采集进程已退出或重启')
      if (this.journalFailed || this.journalCapped) throw new Error('回环日志不可用')
      const { ready, clock, error } = capture.status
      if (error) throw new Error(error)
      // Include the full pre-turn noise reference even on a slow capture startup.
      if (ready && clock !== null && Date.now() - clock >= 200) return
      if (performance.now() >= deadline) throw new Error('回环启动超时，未取得有效格式和时钟')
      await delay(20, undefined, { signal })
    }
  }

  private startLoopback(path: string, session: Omit<LoopbackCapture, 'child' | 'closed' | 'status'>): LoopbackCapture {
    const child = spawn('build/process-loopback.exe', [String(session.devicePid), path], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: sanitizeChildEnv(),
    })
    this.deviceActive = true
    const status: LoopbackCapture['status'] = { ready: false, clock: null, error: null }
    const observe = (event: Record<string, unknown>) => {
      if (event.type === 'ready') {
        status.ready = event.pid === session.devicePid && event.sampleRate === 48000 && event.channels === 2
        if (!status.ready) status.error = '回环采集目标或音频格式不符'
      } else if (event.type === 'clock') {
        if (typeof event.startedAt === 'number' && Number.isFinite(event.startedAt)) status.clock = event.startedAt
        else status.error = '回环时钟无效'
      } else if (event.type === 'error' || event.type === 'parse_error') {
        status.error = '回环采集失败 ' + String(event.message)
      }
      this.observe('loopback', { ...event, ...session })
    }
    const reportError = (error: unknown) => observe({ type: 'error', message: String(error) })
    child.stdin.on('error', reportError)
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      try {
        observe(JSON.parse(line))
      } catch (error) {
        observe({ type: 'parse_error', message: String(error) })
      }
    })
    lines.on('error', error => {
      reportError(error)
      lines.close()
    })
    const closed = new Promise<void>(resolve => {
      child.once('close', () => {
        lines.close()
        if (this.capture?.child === child) this.capture = null
        resolve()
      })
      child.on('error', reportError)
    })
    return { ...session, child, closed, status }
  }

  close(): Promise<void> {
    return this.closing ??= this.finish()
  }

  private async stopLoopback({ child, closed, devicePid, launchCount, captureFile }: LoopbackCapture): Promise<void> {
    child.stdin.end()
    const stop = setTimeout(() => {
      this.observe('loopback', { type: 'error', message: 'capture shutdown timed out', devicePid, launchCount, captureFile })
      child.kill('SIGKILL')
    }, 2000)
    const deadline = new AbortController()
    try {
      await Promise.race([closed, delay(shutdownMs.auditCapture, undefined, { signal: deadline.signal }).then(() => {
        child.stdin.destroy()
        child.stdout.destroy()
        child.unref()
      })])
    } finally {
      clearTimeout(stop)
      deadline.abort()
    }
  }

  private async finish(): Promise<void> {
    const capture = this.capture
    await Promise.all([...this.retiringCaptures, capture === null ? Promise.resolve() : this.stopLoopback(capture)])
    const journal = this.journal
    if (journal === null) return
    const deadline = Date.now() + shutdownMs.auditTap
    while (this.deviceActive && !this.tapEnded && !this.journalFailed && Date.now() < deadline) await delay(20)
    if (this.journalFailed || journal.writableFinished || journal.destroyed) return
    const finished = once(journal, 'finish')
    journal.end()
    await finished
  }
}
