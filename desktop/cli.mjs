import { join, resolve } from 'node:path'
import { parseLaunchArgs, portableDataDir } from '../server/config-source.mjs'

/** @param {string} arg */
function isElectronSwitch(arg) {
  return /^--(?:no-sandbox|disable-gpu|no-help|disable-logging)$/u.test(arg) ||
    /^--(?:enable-logging|inspect(?:-brk)?)(?:=.+)?$/u.test(arg) ||
    /^--(?:enable|disable)-features=.+$/u.test(arg) ||
    /^--remote-debugging-port=\d+$/u.test(arg)
}

/**
 * @param {readonly string[]} argv
 * @param {boolean} [packaged] A packaged executable has no app script argument.
 */
export function desktopAppArgs(argv, packaged = false) {
  if (packaged) {
    let start = 1
    while (start < argv.length && isElectronSwitch(argv[start])) start++
    return argv.slice(start)
  }
  const prefix = []
  let entry = 1
  while (argv[entry]?.startsWith('-') && !argv[entry].startsWith('--app=')) {
    const arg = argv[entry++]
    if (arg === '--require' || arg === '-r') entry++
    else if (!isElectronSwitch(arg)) prefix.push(arg)
  }
  return [...prefix, ...argv.slice(entry + 1)]
}

/**
 * Parses and validates desktop Electron CLI arguments before Electron sets userData.
 * @param {readonly string[]} args
 */
export function parseDesktopArgs(args) {
  if (args.some(arg => /^--(?:input|speed|record|out)(?:=|$)/u.test(arg))) {
    throw new Error('桌面端不直接录制或回放。请使用 node tools/accept.mjs record 或 replay 启动内核，再以 --no-kernel 连接。')
  }
  const { options, danmakuSource } = parseLaunchArgs(args, 'desktop')
  const runtimeDir = options.get('--runtime-dir') ?? join(portableDataDir ?? '', 'runtime')
  const manifest = options.get('--manifest')
  const demoAudit = options.has('--demo-audit')
  const noKernel = options.has('--no-kernel')
  if (manifest && noKernel) throw new Error('--manifest requires a managed kernel')
  if (demoAudit && noKernel) throw new Error('--demo-audit requires a managed kernel')
  return {
    configPath: options.get('--config'),
    manifest,
    runtimeDir,
    userDataDir: resolve(runtimeDir, 'desktop-profile'),
    demo: options.has('--demo'),
    demoAudit,
    noKernel,
    explicitPort: options.get('--port') ?? null,
    hasDanmakuSource: danmakuSource !== undefined,
    danmakuSource,
    hasBlivechatConfig: options.has('--blivechat-config'),
    blivechatConfig: options.get('--blivechat-config'),
    pluginsConfig: options.get('--plugins-config'),
    tokenFile: resolve(options.get('--token-file') ?? join(runtimeDir, 'operator-token')),
    desktopTokenFile: resolve(join(runtimeDir, 'desktop-token')),
  }
}

/**
 * Builds argv for spawning the managed Node kernel with desktop-selected flags.
 * @param {ReturnType<typeof parseDesktopArgs>} cli
 * @param {number} port
 */
export function buildManagedKernelArgs(cli, port) {
  const kernelArgs = [
    '--import',
    'tsx',
    'server/main.ts',
    '--managed',
    ...(cli.configPath === undefined ? [] : ['--config', cli.configPath]),
    '--runtime-dir',
    cli.runtimeDir,
  ]
  if (cli.explicitPort !== null) kernelArgs.push('--port', String(port))
  if (cli.manifest !== undefined) kernelArgs.push('--manifest', cli.manifest)
  if (cli.demo) kernelArgs.push('--demo')
  if (cli.demoAudit) kernelArgs.push('--demo-audit')
  if (cli.danmakuSource !== undefined) kernelArgs.push('--danmaku-source', cli.danmakuSource)
  if (cli.blivechatConfig !== undefined) kernelArgs.push('--blivechat-config', cli.blivechatConfig)
  if (cli.pluginsConfig !== undefined) kernelArgs.push('--plugins-config', cli.pluginsConfig)
  return kernelArgs
}
