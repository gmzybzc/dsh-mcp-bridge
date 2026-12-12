/**
 * Restart supervision for the MCP server child process.
 *
 * The bridge spawns ONE long-lived MCP server per plugin instance. Before this
 * module existed, that process dying mid-session left every `edge_*` tool
 * pointing at a dead pipe: the only cure was reloading the whole plugin (and
 * losing every Agent's loaded tool set). A stdio server does die in practice —
 * `npx` pulls a new @playwright/mcp, the browser goes away, Node runs out of
 * memory.
 *
 * The supervisor owns the lifecycle and implements a small state machine:
 *
 *   starting ──ok──> ready ──unexpected exit──> restarting ──ok──> ready
 *                      │                          │
 *                      │                          └──exhausted / disabled──> suspended
 *                      └──close()──> stopped
 *
 * - `restarting`: tool calls fail FAST with a structured `mcp_server_restarting`
 *   error instead of hanging until the per-call timeout.
 * - `suspended`: the retry budget is gone (or self-healing is disabled). Calls
 *   fail fast with `mcp_server_unavailable` / `mcp_server_restart_disabled`
 *   until the plugin is reloaded.
 * - `stopped`: the plugin was disposed; nothing may call the server any more.
 *
 * Backoff: `backoffMs * 2^consecutiveFailures` (so 1s, 2s, 4s by default),
 * capped at `backoffMs * 1024` so a long budget cannot produce day-long waits.
 * Budget: at most `max` restart attempts inside a sliding `windowMs` window;
 * attempts older than the window no longer count, so a server that dies once an
 * hour is restarted forever while a crash loop is abandoned quickly.
 *
 * Every tool definition built by `buildToolDefinitions` holds the STABLE
 * `supervisor.client` facade, not the current child client, so a definition
 * registered before a crash keeps working after the restart.
 */

export const DEFAULT_RESTART_MAX = 3
export const DEFAULT_RESTART_WINDOW_MS = 300_000
export const DEFAULT_RESTART_BACKOFF_MS = 1_000
/** 2^10 = the largest doubling step; keeps a big budget from waiting for hours. */
const MAX_BACKOFF_EXPONENT = 10

export const ERR_RESTARTING = 'mcp_server_restarting'
export const ERR_RESTART_DISABLED = 'mcp_server_restart_disabled'
export const ERR_UNAVAILABLE = 'mcp_server_unavailable'
export const ERR_STOPPED = 'mcp_server_stopped'

/** 300000 -> "300", 1500 -> "1.5" (log lines only) */
function seconds(ms) {
  return ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1)
}

/** Integer env option; an empty, negative or unparsable value falls back to the
 *  default, so a typo can never disable restarting by accident and a bad value
 *  can never produce setTimeout(NaN). */
function toInt(raw, fallback, min) {
  if (raw === undefined || raw === null) return fallback
  const text = typeof raw === 'string' ? raw.trim() : raw
  if (text === '') return fallback
  const value = Number(text)
  if (!Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  return floored >= min ? floored : fallback
}

export function resolveRestartPolicy(options = {}, env = process.env) {
  return {
    // 0 = self-healing off (calls fail fast after the first crash).
    max: toInt(options.restartMax ?? env.MCP_BRIDGE_RESTART_MAX, DEFAULT_RESTART_MAX, 0),
    windowMs: toInt(
      options.restartWindowMs ?? env.MCP_BRIDGE_RESTART_WINDOW_MS,
      DEFAULT_RESTART_WINDOW_MS,
      1,
    ),
    backoffMs: toInt(
      options.restartBackoffMs ?? env.MCP_BRIDGE_RESTART_BACKOFF_MS,
      DEFAULT_RESTART_BACKOFF_MS,
      0,
    ),
  }
}

/** Error carrying a machine-readable `code`, so the tool layer can hand the model
 *  a structured failure instead of an opaque message. */
export function restartError(code, message, { retryable = false } = {}) {
  const error = new Error(message)
  error.code = code
  error.retryable = retryable
  return error
}

/** A supervisor close()s its child on hard exits; one process-level hook serves
 *  every instance so tests (and hot reloads) cannot pile up listeners. */
const live = new Set()
let exitGuardInstalled = false

function track(supervisor) {
  live.add(supervisor)
  if (exitGuardInstalled) return
  exitGuardInstalled = true
  process.on('exit', () => {
    for (const s of live) {
      try { s.close() } catch { /* ignore */ }
    }
    live.clear()
  })
}

function untrack(supervisor) {
  live.delete(supervisor)
}

/**
 * Wrap a spawn factory in a restarting, fail-fast boundary.
 *
 * @param {object} options
 * @param {() => object} options.start  Spawn one client (initialize/listTools/
 *   callTool/close, optional onExit). Called once at boot and once per restart.
 * @param {object} [options.policy]     { max, windowMs, backoffMs }.
 * @param {number} [options.initTimeoutMs]
 * @param {(message: string) => void} [options.log]
 * @param {(ctx: {client, init, tools, supervisor}) => any} [options.onRestart]
 *   Runs after a successful restart; a throw is logged, never propagated.
 * @param {(ctx: {reason, supervisor}) => any} [options.onSuspend]
 *   Runs once the server is given up (budget spent, or self-healing disabled);
 *   a throw is logged, never propagated.
 */
export function createServerSupervisor({
  start,
  policy = {},
  initTimeoutMs = 30000,
  log = (message) => console.error(message),
  onRestart,
  onSuspend,
} = {}) {
  if (typeof start !== 'function') throw new TypeError('createServerSupervisor: start() is required')
  const max = toInt(policy.max, DEFAULT_RESTART_MAX, 0)
  const windowMs = toInt(policy.windowMs, DEFAULT_RESTART_WINDOW_MS, 1)
  const backoffMs = toInt(policy.backoffMs, DEFAULT_RESTART_BACKOFF_MS, 0)
  const initMs = Number.isFinite(initTimeoutMs) && initTimeoutMs > 0 ? initTimeoutMs : 30000

  let state = 'starting'
  let reason = ''
  let current
  let lastInit
  let lastTools = []
  let lastStderr = ''
  let lastExit
  let stopped = false
  let timer
  let consecutiveFailures = 0
  const attempts = []

  function failure() {
    if (stopped || state === 'stopped') {
      return restartError(ERR_STOPPED, 'MCP server is shut down (plugin disposed); no tool calls are possible.')
    }
    if (state === 'suspended') {
      const code = max === 0 ? ERR_RESTART_DISABLED : ERR_UNAVAILABLE
      return restartError(
        code,
        `MCP server is unavailable: ${reason || 'the server is not running'}.`
        + ' Reload the plugin to try again.',
      )
    }
    if (state !== 'ready') {
      return restartError(
        ERR_RESTARTING,
        `MCP server is restarting after an unexpected exit (${attempts.length}/${max} restart attempts used);`
        + ' retry in a few seconds.',
        { retryable: true },
      )
    }
    return null
  }

  function pruneAttempts(now) {
    while (attempts.length > 0 && now - attempts[0] >= windowMs) attempts.shift()
  }

  function closeCurrent() {
    const client = current
    current = undefined
    try { client?.close?.() } catch { /* ignore */ }
  }

  async function startGeneration() {
    const client = start()
    if (!client || typeof client.initialize !== 'function'
      || typeof client.listTools !== 'function' || typeof client.callTool !== 'function') {
      throw new Error('start() must return an MCP client with initialize/listTools/callTool')
    }
    current = client
    // Subscribe BEFORE initialize: a server that answers initialize and then
    // dies while we list tools must still be noticed.
    if (typeof client.onExit === 'function') {
      try { client.onExit((info) => handleExit(client, info)) } catch { /* ignore */ }
    }
    try {
      const init = await client.initialize(initMs)
      const tools = await client.listTools()
      lastInit = init
      lastTools = Array.isArray(tools) ? tools : []
      return { client, init, tools: lastTools }
    } catch (error) {
      lastStderr = typeof client.stderrTail === 'string' ? client.stderrTail : lastStderr
      if (current === client) current = undefined
      try { client.close?.() } catch { /* ignore */ }
      throw error
    }
  }

  function exitDetail(info) {
    if (info?.error) return ` (${info.error})`
    if (info?.code !== undefined && info?.code !== null) return ` (exit code ${info.code})`
    if (info?.signal) return ` (signal ${info.signal})`
    return ''
  }

  function giveUp(note) {
    state = 'suspended'
    reason = note
    log(`[mcp-bridge] giving up on the MCP server: ${note}; tool calls now fail fast until the plugin is reloaded`)
    notifySuspend()
  }

  /** Tell the owner that the server is gone for good: it can drop dead tool sets
   *  (in lazy mode, unloading them brings the bootstrap entry back so the model
   *  gets the "cannot restart" error instead of dead tools). */
  function notifySuspend() {
    if (typeof onSuspend !== 'function') return
    try { onSuspend({ reason, supervisor: api }) }
    catch (error) { log(`[mcp-bridge] suspend hook failed: ${error?.message || error}`) }
  }

  function scheduleRestart() {
    if (stopped) return
    pruneAttempts(Date.now())
    if (attempts.length >= max) {
      giveUp(`${attempts.length} restart attempts within ${seconds(windowMs)}s failed`)
      return
    }
    const exponent = Math.min(consecutiveFailures, MAX_BACKOFF_EXPONENT)
    const delay = backoffMs * 2 ** exponent
    // unref: a pending restart must never keep the host process alive.
    timer = setTimeout(() => {
      timer = undefined
      // attempt() contains its own failures; this catch only guards the host
      // against a surprise (a throwing log sink, for instance).
      attempt().catch((error) => log(`[mcp-bridge] restart attempt failed unexpectedly: ${error?.message || error}`))
    }, delay)
    timer.unref?.()
    log(`[mcp-bridge] restart attempt ${attempts.length + 1}/${max} in ${delay}ms`)
  }

  function handleExit(client, info) {
    if (stopped) return
    // A stale generation (we already replaced it) or an exit during a start /
    // restart attempt: that attempt's own rejection is the signal, not this.
    if (client !== current || state !== 'ready') return
    lastExit = info ?? {}
    if (typeof client.stderrTail === 'string' && client.stderrTail) lastStderr = client.stderrTail
    const detail = exitDetail(info)
    if (max === 0) {
      state = 'suspended'
      reason = `the server exited${detail} and automatic restart is disabled (MCP_BRIDGE_RESTART_MAX=0)`
      log(`[mcp-bridge] MCP server exited unexpectedly${detail}; automatic restart is disabled (MCP_BRIDGE_RESTART_MAX=0); calls fail fast until the plugin is reloaded`)
      notifySuspend()
      return
    }
    state = 'restarting'
    log(`[mcp-bridge] MCP server exited unexpectedly${detail}; restarting (max ${max} per ${seconds(windowMs)}s)`)
    scheduleRestart()
  }

  async function attempt() {
    if (stopped || state !== 'restarting') return
    attempts.push(Date.now())
    try {
      const result = await startGeneration()
      if (stopped) {
        try { result.client.close?.() } catch { /* ignore */ }
        return
      }
      state = 'ready'
      reason = ''
      consecutiveFailures = 0
      log(`[mcp-bridge] MCP server restarted (${lastTools.length} tools listed); fail-fast lifted`)
      if (typeof onRestart === 'function') {
        try { await onRestart({ client: facade, init: lastInit, tools: lastTools, supervisor: api }) }
        catch (error) { log(`[mcp-bridge] restart hook failed: ${error?.message || error}`) }
      }
    } catch (error) {
      if (stopped) return
      consecutiveFailures += 1
      log(`[mcp-bridge] restart attempt ${attempts.length}/${max} failed: ${error?.message || error}`)
      scheduleRestart()
    }
  }

  /** Facade handed to every tool definition. Stable across restarts: a tool
   *  closure keeps working because it never captured a child client. */
  const facade = {
    async callTool(name, args) {
      const blocked = failure()
      if (blocked) throw blocked
      const client = current
      try {
        return await client.callTool(name, args)
      } catch (error) {
        const after = failure()
        if (after) throw after
        throw error
      }
    },
  }

  async function startNow() {
    if (stopped) throw restartError(ERR_STOPPED, 'MCP server supervisor is closed')
    state = 'starting'
    try {
      const result = await startGeneration()
      state = 'ready'
      consecutiveFailures = 0
      reason = ''
      return result
    } catch (error) {
      state = 'suspended'
      reason = `the server could not start: ${error?.message || error}`
      throw error
    }
  }

  function closeNow() {
    if (stopped) return
    stopped = true
    state = 'stopped'
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    untrack(api)
    closeCurrent()
  }

  const api = {
    /** Stable facade: pass THIS to buildToolDefinitions. */
    get client() { return facade },
    get state() { return state },
    get tools() { return lastTools },
    get init() { return lastInit },
    get child() { return current?.child },
    get stderrTail() { return (current && current.stderrTail) || lastStderr },
    get lastExit() { return lastExit },
    get attempts() { return attempts.length },
    get reason() { return reason },
    /** Structured failure for the current state, or null when calls may proceed. */
    failure,
    start: startNow,
    close: closeNow,
    status() {
      return {
        state,
        reason,
        attempts: attempts.length,
        max,
        windowMs,
        backoffMs,
        tools: lastTools.length,
        lastExit,
      }
    },
  }
  track(api)
  return api
}
