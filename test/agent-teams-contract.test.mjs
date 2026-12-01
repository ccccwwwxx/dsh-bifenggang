/**
 * Shared AgentTeams <-> router lifecycle contract.
 *
 * Exercises the real plugin apply() against a minimal synchronous host stub.
 * No credentials, network, or live profile are used.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const CONTRACT = Object.freeze({ contractVersion: 1, mode: 'agent-teams-complex' })
const LOW = Object.freeze({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
const PRO = Object.freeze({ provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'high' })
const SOL = Object.freeze({ provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'high' })
const ASTRA = Object.freeze({ provider: 'codex', model: 'gpt-6.2-astra', reasoningEffort: 'max' })
const FLASH_MAX = Object.freeze({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' })

const peak = (target) => ({ enabled: false, weekdays: [1], windows: [], ...target })
const POLICY = {
  schemaVersion: 2,
  revision: 1,
  utcOffsetMinutes: 480,
  holidays: [],
  tierRouting: { enabled: true, concreteThreshold: 0.55, mediumThreshold: 0.28 },
  targets: {
    low: { valley: LOW, costRouting: false, peak: peak(LOW) },
    mid: { valley: PRO, costRouting: false, peak: peak(PRO) },
    high: { valley: SOL, costRouting: false, peak: peak(SOL) },
  },
  advancedSupport: FLASH_MAX,
  roleRules: [
    { name: 'adjudicator', match: ['adjudicator'], target: ASTRA },
    { name: 'implementer', match: ['implementer'], decouple: true },
    { name: 'verifier', match: ['verifier'], tiers: { high: SOL, mid: PRO } },
  ],
}

function makeAgent(id, current = LOW) {
  const boundary = { openTurnStartSeq: null, lastTurn: 0 }
  const selections = []
  const session = {
    header: { id },
    id,
    __boundary: boundary,
    append() {},
  }
  const agent = {
    id,
    session,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    model: {
      current: () => ({ ...current }),
      select: (selection) => {
        selections.push({ ...selection })
        current = { ...selection }
      },
    },
  }
  return {
    agent,
    boundary,
    selections,
    startTurn(turn = 1) {
      boundary.openTurnStartSeq = 100 + turn
      boundary.lastTurn = turn
    },
  }
}

function bootHost({ home, current = LOW } = {}) {
  const root = home ?? mkdtempSync(join(tmpdir(), 'pv-agent-teams-'))
  const pluginDir = join(root, 'plugins', 'dsh-peak-valley-router')
  mkdirSync(pluginDir, { recursive: true })
  if (!existsSync(join(pluginDir, 'policy.json'))) {
    writeFileSync(join(pluginDir, 'policy.json'), JSON.stringify(POLICY))
  }
  if (!existsSync(join(pluginDir, 'state.json'))) {
    writeFileSync(join(pluginDir, 'state.json'), JSON.stringify({ schemaVersion: 2, revision: 1, enabled: true }))
  }

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const handlers = new Map()
  const routes = new Map()
  const disposers = []
  const llm = {
    listProviders: () => [{ id: 'deepseek-official' }, { id: 'codex' }],
    listModels: async (provider) => provider === 'codex'
      ? [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }]
      : [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }],
    resolveModelInfo: async (_provider, id) => ({
      reasoning: { efforts: id === 'gpt-6.2-astra' ? ['high', 'max'] : ['low', 'high', 'max'] },
    }),
  }
  const fake = makeAgent('captain-1', current)
  const agentsService = {
    get: (id) => id === fake.agent.id ? fake.agent : undefined,
    turnBoundaryOf: (session) => session.__boundary,
  }
  const connection = {
    fetch: {
      register: (route) => { routes.set(route.path, route); return () => {} },
    },
  }
  const registerEffect = (setup) => {
    const dispose = setup()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  }
  apply({
    llm,
    get: (name) => name === 'llm' ? llm : name === 'agents' ? agentsService : undefined,
    on: (name, handler) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {}
    },
    effect: registerEffect,
    inject: (deps, callback) => {
      if (!deps.includes('connection')) return
      callback({
        get: (name) => name === 'connection' ? connection : undefined,
        effect: registerEffect,
      })
    },
  }, {})

  function emit(name, payload, result) {
    for (const handler of handlers.get(name) ?? []) handler(payload, result)
    return result
  }

  async function call(endpoint, payload) {
    const route = routes.get(`/api/dsh-peak-valley-router.${endpoint}`)
    assert.ok(route, `${endpoint} RPC registered`)
    const response = await route.fetch(new Request(`http://localhost/api/dsh-peak-valley-router.${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'r1',
        method: `dsh-peak-valley-router.${endpoint}`,
        payload,
      }),
    }))
    return (await response.json()).result
  }

  async function cleanup({ removeHome = true } = {}) {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 30))
    if (removeHome) rmSync(root, { recursive: true, force: true })
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }

  return { root, fake, llm, emit, call, cleanup }
}

const wait = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms))
let messageSeq = 0
const message = (text = 'execute task') => ({
  id: `m${(messageSeq += 1)}`,
  source: { kind: 'agent-teams' },
  content: [{ type: 'text', text }],
})

test('planning request forces the high tier without inheriting a max baseline', async () => {
  const host = bootHost({ current: ASTRA })
  try {
    await wait()
    host.emit('agent/status', { agent: host.fake.agent, status: 'idle' })
    const ack = {}
    host.emit('agent-teams/planning-requested', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamName: 'planning',
      description: 'design the implementation',
      phase: 'create',
    }, ack)
    await ack.ready

    assert.equal(ack.ok, true)
    assert.equal(ack.contractVersion, 1)
    assert.equal(ack.mode, 'agent-teams-complex')
    assert.deepEqual(ack.route, SOL)
    assert.match(ack.decisionId, /[0-9a-f-]{20,}/)
    assert.deepEqual(host.fake.selections.at(-1), SOL, 'high tier selected, not advancedSupport/max')
    const value = (await host.call('get', {})).value
    const decision = value.recentDecisions.at(-1)
    assert.equal(decision.kind, 'planning')
    assert.equal(decision.tier, 'high')
    assert.equal(decision.applied, true)
  } finally {
    await host.cleanup()
  }
})

test('contract mismatch and router disablement never select a planning target', async () => {
  const mismatch = bootHost({ current: ASTRA })
  try {
    await wait()
    mismatch.emit('agent/status', { agent: mismatch.fake.agent, status: 'idle' })
    const ack = {}
    mismatch.emit('agent-teams/planning-requested', {
      contractVersion: 2,
      mode: 'agent-teams-complex',
      captainSessionId: 'captain-1',
      teamName: 'planning',
      phase: 'create',
    }, ack)
    assert.deepEqual([ack.ok, ack.reason], [false, 'contract-incompatible'])
    assert.equal(mismatch.fake.selections.length, 0)
    const member = {}
    mismatch.emit('agent-teams/member-route-request', {
      contractVersion: 2,
      mode: 'agent-teams-complex',
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'worker',
      task: { taskId: 't1', subject: 'run tests', judgement: 'execute' },
    }, member)
    assert.deepEqual([member.ok, member.reason, member.route], [false, 'contract-incompatible', undefined])
    const started = {}
    mismatch.emit('agent-teams/member-started', {
      contractVersion: 2,
      mode: 'agent-teams-complex',
      teamId: 'team',
      sessionId: 'session-incompatible',
      name: 'worker',
    }, started)
    assert.deepEqual([started.ok, started.reason], [false, 'contract-incompatible'])
    assert.equal((await mismatch.call('get', {})).value.managedChildren['session-incompatible'], undefined)
  } finally {
    await mismatch.cleanup()
  }

  const disabled = bootHost({ current: ASTRA })
  try {
    await wait()
    disabled.emit('agent/status', { agent: disabled.fake.agent, status: 'idle' })
    await disabled.call('toggle', { sessionId: 'captain-1', enabled: false })
    const ack = {}
    disabled.emit('agent-teams/planning-requested', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamName: 'planning',
      phase: 'create',
    }, ack)
    assert.deepEqual([ack.ok, ack.reason], [false, 'router-disabled'])
    assert.equal(disabled.fake.selections.length, 0)
  } finally {
    await disabled.cleanup()
  }
})

test('member route precedence: explicit > decoupled role > fixed/per-tier role > task', async () => {
  const host = bootHost()
  try {
    await wait()
    const explicit = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'impl',
      role: 'implementer',
      task: { taskId: 't1', subject: 'run tests', judgement: 'execute' },
      explicit: PRO,
    }, explicit)
    assert.deepEqual([explicit.ok, explicit.source, explicit.route], [true, 'explicit', PRO])
    assert.match(explicit.decisionId, /[0-9a-f-]{20,}/)

    const decoupled = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'impl',
      role: 'implementer',
      task: { taskId: 't1', subject: 'run tests', judgement: 'execute' },
    }, decoupled)
    assert.deepEqual(
      [decoupled.ok, decoupled.source, decoupled.route, decoupled.reason],
      [true, 'role', undefined, 'decoupled-role'],
    )
    assert.match(decoupled.decisionId, /[0-9a-f-]{20,}/)

    const tiered = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'verify',
      role: 'verifier',
      task: { taskId: 't2', subject: 'adjudicate evidence', judgement: 'adjudicate' },
    }, tiered)
    assert.deepEqual([tiered.ok, tiered.source, tiered.route], [true, 'role', SOL])

    const fixed = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'judge',
      role: 'adjudicator',
      task: { taskId: 't3', subject: 'run tests', judgement: 'execute' },
    }, fixed)
    assert.deepEqual([fixed.ok, fixed.source, fixed.route], [true, 'role', ASTRA])

    const task = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'worker',
      task: { taskId: 't4', subject: 'run tests', judgement: 'execute' },
    }, task)
    assert.deepEqual([task.ok, task.source, task.route], [true, 'task', LOW])
  } finally {
    await host.cleanup()
  }
})

test('the effective captain switch controls automatic routes; explicit and decoupled routes remain valid', async () => {
  const host = bootHost()
  try {
    await wait()
    await host.call('toggle', { enabled: false })
    await host.call('toggle', { sessionId: 'captain-1', enabled: false })

    const automatic = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'worker',
      task: { taskId: 't1', subject: 'run tests', judgement: 'execute' },
    }, automatic)
    assert.deepEqual([automatic.ok, automatic.reason, automatic.route], [false, 'router-disabled', undefined])

    const explicit = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'worker',
      explicit: PRO,
    }, explicit)
    assert.deepEqual([explicit.ok, explicit.source, explicit.route], [true, 'explicit', PRO])

    const decoupled = {}
    host.emit('agent-teams/member-route-request', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamId: 'team',
      memberName: 'impl',
      role: 'implementer',
    }, decoupled)
    assert.deepEqual([decoupled.ok, decoupled.source, decoupled.reason, decoupled.route], [true, 'role', 'decoupled-role', undefined])
  } finally {
    await host.cleanup()
  }

  const explicitlyEnabled = bootHost()
  try {
    await wait()
    await explicitlyEnabled.call('toggle', { enabled: false })
    await explicitlyEnabled.call('toggle', { sessionId: 'captain-1', enabled: true })
    const ack = {}
    explicitlyEnabled.emit('agent-teams/planning-requested', {
      ...CONTRACT,
      captainSessionId: 'captain-1',
      teamName: 'planning',
      phase: 'create',
    }, ack)
    assert.equal(ack.ok, true)
    assert.deepEqual(ack.route, SOL)
    assert.deepEqual(explicitlyEnabled.fake.selections.at(-1), SOL)
  } finally {
    await explicitlyEnabled.cleanup()
  }
})

test('member-aborted releases the reserved managed id across restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pv-agent-teams-abort-'))
  let host = bootHost({ home })
  try {
    await wait()
    const started = {}
    host.emit('agent-teams/member-started', {
      ...CONTRACT,
      teamId: 'team-abort',
      sessionId: 'session-abort',
      name: 'worker',
      routeDecisionId: 'decision-abort',
    }, started)
    await started.ready
    assert.equal(started.ok, true)
    assert.equal((await host.call('get', {})).value.managedChildren['session-abort'].teamId, 'team-abort')

    const aborted = {}
    host.emit('agent-teams/member-aborted', {
      ...CONTRACT,
      teamId: 'team-abort',
      sessionId: 'session-abort',
      reason: 'activation failed',
    }, aborted)
    await aborted.ready
    assert.equal(aborted.ok, true)
    assert.equal(aborted.released, true)
    const value = (await host.call('get', {})).value
    assert.equal(value.managedChildren['session-abort'], undefined)
    const disk = JSON.parse(readFileSync(join(home, 'plugins', 'dsh-peak-valley-router', 'state.json'), 'utf8'))
    assert.equal(disk.managed['session-abort'], undefined)
    assert.equal(typeof disk.managedTombstones['session-abort'], 'number')

    await host.cleanup({ removeHome: false })
    host = bootHost({ home })
    await wait()
    const afterRestart = (await host.call('get', {})).value
    assert.equal(afterRestart.managedChildren['session-abort'], undefined)
    const child = makeAgent('session-abort', PRO)
    const inbox = message('after abort')
    child.agent.inbox.nextTurn.push(inbox)
    host.emit('agent/inbox/inserted', { agent: child.agent, message: inbox })
    assert.equal(child.selections.length, 1, 'released session is routable again as a normal session')
  } finally {
    await host.cleanup()
  }
})

test('managed AgentTeams child is isolated on inbox/turn-stopping and after restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pv-agent-teams-restart-'))
  let host = bootHost({ home })
  try {
    await wait()
    const child = makeAgent('session-child-1', PRO)
    const ack = {}
    host.emit('agent-teams/member-started', {
      ...CONTRACT,
      teamId: 'team-1',
      sessionId: child.agent.id,
      name: 'worker',
      role: 'implementer',
      route: PRO,
      routeSource: 'task',
      routeDecisionId: 'decision-child',
      decisionId: 'decision-child',
    }, ack)
    await ack.ready
    assert.equal(ack.ok, true)
    assert.equal(ack.managed, true)

    const state = JSON.parse(readFileSync(join(home, 'plugins', 'dsh-peak-valley-router', 'state.json'), 'utf8'))
    const managed = state.managed[child.agent.id]
    assert.deepEqual({
      owner: managed.owner,
      mode: managed.mode,
      teamId: 'team-1',
      name: 'worker',
      role: 'implementer',
      routeDecisionId: managed.routeDecisionId,
    }, {
      owner: 'agent-teams',
      mode: 'agent-teams-complex',
      teamId: 'team-1',
      name: 'worker',
      role: 'implementer',
      routeDecisionId: 'decision-child',
    })
    assert.equal(typeof managed.createdAt, 'number')
    assert.equal(typeof managed.updatedAt, 'number')
    assert.equal(typeof managed.at, 'number')

    await host.call('toggle', { sessionId: child.agent.id, enabled: true })
    await host.call('toggle', { enabled: true })
    const inbox = message('future task')
    child.agent.inbox.nextTurn.push(inbox)
    host.emit('agent/inbox/inserted', { agent: child.agent, message: inbox })
    child.startTurn(1)
    host.emit('agent/turn-stopping', { agent: child.agent, turn: 1 })
    await wait(10)
    assert.equal(child.selections.length, 0, 'managed child never calls model.select')
    const value = (await host.call('get', {})).value
    assert.deepEqual(value.agentTeamsContract, CONTRACT)
    assert.equal(value.managedChildren[child.agent.id].teamId, 'team-1')
    assert.equal(value.sessionDetails[child.agent.id].routingEnabled, false)

    await host.cleanup({ removeHome: false })

    host = bootHost({ home })
    await wait()
    const resumed = makeAgent('session-child-1', SOL)
    host.emit('agent/status', { agent: resumed.agent, status: 'idle' })
    const after = message('after restart')
    resumed.agent.inbox.nextTurn.push(after)
    host.emit('agent/inbox/inserted', { agent: resumed.agent, message: after })
    resumed.startTurn(2)
    host.emit('agent/turn-stopping', { agent: resumed.agent, turn: 2 })
    await wait(10)
    assert.equal(resumed.selections.length, 0, 'ownership survives process restart')
  } finally {
    await host.cleanup()
  }
})
