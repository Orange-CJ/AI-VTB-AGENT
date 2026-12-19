import { readFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// Both the packaged desktop and its Node-mode child run from resources/app.
// Resolve from the executable, independently of the shortcut's working directory.
const bin = dirname(process.execPath)
export const portableDataDir = process.versions.electron &&
  relative(join(bin, 'resources', 'app'), fileURLToPath(new URL('..', import.meta.url))) === ''
  ? join(bin, 'data') : undefined
export const defaultConfigPath = join(portableDataDir ?? '', 'config.local.json')
const defaultPort = 8787
export const defaultBlivechatPort = 12450

/**
 * Consume each argument once. Flags are present in the map with no value.
 * @param {readonly string[]} args
 * @param {string[]} names
 * @param {string[]} [flags]
 * @param {boolean} [rejectShortOptions]
 */
export function parseOptions(args, names, flags = [], rejectShortOptions = false) {
  /** @type {Map<string, string | undefined>} */
  const options = new Map()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const separator = arg.indexOf('=')
    const name = separator < 0 ? arg : arg.slice(0, separator)
    if (options.has(name)) throw new Error(`${name} cannot be repeated`)
    if (flags.includes(name)) {
      if (separator >= 0) throw new Error(`${name} does not take a value`)
      options.set(name, undefined)
      continue
    }
    if (!names.includes(name)) throw new Error(`Unknown option ${name}`)
    const value = separator < 0 ? args[++i] : arg.slice(separator + 1)
    if (!value?.trim() || (value.startsWith('--') && !(name === '--text' && separator >= 0)) ||
        (rejectShortOptions && separator < 0 && value.startsWith('-') && value !== '-'))
      throw new Error(`argument ${name} requires a value`)
    options.set(name, value)
  }
  return options
}

/**
 * @param {readonly string[]} args
 * @param {'kernel' | 'desktop' | 'record' | 'replay'} [mode]
 */
export function parseLaunchArgs(args, mode = 'kernel') {
  const names = ['--config', '--manifest', '--runtime-dir', '--port', '--plugins-config']
  const flags = ['--demo', '--demo-audit']
  if (mode !== 'replay') names.push('--danmaku-source', '--blivechat-config')
  if (mode === 'kernel' || mode === 'replay') names.push('--input', '--speed')
  if (mode === 'kernel') names.push('--record')
  if (mode === 'record') names.push('--out')
  if (mode === 'desktop') {
    names.push('--token-file')
    flags.push('--no-kernel')
  } else flags.push('--dev', '--managed')

  // The wrappers require --out=-h for a literal -h, then forward it as two kernel arguments.
  const options = parseOptions(args, names, flags, mode === 'record' || mode === 'replay')
  const port = options.get('--port')
  if (port !== undefined && !/^\d+$/u.test(port)) throw new Error('--port must contain only decimal digits')
  const explicitPort = port === undefined ? undefined : parsePort(Number(port))
  const danmakuSource = options.get('--danmaku-source')
  if (danmakuSource !== undefined && danmakuSource !== 'web' && danmakuSource !== 'blivechat')
    throw new Error('--danmaku-source must be web or blivechat')
  if (options.has('--input') && (danmakuSource !== undefined || options.has('--blivechat-config') || options.has('--record')))
    throw new Error('--input uses only replay and cannot be combined with live input options or --record')
  if (danmakuSource === 'blivechat' && !options.has('--blivechat-config') && !options.has('--no-kernel'))
    throw new Error('blivechat requires --blivechat-config')
  if (danmakuSource !== 'blivechat' && options.has('--blivechat-config'))
    throw new Error('--blivechat-config requires --danmaku-source blivechat')
  if (options.has('--speed') && !options.has('--input')) throw new Error('--speed requires --input')
  const speed = Number(options.get('--speed') ?? 1)
  if (!Number.isFinite(speed) || speed <= 0 || speed > 100) throw new Error('--speed out of range')
  if (options.has('--demo-audit') && !options.has('--demo')) throw new Error('--demo-audit requires --demo')
  if (options.has('--manifest') && options.has('--dev')) throw new Error('--manifest requires the built web/dist')
  return /** @type {const} */ ({ options, explicitPort, danmakuSource, speed })
}

/** @param {readonly string[]} args */
export function parseSpeakArgs(args) {
  const options = parseOptions(args, ['--config', '--text', '--out'])
  const text = options.get('--text')
  if (!text || Array.from(text).length > 1000) throw new Error('--text must contain 1..1000 characters')
  return { text, configPath: options.get('--config'), outPath: options.get('--out') ?? null }
}

/** @param {unknown} value */
export function parsePort(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error('config.port invalid')
  }
  return value
}

/** @param {unknown} value @param {number} kernelPort */
export function resolveBlivechatPort(value, kernelPort) {
  const port = value === undefined ? defaultBlivechatPort : value
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('config.blivechatPort invalid')
  if (port === kernelPort) throw new Error('config.blivechatPort cannot match config.port')
  return port
}

/** @param {string} text */
export function parseConfigJson(text) {
  return JSON.parse(text.replace(/^\uFEFF/u, ''))
}

/**
 * @param {string} [path] Only an omitted path allows a missing default file.
 * @returns {Promise<Record<string, unknown> & { port: number }>}
 */
export async function readConfigSource(path) {
  let text
  try {
    text = await readFile(path ?? defaultConfigPath, 'utf8')
  } catch (error) {
    if (path === undefined && /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return { port: defaultPort }
    throw error
  }
  const data = parseConfigJson(text)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('config must be a JSON object')
  }
  return { ...data, port: parsePort('port' in data ? data.port : defaultPort) }
}
