import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseConfigJson } from '../server/config-source.mjs'

export async function loadHardwareRoute(root, env = process.env) {
  const configPath = env.LIVE2D_ACCEPTANCE_CONFIG?.trim() || 'config.local.json'
  const routePath = env.LIVE2D_ACCEPTANCE_ROUTE?.trim() || 'configs/obs-route.local.json'
  const route = parseConfigJson(await readFile(resolve(root, routePath), 'utf8'))
  if (!Number.isSafeInteger(route?.device) || route.device < 0 ||
      typeof route.deviceName !== 'string' || !route.deviceName.trim())
    throw new Error('Isolated audio route requires a device index and deviceName: ' + routePath)

  // Protect existing local profiles even when the run uses a separate input config.
  const optional = ['config.local.json', 'config.cosy-candidate.json'].filter(file => existsSync(resolve(root, file)))
  const protectedFiles = [...new Set([configPath, routePath, ...optional,
    'runtime/settings.json', 'runtime/stage-state.json', 'build/cosy-native/bin/cosy-worker.exe'])]
  return { configPath, device: route.device, deviceName: route.deviceName, protectedFiles }
}

export async function loadObsScene(path) {
  const scene = parseConfigJson(await readFile(path, 'utf8'))
  if (typeof scene?.name !== 'string' || !scene.name.trim() || /[\r\n\0]/u.test(scene.name) || scene.name.startsWith('-'))
    throw new Error('Invalid OBS scene collection name')
  return scene
}
