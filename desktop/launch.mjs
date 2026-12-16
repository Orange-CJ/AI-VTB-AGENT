import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Staged candidates share the parent's modules. Resolving the path avoids Electron's download-on-import shim.
function electronDist() {
  try {
    return fileURLToPath(import.meta.resolve('electron/dist'))
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return 'node_modules/electron/dist'
  }
}

const name = process.platform === 'win32' ? 'electron.exe'
  : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron'
const binary = resolve(process.env.ELECTRON_OVERRIDE_DIST_PATH || electronDist(), name)
if (!statSync(binary, { throwIfNoEntry: false })?.isFile()) {
  console.error(`[ERROR] 缺少 Electron 桌面程序 "${binary}"。请核对 README 的环境准备。`)
  process.exit(1)
}

const child = spawn(binary, ['desktop/main.mjs', ...process.argv.slice(2)], { stdio: 'inherit' })
child.once('error', error => {
  console.error('[ERROR] Electron 启动失败', error.message)
  process.exitCode = 1
})
child.once('close', code => { process.exitCode = code ?? 1 })
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal))
}
