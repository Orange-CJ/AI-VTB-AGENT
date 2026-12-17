import type { RequestListener, ServerResponse } from 'node:http'
import type { TestContext } from 'node:test'
import { loopback } from './http'

export function writeDelta(response: ServerResponse, content: string): void {
  response.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n')
}

export function finishStream(response: ServerResponse): void {
  response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}

// Several endpoints can share one test. Nested tests still need their own restore hook.
const keyOwners = new WeakSet<TestContext>()

export function useTestKey(t: TestContext): void {
  if (!keyOwners.has(t)) {
    keyOwners.add(t)
    const key = process.env.DEEPSEEK_API_KEY
    t.after(() => {
      if (key === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = key
    })
  }
  process.env.DEEPSEEK_API_KEY = 'turn-test-key'
}

export async function llmEndpoint(t: TestContext, listener: RequestListener): Promise<string> {
  const port = await loopback(t, listener)
  useTestKey(t)
  return 'http://127.0.0.1:' + port + '/v1/chat/completions'
}
