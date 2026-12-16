import { createInterface } from 'node:readline'

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  if (frame.type === 'hello') {
    if (frame.apiVersion !== 1) throw new Error(`Unsupported plugin API ${frame.apiVersion}`)
    process.stdout.write('{"type":"ready","apiVersion":1}\n')
  } else if (frame.type === 'stage.snapshot' || frame.type === 'stage.event') {
    console.error('[stage-caption]', JSON.stringify(frame))
  }
}
