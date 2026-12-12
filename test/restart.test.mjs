/**
 * Self-healing tests: a crashed MCP server is restarted with backoff, calls fail
 * fast while it is down, loaded Agents get their tools back after the restart,
 * and the retry budget (or MCP_BRIDGE_RESTART_MAX=0) stops the loop.
 *
 * The supervisor tests drive FAKE clients (no processes). The last two tests use
 * a real child process (test/fixtures/crashy-mcp.mjs) to prove the exit listener
 * is wired to an actual `child.on('exit')`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createServerSupervisor,
  resolveRestartPolicy,
  restartError,
  DEFAULT_RESTART_MAX,
  DEFAULT_RESTART_WINDOW_MS,
  DEFAULT_RESTART_BACKOFF_MS,
} from '../lib/supervisor.js'
import { applyLazyBridge, DEFAULT_BOOTSTRAP } from '../lib/lazy.js'
import { applyBridge } from '../lib/bridge.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CRASHY = join(ROOT, 'test', 'fixtures', 'crashy-mcp.mjs')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

/** Poll until `predicate()` is truthy (test helper; throws instead of hanging).
 *  An async predicate is awaited before its result is judged. */
async function waitFor(predicate, { timeout = 4000, interval = 10 } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error('waitFor: timed out')
    await delay(interval)
  }
}

/** Stand-in for one spawned MCP server (one "generation"). */
class FakeClient {
  constructor({ initError } = {}) {
    this.initError = initError
    this.exitHandlers = []
    this.closed = false
    this.exited = false
    this.calls = []
  }

  async initialize() {
    if (this.initError) throw this.initError
    return { protocolVersion: '2025-06-18', serverInfo: { name: 'fake-mcp', version: '0.0.1' } }
  }

  async listTools() { return TOOLS }

  async callTool(name, args) {
    if (this.exited) throw new Error('MCP server exited with code 1')
    this.calls.push(name)
    if (name === 'browser_navigate') {
      return { content: [{ type: 'text', text: 'navigated to ' + (args?.url ?? '?') }] }
    }
    return { content: [{ type: 'text', text: 'ok:' + name }] }
  }

  onExit(fn) {
    if (this.exited) {
      fn({ code: 1 })
      return () => {}
    }
    this.exitHandlers.push(fn)
    return () => {
      const index = this.exitHandlers.indexOf(fn)
      if (index >= 0) this.exitHandlers.splice(index, 1)
    }
  }

  /** Kill this generation the way a real crash would: exit event, no response. */
  crash(code = 1) {
    if (this.exited) return
    this.exited = true
    this.closed = true
    for (const fn of this.exitHandlers.splice(0)) fn({ code, signal: null })
  }

  close() { this.closed = true }
}

/** Spawn factory: hands out FakeClients and can be told to fail the next N starts. */
function fakeFactory({ failStarts = 0 } = {}) {
  const created = []
  let failures = failStarts
  const factory = () => {
    const client = new FakeClient(failures > 0 ? { initError: new Error('spawn ENOENT') } : {})
    if (failures > 0) failures -= 1
    created.push(client)
    return client
  }
  factory.created = created
  factory.latest = () => created.at(-1)
  factory.queueFailures = (n) => { failures = n }
  return factory
}

const POLICY = { max: 3, windowMs: 60000, backoffMs: 5 }

function makeSupervisor(factory, policy = POLICY, log = []) {
  return createServerSupervisor({
    start: factory,
    policy,
    initTimeoutMs: 1000,
    log: (message) => log.push(message),
  })
}

// ---------------------------------------------------------------------------
// policy resolution
// ---------------------------------------------------------------------------

test('resolveRestartPolicy reads the env, defaults the rest, and rejects junk', () => {
  assert.deepEqual(resolveRestartPolicy({}, {}), {
    max: DEFAULT_RESTART_MAX,
    windowMs: DEFAULT_RESTART_WINDOW_MS,
    backoffMs: DEFAULT_RESTART_BACKOFF_MS,
  })
  assert.equal(DEFAULT_RESTART_MAX, 3)
  assert.deepEqual(resolveRestartPolicy({}, {
    MCP_BRIDGE_RESTART_MAX: '0',
    MCP_BRIDGE_RESTART_WINDOW_MS: '90000',
    MCP_BRIDGE_RESTART_BACKOFF_MS: '250',
  }), { max: 0, windowMs: 90000, backoffMs: 250 })
  // Unparsable / negative / empty values fall back instead of producing NaN timeouts.
  assert.deepEqual(resolveRestartPolicy({}, {
    MCP_BRIDGE_RESTART_MAX: 'lots',
    MCP_BRIDGE_RESTART_WINDOW_MS: '-5',
    MCP_BRIDGE_RESTART_BACKOFF_MS: 'soon',
  }), { max: 3, windowMs: 300000, backoffMs: 1000 })
  assert.equal(resolveRestartPolicy({}, { MCP_BRIDGE_RESTART_MAX: '' }).max, 3, 'an empty var is unset, not 0')
  assert.equal(resolveRestartPolicy({}, { MCP_BRIDGE_RESTART_BACKOFF_MS: ' 250 ' }).backoffMs, 250)
  // Explicit options win over the environment.
  assert.equal(resolveRestartPolicy({ restartMax: 1 }, { MCP_BRIDGE_RESTART_MAX: '3' }).max, 1)
  assert.equal(resolveRestartPolicy({ restartBackoffMs: 0 }, {}).backoffMs, 0)
})

test('restartError carries a code and a retryable flag', () => {
  const error = restartError('mcp_server_restarting', 'nope', { retryable: true })
  assert.ok(error instanceof Error)
  assert.equal(error.code, 'mcp_server_restarting')
  assert.equal(error.retryable, true)
})

// ---------------------------------------------------------------------------
// state machine
// ---------------------------------------------------------------------------

test('a crash triggers a restart: calls fail fast meanwhile, then work again', async () => {
  const log = []
  const factory = fakeFactory()
  const supervisor = makeSupervisor(factory, POLICY, log)
  const { init, tools } = await supervisor.start()
  assert.equal(init.serverInfo.name, 'fake-mcp')
  assert.equal(tools.length, TOOLS.length)
  assert.equal(supervisor.state, 'ready')
  assert.equal(await supervisor.client.callTool('browser_snapshot', {}).then((r) => r.content[0].text), 'ok:browser_snapshot')

  factory.latest().crash(2)
  assert.equal(supervisor.state, 'restarting', 'an unexpected exit enters the restart state')
  assert.equal(factory.created.length, 1, 'the restart is deferred by the backoff, not immediate')

  // Fast, structured failure while restarting (no hang, no timeout).
  const startedAt = Date.now()
  await assert.rejects(
    () => supervisor.client.callTool('browser_snapshot', {}),
    (error) => {
      assert.equal(error.code, 'mcp_server_restarting')
      assert.equal(error.retryable, true)
      assert.match(error.message, /restarting/)
      return true
    },
  )
  assert.ok(Date.now() - startedAt < 500, 'the failure is immediate')

  await waitFor(() => supervisor.state === 'ready')
  assert.equal(factory.created.length, 2, 'a fresh server generation was spawned')
  assert.match(log.join('\n'), /exited unexpectedly \(exit code 2\)/)
  assert.match(log.join('\n'), /restarted/)

  const out = await supervisor.client.callTool('browser_navigate', { url: 'https://example.com' })
  assert.equal(out.content[0].text, 'navigated to https://example.com')
  supervisor.close()
})

test('restarts back off exponentially and give up after the budget', async () => {
  const log = []
  const factory = fakeFactory()
  const supervisor = makeSupervisor(factory, { max: 3, windowMs: 60000, backoffMs: 10 }, log)
  await supervisor.start()

  factory.queueFailures(10) // every restart attempt fails to start
  factory.latest().crash(1)
  await waitFor(() => supervisor.state === 'suspended', { timeout: 4000 })

  assert.equal(supervisor.attempts, 3, 'exactly max attempts inside the window')
  const joined = log.join('\n')
  assert.match(joined, /restart attempt 1\/3 in 10ms/)
  assert.match(joined, /restart attempt 2\/3 in 20ms/)
  assert.match(joined, /restart attempt 3\/3 in 40ms/)
  assert.match(joined, /giving up/, 'giving up is logged explicitly')

  await assert.rejects(
    () => supervisor.client.callTool('browser_snapshot', {}),
    (error) => {
      assert.equal(error.code, 'mcp_server_unavailable')
      assert.match(error.message, /unavailable/)
      return true
    },
  )

  await delay(100) // nothing may be scheduled after giving up
  assert.equal(supervisor.attempts, 3)
  assert.equal(factory.created.length, 4, 'no further spawns after giving up')
  supervisor.close()
})

test('the budget is a sliding window: an old restart does not count', async () => {
  const factory = fakeFactory()
  const supervisor = makeSupervisor(factory, { max: 1, windowMs: 40, backoffMs: 1 })
  await supervisor.start()

  factory.latest().crash(1)
  await waitFor(() => supervisor.state === 'ready')
  assert.equal(supervisor.attempts, 1)

  await delay(60) // the first attempt falls out of the 40ms window
  factory.latest().crash(1)
  await waitFor(() => supervisor.state === 'ready')
  assert.equal(factory.created.length, 3, 'restarted again instead of giving up')
  assert.equal(supervisor.attempts, 1, 'the stale attempt was pruned')
  supervisor.close()
})

test('MCP_BRIDGE_RESTART_MAX=0 disables self-healing and fails fast', async () => {
  const factory = fakeFactory()
  const supervisor = makeSupervisor(factory, { max: 0, windowMs: 60000, backoffMs: 1 })
  await supervisor.start()
  factory.latest().crash(9)
  assert.equal(supervisor.state, 'suspended')
  assert.match(supervisor.reason, /RESTART_MAX=0/)
  await assert.rejects(
    () => supervisor.client.callTool('browser_snapshot', {}),
    (error) => {
      assert.equal(error.code, 'mcp_server_restart_disabled')
      return true
    },
  )
  await delay(40)
  assert.equal(factory.created.length, 1, 'no restart is attempted')
  assert.equal(supervisor.attempts, 0)
  supervisor.close()
})

test('close() cancels a pending restart and refuses further calls', async () => {
  const factory = fakeFactory()
  const supervisor = makeSupervisor(factory, { max: 3, windowMs: 60000, backoffMs: 50 })
  await supervisor.start()
  factory.latest().crash(1)
  assert.equal(supervisor.state, 'restarting')

  supervisor.close()
  assert.equal(supervisor.state, 'stopped')
  await delay(120)
  assert.equal(factory.created.length, 1, 'the scheduled restart never ran')
  await assert.rejects(
    () => supervisor.client.callTool('browser_snapshot', {}),
    (error) => error.code === 'mcp_server_stopped',
  )
})

test('a failed first start is not retried (boot stays inert)', async () => {
  const factory = fakeFactory({ failStarts: 1 })
  const supervisor = makeSupervisor(factory)
  await assert.rejects(() => supervisor.start(), /spawn ENOENT/)
  assert.equal(supervisor.state, 'suspended')
  assert.equal(factory.created.length, 1)
  await delay(40)
  assert.equal(factory.created.length, 1, 'no background retry loop at boot')
  supervisor.close()
})

// ---------------------------------------------------------------------------
// lazy bridge integration (fake MCP server, same shape as lazy.test.mjs)
// ---------------------------------------------------------------------------

function fakeAgentCtx() {
  const registered = []
  const restricts = []
  return {
    registered,
    restricts,
    tools: {
      register(def) { registered.push(def); return () => { def.__disposed = true } },
      restrict(options) { restricts.push(options); return () => { restricts.push('lifted') } },
    },
  }
}

function fakeCtx() {
  const registered = []
  const listeners = new Map()
  const effects = []
  return {
    registered,
    tools: { register(def) { registered.push(def); return () => { def.__disposed = true } } },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event)
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose) },
    runEffects() { for (const dispose of effects.splice(0)) dispose() },
  }
}

const LAZY_OPTS = {
  command: 'fake-mcp',
  prefix: 'edge',
  env: {},
  timeoutMs: 1000,
  releaseMs: 0,
  restartMax: 3,
  restartWindowMs: 60000,
  restartBackoffMs: 5,
}

test('while restarting, edge_tools and the loaded tools fail fast with a structured error', async () => {
  const factory = fakeFactory()
  const ctx = fakeCtx()
  await applyLazyBridge(ctx, (d) => d, { ...LAZY_OPTS, createClient: factory })
  const bootstrap = ctx.registered[0]
  assert.equal(bootstrap.name, DEFAULT_BOOTSTRAP)

  const agent = { ctx: fakeAgentCtx() }
  await bootstrap.execute({}, { agent })
  assert.equal(agent.ctx.registered.length, 5)
  const nav = agent.ctx.registered.find((d) => d.name === 'edge_navigate')
  assert.equal((await nav.execute({ url: 'https://a.example' })).ok, true)

  factory.latest().crash(1)

  // The bootstrap: structured "restarting", never a hang and never a success.
  const startedAt = Date.now()
  const blocked = await bootstrap.execute({}, { agent })
  assert.equal(blocked.activated, false)
  assert.deepEqual(blocked.tools, [])
  assert.equal(blocked.error.code, 'mcp_server_restarting')
  assert.equal(blocked.error.retryable, true)

  // An already-registered edge_* tool: ok:false + code, immediately.
  const failed = await nav.execute({ url: 'https://b.example' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'mcp_server_restarting')
  assert.equal(failed.error.retryable, true)
  assert.ok(Date.now() - startedAt < 500, 'fast failure, not the 1s call timeout')

  ctx.runEffects()
})

test('after a restart the loaded Agent gets its tools back by name; the bootstrap stays hidden', async () => {
  const factory = fakeFactory()
  const ctx = fakeCtx()
  await applyLazyBridge(ctx, (d) => d, { ...LAZY_OPTS, createClient: factory })
  const bootstrap = ctx.registered[0]

  const agent = { ctx: fakeAgentCtx(), session: { header: { id: 'sess-restart' } } }
  const untouched = { ctx: fakeAgentCtx() } // never activated
  const first = await bootstrap.execute({}, { agent })
  assert.equal(first.activated, true)

  factory.latest().crash(1)
  await waitFor(() => agent.ctx.registered.length === 10, { timeout: 4000 })

  const oldTools = agent.ctx.registered.slice(0, 5)
  assert.ok(oldTools.every((d) => d.__disposed), 'the old generation is disposed')
  const newTools = agent.ctx.registered.slice(5)
  assert.deepEqual(
    newTools.map((d) => d.name).sort(),
    ['edge_close', 'edge_fill_form', 'edge_navigate', 'edge_snapshot', 'edge_take_screenshot'],
    'the same names are registered again',
  )

  const nav = newTools.find((d) => d.name === 'edge_navigate')
  const out = await nav.execute({ url: 'https://c.example' })
  assert.equal(out.ok, true)
  assert.match(out.text, /navigated to https:\/\/c\.example/)

  // The bootstrap is hidden again for that Agent: only the original deny stands.
  assert.equal(agent.ctx.restricts.filter((r) => r === 'lifted').length, 0, 'no lift during the restart')
  assert.deepEqual(agent.ctx.restricts[0], { deny: [DEFAULT_BOOTSTRAP] })

  // Untouched Agents are unaffected: no tools, bootstrap still visible.
  assert.equal(untouched.ctx.registered.length, 0)
  assert.equal(untouched.ctx.restricts.length, 0)

  // Release still works after a restart.
  ctx.emit('session/event', agent.session, { type: 'turn/end' })
  assert.ok(newTools.every((d) => d.__disposed), 'turn end unloads the reloaded tools')
  assert.equal(agent.ctx.restricts.at(-1), 'lifted')
  ctx.runEffects()
})

test('MCP_BRIDGE_RESTART_MAX=0: after a crash the bootstrap reports "cannot restart"', async () => {
  const factory = fakeFactory()
  const ctx = fakeCtx()
  await applyLazyBridge(ctx, (d) => d, { ...LAZY_OPTS, restartMax: 0, createClient: factory })
  const bootstrap = ctx.registered[0]
  const agent = { ctx: fakeAgentCtx() }
  await bootstrap.execute({}, { agent })

  factory.latest().crash(1)
  assert.ok(agent.ctx.registered.every((d) => d.__disposed), 'dead tools are unloaded')
  assert.equal(agent.ctx.restricts.at(-1), 'lifted', 'the bootstrap entry comes back')

  const blocked = await bootstrap.execute({}, { agent })
  assert.equal(blocked.activated, false)
  assert.equal(blocked.error.code, 'mcp_server_restart_disabled')
  assert.equal(blocked.error.retryable, undefined, 'not retryable without self-healing')
  assert.match(blocked.error.message, /RESTART_MAX=0/)

  // A stale tool handle (already unregistered) still fails structurally, never hangs.
  const nav = agent.ctx.registered.find((d) => d.name === 'edge_navigate')
  const failed = await nav.execute({ url: 'https://d.example' })
  assert.equal(failed.error.code, 'mcp_server_restart_disabled')
  await delay(30)
  assert.equal(factory.created.length, 1, 'no restart attempt')
  ctx.runEffects()
})

test('after giving up, the loaded tools are unloaded and edge_tools explains the failure', async () => {
  const log = []
  const factory = fakeFactory()
  const ctx = fakeCtx()
  await applyLazyBridge(ctx, (d) => d, {
    ...LAZY_OPTS,
    restartMax: 2,
    restartBackoffMs: 5,
    createClient: factory,
  })
  const bootstrap = ctx.registered[0]
  const agent = { ctx: fakeAgentCtx() }
  await bootstrap.execute({}, { agent })
  assert.equal(agent.ctx.registered.filter((d) => !d.__disposed).length, 5)

  factory.queueFailures(5) // no restart can succeed
  factory.latest().crash(1)
  await waitFor(() => agent.ctx.registered.every((d) => d.__disposed), { timeout: 4000 })

  assert.equal(agent.ctx.restricts.at(-1), 'lifted', 'the bootstrap is visible again')
  const blocked = await bootstrap.execute({}, { agent })
  assert.equal(blocked.activated, false)
  assert.equal(blocked.error.code, 'mcp_server_unavailable')
  assert.match(blocked.error.message, /Reload the plugin/)
  assert.equal(factory.created.length, 3, '1 initial + 2 restart attempts')
  ctx.runEffects()
})

test('the eager path self-heals too: registered tools follow the new generation', async () => {
  const factory = fakeFactory()
  const ctx = fakeCtx()
  const res = await applyBridge(ctx, (d) => d, {
    command: 'fake-mcp', prefix: 'edge', env: {}, timeoutMs: 1000,
    restartMax: 3, restartWindowMs: 60000, restartBackoffMs: 5,
    createClient: factory,
  })
  assert.equal(res.registered.length, 5)
  const nav = ctx.registered.find((d) => d.name === 'edge_navigate')
  assert.equal((await nav.execute({ url: 'https://e.example' })).ok, true)

  factory.latest().crash(1)
  const failed = await nav.execute({ url: 'https://f.example' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'mcp_server_restarting')

  await waitFor(() => factory.created.length === 2)
  await waitFor(async () => (await nav.execute({ url: 'https://g.example' })).ok === true)
  ctx.runEffects()
})

// ---------------------------------------------------------------------------
// real child process: a crash is detected from child.on('exit')
// ---------------------------------------------------------------------------

test('a real server process that exits mid-call is restarted', async () => {
  const ctx = fakeCtx()
  const res = await applyLazyBridge(ctx, (d) => d, {
    command: `node "${CRASHY}"`,
    prefix: 'edge',
    env: {},
    timeoutMs: 5000,
    releaseMs: 0,
    restartMax: 3,
    restartWindowMs: 60000,
    restartBackoffMs: 20,
  })
  assert.deepEqual(res.tools.sort(), ['edge_close', 'edge_fill_form', 'edge_navigate', 'edge_snapshot', 'edge_take_screenshot'])
  const bootstrap = ctx.registered[0]
  const agent = { ctx: fakeAgentCtx() }
  await bootstrap.execute({}, { agent })
  const nav = agent.ctx.registered.find((d) => d.name === 'edge_navigate')
  assert.equal((await nav.execute({ url: 'https://real.example' })).ok, true)

  const crashed = await nav.execute({ url: 'crash://now' })
  assert.equal(crashed.ok, false, 'the call that killed the server must not hang')

  // A tool call while the real process is coming back: structured, fast.
  const during = await nav.execute({ url: 'https://during.example' })
  assert.equal(during.ok, false)
  assert.match(during.error.code, /mcp_server_restarting|mcp_call_failed/)

  await waitFor(() => agent.ctx.registered.length === 10, { timeout: 15000, interval: 25 })
  const reloaded = agent.ctx.registered.slice(5).find((d) => d.name === 'edge_navigate')
  const out = await reloaded.execute({ url: 'https://after.example' })
  assert.equal(out.ok, true)
  assert.match(out.text, /navigated to https:\/\/after\.example/)
  ctx.runEffects()
})
