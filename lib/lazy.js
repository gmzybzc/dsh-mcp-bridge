/**
 * Lazy exposure for MCP tools.
 *
 * One small bootstrap tool stays in the prompt; the real tools are registered
 * per Agent only after the model asks for them. This mirrors how
 * dsh-vision-toolkit and dsh-ops/discovery expose tools on demand: the catalog
 * entry is cheap, the schemas arrive when the task needs them.
 *
 * Why: a Playwright MCP server offers ~25 tools, and even the 12-tool default
 * set costs prompt surface in every session that never touches a browser.
 *
 * Unload after use: activation is not permanent. The moment the turn that used
 * the browser closes (`session/event` -> `turn/end`), that Agent's tools are
 * disposed and the bootstrap entry becomes visible again, so every later request
 * is back to one small schema. `edge_close` releases immediately, and an idle
 * countdown (`MCP_BRIDGE_RELEASE_MS`, default 3 min) is the backstop for hosts or
 * turns where the event never arrives. The MCP child process stays alive, so the
 * browser stays attached and reloading costs one cheap call.
 *
 * Self-healing: the child process is owned by a restart supervisor
 * (`lib/supervisor.js`). If it dies while the plugin is alive, the supervisor
 * restarts it with a backoff, and after a successful restart this module
 * re-registers every Agent that currently has the real tools loaded (the
 * bootstrap entry stays hidden for it). While a restart is in flight, and once
 * the retry budget is spent, every tool call - including the bootstrap - fails
 * fast with a structured error instead of hanging.
 */
import {
  createMcpClient,
  buildToolDefinitions,
  DEFAULT_COMMAND,
  DEFAULT_ALLOW,
  resolveImageMode,
  withImageArgs,
} from './bridge.js'
import { createServerSupervisor, resolveRestartPolicy } from './supervisor.js'
import { planTools } from './convert.js'
import { makePruner, pruneTempImages, resolveKeep } from './cleanup.js'

export const DEFAULT_BOOTSTRAP = 'edge_tools'
/** Idle window before the browser tools unload themselves again (ms). */
export const DEFAULT_RELEASE_MS = 180000

/** 180000 -> "180", 1500 -> "1.5" (log lines only) */
function seconds(ms) {
  return ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1)
}

/** Session identity, tolerant to the two shapes the host uses (`session.header.id`, `session.id`). */
function sessionId(session) {
  if (session === undefined || session === null) return undefined
  return session.header?.id ?? session.id
}

/** True when both handles refer to the same session (identity or id). */
export function sameSession(a, b) {
  if (a === b) return true
  const id = sessionId(a)
  return id !== undefined && id === sessionId(b)
}

/** Compact description for the bootstrap entry. Deliberately says both what it
 *  unlocks and when NOT to call it, because the whole point is prompt economy. */
export function bootstrapDescription(names, { releaseMs = 0, releaseOnTurnEnd = false } = {}) {
  const lines = [
    'Load the real Edge/Chrome browser tools for this session.',
    'They are NOT loaded by default: call this only when the task actually needs',
    "to drive the browser the user is already logged into (navigate, click, type,",
    'screenshot, evaluate JS).',
    `After activation these tools appear: ${names.join(', ')}.`,
  ]
  if (releaseOnTurnEnd) {
    const when = releaseMs > 0
      ? `when the turn ends (or after ${seconds(releaseMs)}s idle)`
      : 'when the turn ends'
    lines.push(`They unload again ${when}; call this again to reload them.`)
  } else if (releaseMs > 0) {
    lines.push(
      `They unload again after ${seconds(releaseMs)}s without a browser call;`
      + ' call this again to reload them.',
    )
  }
  lines.push('Do not call it when no browser work is needed - it only adds prompt surface.')
  return lines.join(' ')
}

/** Idle window in ms; `0` (or a non-positive / unparsable value) disables the idle backstop. */
export function resolveReleaseMs(options = {}, env = process.env) {
  const raw = options.releaseMs ?? env.MCP_BRIDGE_RELEASE_MS ?? DEFAULT_RELEASE_MS
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** Release as soon as the browser-using turn ends. `MCP_BRIDGE_RELEASE_ON_TURN_END=0` turns it off. */
export function resolveReleaseOnTurnEnd(options = {}, env = process.env) {
  if (options.releaseOnTurnEnd !== undefined) return options.releaseOnTurnEnd !== false
  return env.MCP_BRIDGE_RELEASE_ON_TURN_END !== '0'
}

/**
 * Spawn the MCP server, keep a bootstrap tool registered, and register the real
 * tools per Agent on demand. Never throws: an unreachable MCP server must not
 * take the host boot down.
 */
export async function applyLazyBridge(ctx, defineTool, options = {}) {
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
  const bootstrapName = options.bootstrapName ?? env.MCP_BRIDGE_BOOTSTRAP ?? DEFAULT_BOOTSTRAP
  const releaseMs = resolveReleaseMs(options, env)
  const releaseOnTurnEnd = resolveReleaseOnTurnEnd(options, env)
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
  /** Tool plan for the CURRENT server generation; refreshed after every restart. */
  let planned = []
  const states = new Map()
  let bootstrapDispose
  let offDisposed
  let offTurnEnd
  let closed = false

  const supervisor = createServerSupervisor({
    start: () => clientFactory({ command, env, timeoutMs }),
    initTimeoutMs,
    policy: resolveRestartPolicy(options, env),
    onRestart: ({ tools }) => {
      // The restarted server may expose a slightly different list (an `npx`
      // update, a feature flag): replan so re-registered tools match it.
      planned = planTools(tools, { prefix, allow, all })
      let reloaded = 0
      let dropped = 0
      for (const [agent, state] of [...states]) {
        if (!state.active) continue // never activated: nothing to reload
        if (reloadAgent(agent, state)) reloaded += 1
        else dropped += 1
      }
      console.error(
        `[mcp-bridge] server restarted: ${planned.length}/${tools.length} tools re-listed;`
        + ` reloaded ${reloaded} agent(s)`
        + (dropped > 0 ? `, ${dropped} agent(s) fell back to ${bootstrapName}` : ''),
      )
    },
    onSuspend: ({ reason }) => {
      // No restart is coming: unload the dead tool sets and give every Agent its
      // bootstrap entry back, so the next edge_tools call reports "cannot
      // restart" instead of leaving a set of tools that can only fail.
      for (const [agent, state] of [...states]) {
        if (state.active) releaseAgent(agent, `the MCP server is unavailable (${reason})`)
      }
    },
  })
  /** Stable facade: survives restarts, so no tool closure ever captures a dead child. */
  const client = supervisor.client

  function clearTimer(state) {
    if (state?.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
  }

  /** Dispose one Agent's real tools, keeping the bootstrap hidden. */
  function dropTools(state) {
    clearTimer(state)
    for (const dispose of state.disposers.reverse()) {
      try { dispose() } catch { /* ignore */ }
    }
    state.disposers = []
    state.names = []
    state.active = false
  }

  /** Make the bootstrap entry visible again for this Agent. */
  function liftBootstrap(state) {
    try { state.lift?.() } catch { /* ignore */ }
    state.lift = undefined
  }

  function disposeAgent(agent) {
    const state = states.get(agent)
    if (state === undefined) return
    dropTools(state)
    liftBootstrap(state)
    states.delete(agent)
  }

  /** Unload one Agent's browser tools and make the bootstrap entry visible again. */
  function releaseAgent(agent, reason) {
    const state = states.get(agent)
    if (state === undefined) return false
    const count = state.names.length
    disposeAgent(agent)
    console.error(
      `[mcp-bridge] released ${count} browser tools after ${reason};`
      + ` ${bootstrapName} is visible again`,
    )
    return true
  }

  /** (Re)start the idle countdown used as a backstop for an Agent with the tools loaded. */
  function armRelease(agent) {
    if (releaseMs <= 0) return
    const state = states.get(agent)
    if (state === undefined || !state.active) return
    clearTimer(state)
    state.timer = setTimeout(() => {
      const current = states.get(agent)
      if (current !== undefined) current.timer = undefined
      releaseAgent(agent, `${seconds(releaseMs)}s idle`)
    }, releaseMs)
    // Never keep the host event loop alive just for this countdown.
    state.timer.unref?.()
  }

  /** Register the real tools for one Agent on top of the current plan. Throws on
   *  registration failure, after rolling back whatever it already registered. */
  function registerTools(agent, state) {
    const closePlanned = planned.find((tool) => tool.mcpName === 'browser_close')
    const definitions = buildToolDefinitions(defineTool, planned, client, {
      onCall(name) {
        if (closePlanned !== undefined && name === closePlanned.name) {
          // Closing the page ends the browsing task: unload right after this call
          // returns (deferred a tick so the close result itself still arrives).
          const timer = setTimeout(() => { releaseAgent(agent, 'browser close') }, 0)
          timer.unref?.()
          return
        }
        armRelease(agent)
      },
      afterCall: prune,
    })
    const disposers = []
    try {
      for (const definition of definitions) {
        disposers.push(agent.ctx.tools.register(definition))
      }
    } catch (error) {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* ignore */ }
      }
      throw error
    }

    state.disposers = disposers
    state.names = definitions.map((definition) => definition.name)
    state.session = agent.session
    state.active = true
  }

  function activate(agent) {
    let state = states.get(agent)
    if (state === undefined) {
      state = {
        active: false,
        disposers: [],
        names: [],
        timer: undefined,
        session: agent.session,
      }
      states.set(agent, state)
    }
    if (state.active) return { activated: false, tools: [...state.names] }

    registerTools(agent, state)
    // The bootstrap entry has done its job for this Agent; hide it so the
    // prompt returns to a single, smaller surface.
    try { state.lift = agent.ctx.tools.restrict({ deny: [bootstrapName] }) } catch { /* ignore */ }
    armRelease(agent)
    return { activated: true, tools: [...state.names] }
  }

  /** After a restart: rebuild a loaded Agent's tools from the new plan. On failure
   *  the Agent falls back to the bootstrap entry instead of a dead tool set. */
  function reloadAgent(agent, state) {
    dropTools(state)
    if (planned.length === 0) {
      liftBootstrap(state)
      return false
    }
    try {
      registerTools(agent, state)
    } catch (error) {
      liftBootstrap(state)
      console.error(`[mcp-bridge] could not reload tools after restart: ${error?.message || error}`)
      return false
    }
    armRelease(agent)
    return true
  }

  /** Release every loaded Agent whose session just closed a turn. */
  function onSessionEvent(session, event) {
    if (!releaseOnTurnEnd || event?.type !== 'turn/end') return
    for (const [agent, state] of [...states]) {
      if (state.session !== undefined && sameSession(state.session, session)) {
        releaseAgent(agent, 'turn ended')
      }
    }
  }

  const close = () => {
    if (closed) return
    closed = true
    for (const agent of [...states.keys()]) disposeAgent(agent)
    try { bootstrapDispose?.() } catch { /* ignore */ }
    try { offDisposed?.() } catch { /* ignore */ }
    try { offTurnEnd?.() } catch { /* ignore */ }
    supervisor.close()
  }

  try {
    const { init, tools } = await supervisor.start()
    planned = planTools(tools, { prefix, allow, all })

    // No tools matched: a bootstrap that can only load nothing would hide
    // itself on activation and leave the Agent with neither tools nor a way
    // to retry. Expose nothing instead (zero prompt cost).
    if (planned.length === 0) {
      console.error(
        `[mcp-bridge] lazy mode: 0/${tools.length} tools matched (prefix "${prefix}");`
        + ' no bootstrap tool registered',
      )
      supervisor.close()
      return {
        registered: [],
        total: tools.length,
        mode: 'lazy',
        tools: [],
        releaseMs,
        releaseOnTurnEnd,
      }
    }

    const bootstrap = defineTool({
      name: bootstrapName,
      description: bootstrapDescription(planned.map((tool) => tool.name), { releaseMs, releaseOnTurnEnd }),
      parameters: {},
      output: {
        schema: {
          type: 'object',
          // dsh-tools 0.3 requires every object schema to state this explicitly.
          additionalProperties: false,
          properties: {
            activated: { type: 'boolean', required: true },
            tools: { type: 'array', items: { type: 'string' }, required: true },
            error: { type: 'json' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: async (_args, exec) => {
        if (exec.agent === undefined) {
          throw new Error(`${bootstrapName}: an Agent Session is required`)
        }
        // A crash in flight (or an exhausted retry budget) must not hang or look
        // like a successful activation: return a structured, retryable error.
        const blocked = supervisor.failure()
        if (blocked) {
          return {
            activated: false,
            tools: [],
            error: { code: blocked.code, message: blocked.message, ...(blocked.retryable ? { retryable: true } : {}) },
          }
        }
        return activate(exec.agent)
      },
      presentCall: () => ({ card: 'generic', title: 'Load Edge browser tools', kind: 'execute' }),
    })
    bootstrapDispose = ctx.tools.register(bootstrap)

    if (typeof ctx.on === 'function') {
      offDisposed = ctx.on('agent/disposed', ({ agent }) => { disposeAgent(agent) })
      if (releaseOnTurnEnd) {
        offTurnEnd = ctx.on('session/event', (session, event) => { onSessionEvent(session, event) })
      }
    }

    if (typeof ctx.effect === 'function') ctx.effect(() => close)
    else process.on('exit', close)

    const when = releaseOnTurnEnd
      ? `turn end${releaseMs > 0 ? ` / ${seconds(releaseMs)}s idle` : ''}`
      : (releaseMs > 0 ? `${seconds(releaseMs)}s idle` : 'disabled')
    console.error(
      `[mcp-bridge] lazy mode: 1 bootstrap tool (${bootstrapName}), ${planned.length}/${tools.length} tools`
      + ` from ${init?.serverInfo?.name || 'MCP'} (prefix "${prefix}"; unload after ${when})`,
    )
    return {
      registered: [bootstrapName],
      mode: 'lazy',
      total: tools.length,
      tools: planned.map((tool) => tool.name),
      releaseMs,
      releaseOnTurnEnd,
    }
  } catch (e) {
    console.error(`[mcp-bridge] not available: ${e.message}; stderr tail: ${supervisor.stderrTail.slice(-600)}`)
    supervisor.close()
    return { registered: [], total: 0, mode: 'lazy', error: String(e.message || e) }
  }
}
