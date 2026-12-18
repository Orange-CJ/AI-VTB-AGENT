import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { listPages, openPage } from './hardware-cdp.mjs'
import { exchangeVerifiedSession } from '../desktop/auth.mjs'
import { loadHardwareRoute } from './hardware-config.mjs'

const dir = resolve(process.argv[2])
const root = resolve(import.meta.dirname, '..'), origin = 'http://127.0.0.1:8789'
const { device, deviceName, protectedFiles } = await loadHardwareRoute(root)
const output = join(dir, process.argv[3] ?? 'final')
await mkdir(output, { recursive: true })
const state = join(dir, 'state')
const auditRoot = join(root, 'artifacts', 'audits', 'state')
let audit
const journal = async () => {
  const raw = await readFile(audit, 'utf8')
  // Ignore only the incomplete final line while the kernel is mid-flush.
  const entries = raw.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line))
  if (entries.some(e => e.type === 'audit.limit')) throw new Error('Audit journal was truncated')
  return entries
}
const pids = JSON.parse(await readFile(join(dir, 'pids.json'), 'utf8'))
const sessionToken = await exchangeVerifiedSession({
  fetchFn: fetch, origin, tokenFiles: [join(state, 'desktop-token')],
  readToken: path => readFile(path, 'utf8'), isKernelExited: () => false,
})
const authorization = `Bearer ${sessionToken}`
const demo = async body => {
  const r = await fetch(origin + '/demo', { method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
  if (!r.ok) throw new Error('demo HTTP ' + r.status)
  return r.json()
}
const wait = async (label, predicate, ms = 90000) => {
  const until = Date.now() + ms
  while (Date.now() < until) { const result = await predicate(); if (result) return result; await delay(50) }
  throw new Error('timeout: ' + label)
}
const hash = async name => createHash('sha256').update(await readFile(resolve(root, name))).digest('hex')
const baseline = Object.fromEntries(await Promise.all(protectedFiles.map(async name => [name, await hash(name)])))
await writeFile(join(output, 'protected-before.json'), JSON.stringify(baseline, null, 2), { flag: 'wx' })

function installProbe() {
  const rows = []
  const captionEnabled = new URLSearchParams(location.search).get('subtitle') === '1'
  const render = PIXI.Renderer.prototype.render
  let last = 0
  let hooked = null
  PIXI.Renderer.prototype.render = function(stage, ...args) {
    const model = stage.children.find(c => c.internalModel)
    if (model && hooked !== model) {
      hooked = model
      model.internalModel.on('beforeModelUpdate', () => {
        if (performance.now() - last < 40) return
        last = performance.now()
        const core = model.internalModel.coreModel.getModel()
        const get = id => core.parameters.values[core.parameters.ids.indexOf(id)]
        const chat = document.querySelector('.subtitle-card[data-caption-id]')
        rows.push({
          at: Date.now(), mouth: get('ParamMouthOpenY'), eye: get('ParamEyeLOpen'),
          captionEnabled, captionId: chat?.dataset.captionId, text: chat?.textContent ?? '',
          visible: chat ? chat.classList.contains('opacity-100') : null,
        })
      })
    }
    return render.call(this, stage, ...args)
  }
  window.__cosyRegression = rows
  return { installed: true, url: location.href }
}
const stages = (await listPages(18982)).filter(p => {
  const url = new URL(p.url)
  return url.origin === origin && url.searchParams.get('mode') === 'obs' && url.searchParams.get('preview') !== '1'
})
const target = stages.find(p => new URL(p.url).searchParams.get('subtitle') === '1') ?? stages[0]
if (!target) throw new Error('OBS browser not found')
const page = await openPage(target)
const evaluate = async expression => {
  const r = await page.command('Runtime.evaluate', { expression, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text)
  return r.result.value
}
const cases = []
const normal = '大家好，今天继续用现在的声音和大家聊天。窗外的灯已经亮了，我们先把这句话完整说完，再安静地等一会儿。'
const long = '接下来我会连续说一段比较长的话，请留意声音、字幕和嘴型是不是一起变化。窗外的风慢慢停了，路边的灯一盏一盏亮起来。桌上的小杯子里还有一点温水，我刚刚把今天想聊的话题记在纸上。我们可以先聊聊最近看过的电影，再说说今天遇到的小事情。有人喜欢安静的夜晚，也有人喜欢热闹的街道。我觉得把每一天的小事慢慢讲出来，也是一种很舒服的陪伴。这段话后面还有一些内容，用来确认打断或者故障以后，旧声音不会重新冒出来。'

async function checkDevice() {
  const status = await demo({ type: 'status' })
  if (!status.ok || !Number.isSafeInteger(status.devicePid) || status.devicePid <= 0 ||
      status.directory !== dirname(audit)) throw new Error('Device or audit session changed')
  const ready = (await journal()).findLast(e => e.source === 'device' && e.type === 'ready')
  if (ready?.devicePid !== status.devicePid || ready.device?.index !== device || ready.device.name !== deviceName)
    throw new Error('Unexpected audio endpoint or PID: ' + String(ready?.device?.name ?? 'missing'))
  return ready
}

async function run(name, text, action, emotion = name === 'normal' ? 'happy' : 'neutral') {
  const { devicePid, launchCount } = await checkDevice()
  const submittedAt = Date.now()
  const reply = await demo({ type: 'speak', text, emotion })
  if (!reply.ok) throw new Error(reply.message)
  const item = { name, emotion, id: reply.id, submittedAt, devicePid, launchCount }
  cases.push(item)
  if (reply.devicePid !== devicePid || reply.directory !== dirname(audit)) throw new Error('Device changed during submission')
  console.log('submitted', name, reply.id)
  const play = await wait('playback ' + name, async () => (await journal()).find(e => e.type === 'played' && e.id === reply.id && e.source === 'device'))
  item.playAt = play.observedAt
  await delay(850)
  if (action === 'interrupt') { item.actionAt = Date.now(); item.interrupt = await demo({ type: 'interrupt' }) }
  if (action === 'crash') {
    const kernelPid = Number(pids.kernel)
    if (!Number.isInteger(kernelPid) || kernelPid <= 0) throw new Error('Invalid kernel PID in pids.json')
    const workerExe = join(root, 'build/cosy-native/bin/cosy-worker.exe')
    const command = [
      '$kernelPid = [int]$env:COSY_KERNEL_PID',
      '$expectedExe = $env:COSY_WORKER_EXE',
      "$p = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $kernelPid) | Where-Object { $_.Name -eq 'cosy-worker.exe' })",
      "if ($p.Count -ne 1) { throw 'Expected one owned Cosy worker' }",
      '$p = $p[0]',
      "if ($p.ExecutablePath -ne $expectedExe) { throw 'Unexpected executable' }",
      '$record = $p | Select-Object ProcessId,ParentProcessId,ExecutablePath,CreationDate',
      "$current = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $p.ProcessId)",
      "if ($current.CreationDate -ne $p.CreationDate -or $current.ParentProcessId -ne $kernelPid) { throw 'Worker identity changed' }",
      '$record | Add-Member -NotePropertyName KillAt -NotePropertyValue ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())',
      'Stop-Process -Id $p.ProcessId -Force',
      '$record | ConvertTo-Json -Compress',
    ].join('; ')
    item.actionAt = Date.now()
    const { TEMP, TMP } = process.env
    const SystemRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || 'C:\\Windows'
    const powershell = join(SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    item.killed = JSON.parse(
      execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          SystemRoot, WINDIR: SystemRoot, ...(TEMP && { TEMP }), ...(TMP && { TMP }),
          COSY_KERNEL_PID: String(kernelPid), COSY_WORKER_EXE: workerExe,
        },
      })
    )
    item.killCompletedAt = Date.now()
    console.log('killed exact worker', item.killed.ProcessId)
  }
  item.terminal = await wait('speak_done ' + name, async () => (await journal()).find(e => e.source === 'hub' && e.type === 'speak_done' && e.id === reply.id))
  console.log('terminal', name, item.terminal.ok, item.terminal.cancelled)
  if (item.terminal.cancelled !== (action === 'interrupt') || item.terminal.ok !== (action === undefined))
    throw new Error('Unexpected terminal: ' + name)
  if (action === 'crash') {
    if (item.terminal.observedAt < item.killed.KillAt) throw new Error('Playback ended before the worker was killed')
    const ready = await wait('replacement Cosy ready', async () => (await journal()).find(e =>
      (e.source === 'tts' || e.source === 'vox') && e.type === 'ready' && e.observedAt > item.killed.KillAt))
    item.recoveredAt = ready.observedAt
  }
  await delay(2500)
  await writeFile(join(output, 'cases.json'), JSON.stringify(cases, null, 2))
}
try {
  const status = await wait('TTS and device ready', async () => {
    const current = await demo({ type: 'status' })
    return current.ok && current
  })
  if (!status.directory || dirname(status.directory) !== auditRoot || !/^stage-demo-\d+(?:-[a-f0-9]+)?$/u.test(basename(status.directory)))
    throw new Error('Unexpected audit directory')
  audit = join(status.directory, 'events.jsonl')
  const { device: actualDevice } = await checkDevice()
  console.log(await evaluate('(' + installProbe.toString() + ')()'))
  console.log('actual device', actualDevice.name)
  const savedVoice = JSON.parse(await readFile(join(root, 'runtime/settings.json'), 'utf8')).voice
  const actualVoice = await new Promise((done, fail) => {
    const socket = new WebSocket('ws://127.0.0.1:8789/ws?role=operator', { headers: { Origin: origin, Authorization: authorization } })
    const timer = setTimeout(() => { socket.close(); fail(new Error('settings handshake timeout')) }, 5000)
    socket.on('error', error => { clearTimeout(timer); fail(error) })
    socket.on('message', data => {
      const frame = JSON.parse(data.toString())
      if (frame.type === 'settings') { clearTimeout(timer); socket.close(); done(frame.settings.voice) }
    })
  })
  if (actualVoice !== savedVoice) throw new Error('Voice mismatch: ' + actualVoice)
  await writeFile(join(output, 'active-settings.json'), JSON.stringify({ actualVoice, savedVoice, actualDevice: actualDevice.name, audit: status.directory }))
  console.log('actual voice', actualVoice)
  await delay(1000)
  await run('normal', normal)
  await run('interrupt', long, 'interrupt')
  await run('after-interrupt', '刚才的打断已经结束，现在这句话应该正常接上，旧内容不会补播。')
  await run('worker-crash', long, 'crash')
  await delay(1000)
  await run('after-recovery', '故障恢复以后，我又回来了。现在继续使用原来的声音，把这段新的回复完整说完。')
  if (process.argv.includes('--emotions')) {
    for (const emotion of ['neutral', 'happy', 'surprised', 'pout', 'sad', 'angry']) {
      await run('emotion-' + emotion, '现在继续和大家聊天，这句话用来确认语音和表情能够正常接上。', undefined, emotion)
    }
  }
} finally {
  let rows = []
  try {
    rows = (await evaluate('window.__cosyRegression')) ?? []
  } catch (error) {
    console.error('obs-renderer.collect', String(error))
  } finally {
    page.close()
  }
  await writeFile(join(output, 'obs-renderer.json'), JSON.stringify(rows))
  await writeFile(join(output, 'cases.json'), JSON.stringify(cases, null, 2))
  const after = Object.fromEntries(await Promise.all(protectedFiles.map(async name => [name, await hash(name)])))
  await writeFile(join(output, 'protected-after.json'), JSON.stringify(after, null, 2))
  console.log('protected hashes equal', JSON.stringify(after) === JSON.stringify(baseline), 'renderer samples', rows.length)
}
