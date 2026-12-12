/**
 * MCP (Model Context Protocol) stdio client + DSH tool registration.
 *
 * Zero npm dependencies: JSON-RPC 2.0 over newline-delimited JSON on the child's
 * stdin/stdout. The bridge spawns ONE long-lived MCP server process per plugin
 * instance and forwards every tool call to it.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { planTools } from './convert.js'
import { makePruner, pruneTempImages, resolveKeep } from './cleanup.js'
import { createServerSupervisor, resolveRestartPolicy } from './supervisor.js'

export const DEFAULT_COMMAND = 'npx --yes @playwright/mcp@latest --cdp-endpoint=msedge'

/** Monotonic id for temp screenshot files: two concurrent tool calls in the same
 *  millisecond must not write the same `shot-<ts>-0.png` and clobber each other. */
let nextImageId = 0

/** Tools exposed by default. The full Playwright set is 25 tools, which is a lot of
 *  prompt surface in every session; these are the ones a browsing task actually needs.
 *  Set MCP_BRIDGE_ALL=1 to expose everything. */
export const DEFAULT_ALLOW = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_press_key',
  'browser_tabs',
  'browser_take_screenshot',
  'browser_evaluate',
  'browser_wait_for',
  'browser_close',
]

export function splitCommand(command) {
  return String(command)
    .match(/"[^"]*"|'[^']*'|\S+/g)
    ?.map((s) => s.replace(/^["']|["']$/g, '')) ?? []
}

/** Does this command line start the official Playwright MCP server? */
export const PLAYWRIGHT_MCP_RE = /@?playwright[/-]mcp/i

/**
 * `MCP_BRIDGE_IMAGES=omit` drops screenshot images from tool results; `only`
 * drops the text that comes with them. `allow`/unset leaves the server default.
 * Returns null when there is nothing to pass through.
 */
export function resolveImageMode(options = {}, env = process.env) {
  const raw = options.images ?? env.MCP_BRIDGE_IMAGES
  if (raw === undefined || raw === null || raw === '') return null
  const mode = String(raw).trim().toLowerCase()
  return mode === 'omit' || mode === 'only' ? mode : null
}

/**
 * Append `--image-responses=<mode>` to a Playwright MCP command line.
 * Other servers are left untouched (the flag is Playwright-specific), and an
 * explicit `--image-responses` already in the command always wins.
 */
export function withImageArgs(command, mode, { log = () => {} } = {}) {
  if (!mode) return command
  const line = String(command)
  if (!PLAYWRIGHT_MCP_RE.test(line)) {
    log(`[mcp-bridge] MCP_BRIDGE_IMAGES=${mode} ignored: not a Playwright MCP command`)
    return line
  }
  if (line.includes('--image-responses')) {
    log(`[mcp-bridge] MCP_BRIDGE_IMAGES=${mode} ignored: command already sets --image-responses`)
    return line
  }
  return `${line} --image-responses=${mode}`
}

/** Kill the whole process tree. On Windows with shell:true the pid is cmd.exe, and
 *  killing only that leaves the real server (a grandchild) holding our pipes open —
 *  which keeps the host's event loop alive. taskkill /T is the reliable fix. */
export function killTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    }
    child.kill('SIGKILL')
  } catch { /* ignore */ }
}

export function createMcpClient({ command = DEFAULT_COMMAND, env = process.env, timeoutMs = 120000, cwd } = {}) {
  // An unparsable MCP_BRIDGE_TIMEOUT would produce NaN, and setTimeout(NaN) fires
  // immediately, making every call "time out" instantly with a confusing message.
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = 120000
  const parts = splitCommand(command)
  const [exe, ...args] = parts
  if (!exe) throw new Error('MCP_BRIDGE_COMMAND is empty')

  const child = spawn(exe, args, {
    cwd,
    // Callers may pass a partial env (tests pass {}), but the child still needs
    // the host PATH to resolve `node`/`npx`. Explicit keys win, the rest inherit.
    env: env === process.env ? env : { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: process.platform === 'win32', // npx is a .cmd shim on Windows
    windowsHide: true,
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')

  const stderrTail = []
  child.stderr.on('data', (d) => {
    stderrTail.push(d)
    if (stderrTail.join('').length > 16_000) stderrTail.splice(0, stderrTail.length - 8)
  })
  // Writing to a dead stdin (server crashed between 'exit' and the next call)
  // would otherwise surface as an unhandled stream error and crash the host.
  child.stdin.on('error', () => {})
  let spawned = false
  child.on('spawn', () => { spawned = true })
  child.on('error', (e) => {
    stderrTail.push(`[spawn error] ${e.message}\n`)
    // Kill/pipe errors after a successful spawn are logged only; spawn failures
    // (missing binary etc.) fail every pending call right away instead of making
    // them wait out the full init timeout.
    if (spawned) return
    closed = true
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(`MCP server failed to start: ${e.message}`))
    }
    pending.clear()
    notifyExit({ error: `failed to start: ${e.message}` })
  })

  const pending = new Map()
  let seq = 0
  let closed = false

  // Exit notification for the restart supervisor. `close()` is intentional
  // teardown and is also reported, because the supervisor marks itself stopped
  // before calling close() and ignores the event from there on. Fired at most
  // once, even when spawn 'error' is followed by 'exit'.
  const exitHandlers = []
  let exitInfo
  let exitNotified = false
  function notifyExit(info) {
    if (exitNotified) return
    exitNotified = true
    exitInfo = info
    for (const fn of exitHandlers.splice(0)) {
      try { fn(info) } catch { /* ignore */ }
    }
  }

  createInterface({ input: child.stdout }).on('line', (line) => {
    const s = line.trim()
    if (!s) return
    let msg
    try { msg = JSON.parse(s) } catch { return }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id)
      clearTimeout(p.timer)
      pending.delete(msg.id)
      msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result)
    }
  })

  child.on('exit', (code, signal) => {
    closed = true
    for (const p of pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(`MCP server exited with code ${code}`))
    }
    pending.clear()
    notifyExit({ code: code ?? null, signal: signal ?? null, event: 'exit' })
  })
  // 'exit' always precedes 'close'; this is a belt-and-braces path for a pipe
  // that dies without the process being reaped promptly. notifyExit is idempotent.
  child.on('close', (code, signal) => {
    notifyExit({ code: code ?? null, signal: signal ?? null, event: 'close' })
  })

  function rpc(method, params, perCallTimeout = timeoutMs) {
    if (closed) return Promise.reject(new Error('MCP server is not running'))
    const id = ++seq
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP timeout after ${perCallTimeout}ms in ${method}`))
      }, perCallTimeout)
      pending.set(id, { resolve, reject, timer })
    })
  }

  const notify = (method, params) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')

  return {
    child,
    get stderrTail() { return stderrTail.join('') },
    /** Fires once when the child exits or fails to spawn; `()` unsubscribes. */
    onExit(fn) {
      if (typeof fn !== 'function') return () => {}
      if (exitNotified) {
        fn(exitInfo)
        return () => {}
      }
      exitHandlers.push(fn)
      return () => {
        const index = exitHandlers.indexOf(fn)
        if (index >= 0) exitHandlers.splice(index, 1)
      }
    },
    get exitInfo() { return exitInfo },
    async initialize(initTimeout = 30000) {
      if (!Number.isFinite(initTimeout) || initTimeout <= 0) initTimeout = 30000
      const res = await rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'dsh-mcp-bridge', version: '0.1.0' },
      }, initTimeout)
      notify('notifications/initialized', {})
      return res
    },
    async listTools() {
      const res = await rpc('tools/list', {})
      return Array.isArray(res?.tools) ? res.tools : []
    },
    async callTool(name, args) {
      return rpc('tools/call', { name, arguments: args ?? {} })
    },
    close() {
      if (closed) return
      closed = true
      try { child.stdin.end() } catch { /* ignore */ }
      killTree(child)
    },
  }
}

/** Turn an MCP tools/call result into a JSON-safe DSH tool result.
 *  Image content is written to a temp file and returned as a path, because a
 *  base64 screenshot would blow up the conversation. */
export function normalizeResult(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  const texts = []
  const images = []
  for (const c of content) {
    if (c?.type === 'text' && typeof c.text === 'string') texts.push(c.text)
    if (c?.type === 'image' && typeof c.data === 'string') {
      try {
        const dir = join(tmpdir(), 'dsh-mcp-bridge')
        mkdirSync(dir, { recursive: true })
        const file = join(dir, `shot-${Date.now()}-${nextImageId++}.png`)
        writeFileSync(file, Buffer.from(c.data, 'base64'))
        images.push(file)
      } catch (e) {
        texts.push(`[image dropped: ${e.message}]`)
      }
    }
  }
  return {
    ok: result?.isError !== true,
    text: texts.join('\n').slice(0, 20000),
    ...(images.length ? { images } : {}),
  }
}

/** Build DSH tool definitions from planned MCP tools. Shared by the eager and
 *  lazy paths so a tool behaves identically however it was exposed.
 *  `hooks.onCall(name)` runs after every call (success or failure) and lets the
 *  lazy path refresh its idle countdown. `hooks.afterCall(name)` runs right
 *  after it and prunes the upstream output directory. */
export function buildToolDefinitions(defineTool, planned, client, hooks = {}) {
  const onCall = typeof hooks.onCall === 'function' ? hooks.onCall : undefined
  const afterCall = typeof hooks.afterCall === 'function' ? hooks.afterCall : undefined
  return planned.map((p) => defineTool({
    name: p.name,
    description: `${p.description}\n\n[via MCP]`,
    parameters: p.parameters,
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      let result
      try {
        result = normalizeResult(await client.callTool(p.mcpName, args ?? {}))
      } catch (e) {
        // `code` is set by the restart supervisor (`mcp_server_restarting`,
        // `mcp_server_unavailable`, ...), so a call during a restart is a
        // structured "retry later" instead of an opaque failure.
        result = {
          ok: false,
          error: {
            code: e?.code || 'mcp_call_failed',
            message: String(e?.message || e),
            ...(e?.retryable === true ? { retryable: true } : {}),
          },
        }
      }
      try { onCall?.(p.name) } catch { /* ignore */ }
      try { afterCall?.(p.name) } catch { /* ignore */ }
      return result
    },
  }))
}

/**
 * Spawn the MCP server, list its tools, and register them on ctx.tools.
 * Never throws: a bridge that cannot start must not take the host boot with it.
 */
export async function applyBridge(ctx, defineTool, options = {}) {
  const env = options.env ?? process.env
  const command = withImageArgs(
    options.command ?? env.MCP_BRIDGE_COMMAND ?? DEFAULT_COMMAND,
    resolveImageMode(options, env),
    { log: (m) => console.error(m) },
  )
  const prefix = options.prefix ?? env.MCP_BRIDGE_PREFIX ?? 'edge'
  const timeoutMs = Number(options.timeoutMs ?? env.MCP_BRIDGE_TIMEOUT ?? 120000)
  const initTimeoutMs = Number(options.initTimeoutMs ?? env.MCP_BRIDGE_INIT_TIMEOUT ?? 30000)
  const all = options.all ?? env.MCP_BRIDGE_ALL === '1'
  const allow = options.allow ?? (env.MCP_BRIDGE_TOOLS
    ? env.MCP_BRIDGE_TOOLS.split(',').map((s) => s.trim()).filter(Boolean)
    : DEFAULT_ALLOW)
  const pruneOutputDir = makePruner(command, env)
  const prune = () => {
    pruneOutputDir()
    pruneTempImages(resolveKeep(env))
  }
  prune() // one sweep at load, before the first screenshot

  // options.createClient is the test seam: tests inject a fake server so a crash
  // and a restart are plain events instead of real child processes.
  const clientFactory = options.createClient ?? createMcpClient
  const supervisor = createServerSupervisor({
    start: () => clientFactory({ command, env, timeoutMs }),
    initTimeoutMs,
    policy: resolveRestartPolicy(options, env),
    onRestart: ({ tools }) => {
      // Eager tools are registered once and call the supervisor facade, so they
      // keep working across a restart. A server whose tool list changed is a
      // different plugin configuration, not a crash: say so instead of silently
      // registering new names mid-session.
      console.error(
        `[mcp-bridge] server restarted; ${tools.length} tools re-listed`
        + ' (registered names stay as they were at load)',
      )
    },
  })
  // Every definition holds this stable facade, never the raw child client.
  const client = supervisor.client
  let disposers = []
  try {
    const { init, tools } = await supervisor.start()
    const planned = planTools(tools, { prefix, allow, all })

    for (const def of buildToolDefinitions(defineTool, planned, client, { afterCall: prune })) {
      try {
        const dispose = ctx.tools.register(def)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (e) {
        console.error(`[mcp-bridge] failed to register ${def.name}: ${e.message}`)
      }
    }

    const close = () => {
      for (const d of disposers) { try { d() } catch { /* ignore */ } }
      disposers = []
      supervisor.close()
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => close)
    else process.on('exit', close)

    console.error(`[mcp-bridge] ${planned.length}/${tools.length} tools registered from ${init?.serverInfo?.name || 'MCP'} (prefix "${prefix}")`)
    return { registered: planned.map((p) => p.name), total: tools.length }
  } catch (e) {
    console.error(`[mcp-bridge] not available: ${e.message}; stderr tail: ${supervisor.stderrTail.slice(-600)}`)
    supervisor.close()
    return { registered: [], total: 0, error: String(e.message || e) }
  }
}
