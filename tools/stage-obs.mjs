import { cp, lstat, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadObsScene } from './hardware-config.mjs'

// One private portable instance per hardware batch. Never copy OBS account data,
// browser profiles, plugin state, update settings, cookies or websocket credentials.
const base = fileURLToPath(new URL('../dependencies/obs-isolated/', import.meta.url))
const root = process.env.LIVE2D_ACCEPTANCE_OBS
const evidence = process.env.LIVE2D_ACCEPTANCE_EVIDENCE
const port = Number(process.argv[2])
if (!root || !evidence || !Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('Run through acceptance-sandbox.ps1 -ObsPort <local port>')
const sceneFile = 'basic/scenes/isolated.json'
const scene = await loadObsScene(join(base, 'config/obs-studio', sceneFile))
const allowed = ['browser_source', 'wasapi_input_capture', 'scene', 'image_source', 'color_source']
if (scene.sources.length !== allowed.length || !allowed.every(id => scene.sources.some(s => s.id === id)) ||
  scene.sources.some(s => s.filters?.length) || scene.groups?.length)
  throw new Error('Unexpected source in the isolated OBS scene')
scene.modules = {}
scene.saved_projectors = []
for (const source of scene.sources) {
  source.hotkeys = {}
  source.private_settings = {}
  if (source.id === 'browser_source') {
    source.settings = { url: 'http://127.0.0.1:' + port + '/?mode=obs&demo=1&subtitle=1', width: 1920, height: 1080 }
  }
  if (source.id === 'image_source') source.settings = {}
  if (source.id === 'wasapi_input_capture' && (!source.settings.device_id || source.settings.device_id === 'default'))
    throw new Error('Choose a dedicated OBS capture device')
}
await mkdir(root)
for (const part of ['bin', 'obs-plugins', 'data', 'disable_updater']) {
  await cp(join(base, part), join(root, part), { recursive: true, filter: async file => {
    if ((await lstat(file)).isSymbolicLink()) throw new Error('Unexpected link in OBS program directory')
    return !/\.pdb$/iu.test(file)
  } })
}
const output = resolve(evidence, 'recordings').replaceAll('\\', '/')
await mkdir(output)
const config = join(root, 'config/obs-studio')
async function create(path, content) {
  await mkdir(join(config, path, '..'), { recursive: true })
  await writeFile(join(config, path), content, { flag: 'wx' })
}
await create(sceneFile, JSON.stringify(scene, null, 2))
await create('global.ini', '[General]\nEnableAutoUpdates=false\nBrowserHWAccel=true\n[Audio]\nDisableAudioDucking=true\n')
// OBS sets FirstRun=true after scheduling the first-run configuration wizard.
await create('user.ini', '[General]\nFirstRun=true\nConfirmOnExit=false\n[Basic]\nProfile=未命名\nProfileDir=未命名\n' +
  'SceneCollection=' + scene.name + '\nSceneCollectionFile=isolated.json\n')
await create('basic/profiles/未命名/basic.ini', '[General]\nName=未命名\n[Output]\nMode=Simple\n' +
  '[SimpleOutput]\nFilePath=' + output + '\nRecFormat2=mkv\nRecQuality=Stream\nStreamEncoder=nvenc\nRecEncoder=nvenc\n' +
  '[AdvOut]\nRecFilePath=' + output + '\nFFFilePath=' + output + '\nRecFormat2=mkv\n' +
  '[Video]\nBaseCX=1920\nBaseCY=1080\nOutputCX=1920\nOutputCY=1080\nFPSCommon=30\n' +
  '[Audio]\nSampleRate=48000\nChannelSetup=Stereo\n')
// OBS requires a service even for recording. Don't import any URL or stream key.
await create('basic/profiles/未命名/service.json', JSON.stringify({ type: 'rtmp_custom', settings: {} }))
await create('plugin_config/obs-websocket/config.json', JSON.stringify({ first_load: false, server_enabled: false }))
