import { type ServerResponse } from 'node:http'

export function writeDelta(response: ServerResponse, content: string): void {
  response.write('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }) + '\n\n')
}

export function finishStream(response: ServerResponse): void {
  response.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
}
