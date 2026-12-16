import { execFile, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kernelGraceMs, shutdownMs } from '../contracts/shutdown.mjs'
import { parseLaunchArgs, parseSpeakArgs } from '../server/config-source.mjs'

/**
 * @param {Pick<import('node:child_process').ChildProcess, 'exitCode' | 'signalCode' | 'kill'> & { pid?: number } & Pick<import('node:events').EventEmitter, 'once' | 'off'>} child
 * @param {{
 *   platform?: NodeJS.Platform,
 *   audit?: boolean,
 *   forceKillMs?: number,
 *   signals?: Pick<import('node:events').EventEmitter, 'on' | 'off'>,
 *   sharedConsole?: boolean,
 *   killTree?: (pid: number, onFallback: () => void) => void,
 * }} [options]
 */
export function attachChildSignals(
  child,
  {
    platform = process.platform,
    audit = false,
    forceKillMs = kernelGraceMs(audit),
    signals = process,
    sharedConsole = platform === 'win32' || Boolean(process.stdin?.isTTY),
    killTree,
  } = {}
) {
  const alive = () => child.exitCode === null && child.signalCode === null
  let forceKillTimer
  const killDirect = () => {
    if (!alive()) return
    try {
      if (platform === 'win32') child.kill()
      else child.kill('SIGKILL')
    } catch {}
  }
  const forceKill = () => {
    if (!alive()) return
    if (platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      if (killTree) {
        killTree(child.pid, killDirect)
        return
      }
      const taskkill = process.env.SystemRoot
        ? join(process.env.SystemRoot, 'System32', 'taskkill.exe')
        : 'taskkill'
      execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: shutdownMs.taskkill }, () => {
        if (alive()) killDirect()
      })
      return
    }
    killDirect()
  }
  const onSigint = () => {
    if (!alive()) return
    if (forceKillTimer === undefined) {
      // An inherited console or interactive TTY already delivers the first Ctrl+C to the child.
      if (!sharedConsole && platform !== 'win32') child.kill('SIGINT')
      forceKillTimer = setTimeout(forceKill, forceKillMs).unref()
      return
    }
    forceKill()
  }
  const onSigterm = () => {
    if (alive()) child.kill('SIGTERM')
  }
  const cleanup = () => {
    clearTimeout(forceKillTimer)
    signals.off('SIGINT', onSigint)
    signals.off('SIGTERM', onSigterm)
    child.off('exit', cleanup)
    child.off('error', cleanup)
  }
  signals.on('SIGINT', onSigint)
  signals.on('SIGTERM', onSigterm)
  child.once('exit', cleanup)
  child.once('error', cleanup)
}

const launch = argv => {
  const child = spawn(process.execPath, ['--import', 'tsx', ...argv], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
    windowsHide: true,
  })
  child.once('error', error => {
    console.error(error)
    process.exitCode = 1
  })
  child.once('exit', code => {
    process.exitCode = code ?? 1
  })
  attachChildSignals(child, { audit: argv.includes('--demo-audit') || argv.includes('--loopback') })
}

export function runAcceptance([command = 'dev', ...args] = process.argv.slice(2)) {
  if (command === 'dev') {
    parseLaunchArgs(args)
    launch(['server/main.ts', ...args])
  } else if (command === 'record' || command === 'replay') {
    const { options, speed } = parseLaunchArgs(args, command)
    const pathOption = command === 'record' ? '--out' : '--input'
    const path = options.get(pathOption)
    if (!path) throw new Error(`${command} requires ${pathOption}`)
    const kernelArgs = command === 'record' ? ['--record', path] : ['--input', path, '--speed', String(speed)]
    for (const [name, value] of options) {
      if (name === pathOption || name === '--speed') continue
      kernelArgs.push(name)
      if (value !== undefined) kernelArgs.push(value)
    }
    launch(['server/main.ts', ...kernelArgs])
  } else if (
    command === 'latency' ||
    command === 'snapshot' ||
    command === 'prepare' ||
    command === 'doctor' ||
    command === 'soak' ||
    command === 'faults' ||
    (command === 'inspect' && args.includes('--extensions'))
  ) {
    launch(['tools/run-acceptance.ts', command, ...args])
  } else if (command === 'tts' && args.some(arg => arg === '--text' || arg.startsWith('--text='))) {
    parseSpeakArgs(args)
    launch(['tools/speak.ts', ...args])
  } else {
    const report = {
      case: command,
      status: 'INCOMPLETE',
      observed: { reason: '本轮未编写或运行验收测试；该硬门槛仍待独立验收', arguments: args },
      limit: '按 ARCHITECTURE.zh-CN.md 的真实观测签收，禁止预设 PASS',
      evidence: 'IMPLEMENTATION.zh-CN.md',
    }
    console.log(JSON.stringify(report))
    process.exitCode = 2
  }
}

export function isMainModule(argv1 = process.argv[1], moduleUrl = import.meta.url, platform = process.platform) {
  if (!argv1) return false
  const windows = platform === 'win32'
  const entryPath = (windows ? win32 : posix).resolve(argv1)
  const modulePath = fileURLToPath(moduleUrl, { windows })
  const samePath = (a, b) => windows ? a.toLowerCase() === b.toLowerCase() : a === b
  if (samePath(entryPath, modulePath)) return true
  try {
    return samePath(realpathSync(entryPath), realpathSync(modulePath))
  } catch {
    return false
  }
}

if (isMainModule()) runAcceptance()
