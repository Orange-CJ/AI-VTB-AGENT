import { createInterface } from 'node:readline'

const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  if (frame.type === 'hello') {
    if (frame.apiVersion !== 1) throw new Error(`Unsupported plugin API ${frame.apiVersion}`)
    send({ type: 'ready', apiVersion: 1 })
  } else if (frame.type === 'chat.audio_ready') {
    send({
      type: 'chat.publish',
      requestId: 'greeting',
      messageId: 'greeting',
      viewerId: 'demo-viewer',
      nickname: '示例观众',
      text: '你好，今天直播聊什么？',
    })
  } else if (frame.type === 'chat.result') {
    console.error('[chat-greeting]', JSON.stringify(frame))
  }
}
