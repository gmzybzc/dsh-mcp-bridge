#!/usr/bin/env node
// fake-mcp.mjs, but the server dies on demand: `browser_navigate` with
// url === 'crash://now' exits with code 7 in the middle of the call. Used by the
// restart tests to prove the exit listener is wired to a REAL child process.
import { createInterface } from 'node:readline'

const TOOLS = [
  {
    name: 'browser_navigate',
    description: 'Navigate to a URL',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The URL' } }, required: ['url'] },
  },
  { name: 'browser_snapshot', description: 'Snapshot the page', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_take_screenshot', description: 'Take a screenshot', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'browser_fill_form',
    description: 'Fill a form',
    inputSchema: { type: 'object', properties: { fields: { type: 'array', items: { type: 'object' }, description: 'fields' } } },
  },
  { name: 'browser_close', description: 'Close the browser page', inputSchema: { type: 'object', properties: {} } },
]

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const s = line.trim()
  if (!s) return
  let req
  try { req = JSON.parse(s) } catch { return }
  if (req.id === undefined) return // notification
  const { id, method, params } = req

  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'crashy-mcp', version: '0.0.1' }, capabilities: { tools: {} } } })
  }
  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
  }
  if (method === 'tools/call') {
    const name = params?.name
    if (name === 'browser_navigate' && params?.arguments?.url === 'crash://now') {
      process.exit(7) // no response: the caller sees a dead pipe
    }
    if (name === 'browser_navigate') {
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'navigated to ' + (params?.arguments?.url ?? '?') }] } })
    }
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok:' + name }] } })
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } })
})
