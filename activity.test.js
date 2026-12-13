import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'

// Exercise the same ESM file that Desktop loads, with just its two host imports replaced.
const modules = {
  '@hermes/plugin-sdk': `export const host = {}, icons = {}, PALETTE_AREA = 'palette', useValue = null, useQuery = null, usePortalShell = null
    export const atom = value => ({ get: () => value, set: next => { value = next } })`,
  react: 'export const createElement = null, useState = null, useEffect = null, useRef = null'
}
registerHooks({ resolve(name, context, next) {
  if (!Object.hasOwn(modules, name)) return next(name, context)
  return { url: 'data:text/javascript,' + encodeURIComponent(modules[name]), shortCircuit: true }
} })
const { host, atom } = await import('@hermes/plugin-sdk')
const { default: plugin, createTracker, forest } = await import('./plugin.js')
globalThis.document = { hasFocus: () => true }

function setup(storage = new Map()) {
  const events = {}, notes = [], calls = [], panes = [], cleanup = [], contributions = []
  const ctx = {
    onEvent: (name, cb) => { events[name] = cb }, onDispose: cb => cleanup.push(cb), register: c => contributions.push(c),
    storage: { get: (k, fallback) => storage.get(k) ?? fallback, set: (k, v) => storage.set(k, structuredClone(v)) }
  }
  const owner = { connectionId: 'local', profile: 'default' }
  const answers = { 'session.active_list': { sessions: [{ id: 'r', session_key: 's', title: 'Build', status: 'idle' }] },
    'subagent.roster': { sessions: [] }, 'process.list': { processes: [] }, 'subagent.list': { subagents: [] } }
  Object.assign(host, {
    state: { gatewayProfile: atom('default'), connectionId: atom('local'), focusedSessionOwner: atom(owner), focusedSessionId: atom('r'), focusedStoredSessionId: atom('s') },
    notify: note => notes.push(note), revealPane: pane => panes.push(pane), profileRoutes: async () => [],
    request: async (method, params) => { calls.push([method, params]); return answers[method] }
  })
  const tracker = createTracker(ctx)
  const emit = (type, payload, extra) => events[type]({ session_id: 'r', type, payload, ...extra })
  return { tracker, emit, notes, calls, panes, answers, storage, ctx, contributions, close: () => cleanup.forEach(fn => fn()), rows: () => tracker.data.get() }
}

test('both palette commands reveal the contributed pane', () => {
  const f = setup()
  plugin.register(f.ctx)
  for (const c of f.contributions.filter(c => c.area === 'palette')) c.data.run()
  assert.deepEqual(f.panes, Array(2).fill(`${plugin.id}:${f.contributions.find(c => c.area === 'panes').id}`))
})

test('builds nested trees even out of order; no cycles or inferred process parents', () => {
  const a = { kind: 'agent', id: 'a', time: 10, state: 'done' }
  const b = { ...a, id: 'b', parent: 'a', time: 15, unread: true }
  const c = { ...b, id: 'c', parent: 'b', state: 'running' }
  const roots = forest([c, b, { kind: 'process', id: 'p', time: 21 }, a])
  assert.equal(roots.length, 2)
  assert.equal(roots[0].children[0].children[0].row.id, 'c')
  assert.ok(roots[0].running && roots[0].unread)
  assert.equal(forest([b, { ...a, parent: 'b' }]).length, 1)
})

test('background completion stays in the owning chat, opens exact row and survives reload', async () => {
  const f = setup(), other = { session_id: 'other' }
  f.emit('session.info', { stored_session_id: 'durable', title: 'Deploy' }, other)
  f.emit('background.complete', { task_id: 'bg', text: 'private output' }, other)
  f.emit('background.complete', { task_id: 'bg', text: 'retry' }, other)
  f.emit('message.complete', { status: 'complete', text: 'reply body' })
  await settle()
  assert.equal(f.notes.length, 1)
  assert.equal(f.notes[0].title, 'Deploy')
  f.notes[0].action.onClick()
  assert.ok(f.tracker.view.get().all)
  assert.match(f.tracker.view.get().selected, /durable/)
  const copy = setup(f.storage)
  assert.ok(copy.rows().find(r => r.sid === 'durable').unread)
  assert.doesNotMatch(JSON.stringify(copy.rows()), /private output|reply body/)
  copy.tracker.mark(r => r.sid === 'durable')
  await settle()
  assert.ok(setup(f.storage).rows().every(r => !r.unread))
})

test('joining mid-turn produces one reply, including after a duplicate delivery', async () => {
  const f = setup()
  f.answers['session.active_list'].sessions[0].status = 'working'
  await f.tracker.refresh()
  assert.equal(f.rows()[0].state, 'running')
  const done = { persisted_turn: { submission_id: 'submission' }, text: 'Check succeeded' }
  f.emit('message.complete', done)
  f.emit('message.complete', done)
  await settle()
  assert.deepEqual(f.rows().map(r => [r.name, r.state]), [['Check succeeded', 'done']])
  assert.doesNotMatch(JSON.stringify([...f.storage]), /Check succeeded/)
})

test('early notifications follow a draft to its durable chat even before the UI catches up', async () => {
  const f = setup()
  host.state.focusedStoredSessionId.set(null)
  f.emit('background.complete', { task_id: 'early' })
  f.emit('session.info', { stored_session_id: 'durable', title: 'Deployment' })
  f.emit('background.complete', { task_id: 'early' })
  await settle()
  f.notes[0].action.onClick()
  assert.match(f.tracker.view.get().selected, /durable/)
  assert.equal(f.notes.length, 1)
  assert.deepEqual(f.rows().map(r => r.title), ['Deployment'])
})

test('ignores replay and late progress, preserves parent and child transcript refs', async () => {
  const f = setup(), p = { subagent_id: 'x' }
  f.emit('subagent.start', { ...p, parent_id: 'z', goal: 'Test', child_session_id: 'child' })
  f.emit('subagent.complete', { ...p, status: 'error' })
  f.emit('subagent.tool', { ...p, tool_name: 'search' })
  f.emit('message.complete', {}, { replayed: true })
  await settle()
  assert.deepEqual(f.rows().map(r => [r.state, r.parent, r.child]), [['failed', 'z', 'child']])
  assert.equal(f.notes.length, 1)
})

test('reconciles process exit once without saving command or output; skips old exits', async () => {
  const f = setup(), proc = { session_id: 'p', command: 'test arguments', status: 'running' }
  f.answers['process.list'].processes = [proc, { session_id: 'old', status: 'exited', exited_at: 1 }]
  await f.tracker.refresh()
  assert.deepEqual(f.rows().map(r => r.state), ['running'])
  Object.assign(proc, { status: 'exited', exit_code: 1, output_tail: 'private log' })
  await f.tracker.refresh(); await f.tracker.refresh()
  assert.equal(f.notes.length, 1)
  assert.equal(f.rows()[0].state, 'failed')
  assert.doesNotMatch(JSON.stringify([...f.storage]), /test arguments|private log/)
})

test('roster shows unattached work and never counts an attached process twice', async () => {
  const f = setup()
  f.answers['subagent.roster'].sessions = [{ session_id: 's', background: 1 }, { session_id: 'other', background: 2, tasks: [{ subagent_id: 'a', goal: 'Review' }] }]
  f.answers['process.list'].processes = [{ session_id: 'proc', command: 'build' }]
  await f.tracker.refresh()
  assert.equal(f.rows().length, 3)
  assert.equal(f.rows().find(r => r.kind === 'count').weight, 2)
  f.answers['subagent.roster'].sessions = []
  await f.tracker.refresh()
  assert.equal(f.rows().find(r => r.kind === 'agent').state, 'unknown')
  assert.equal(f.notes.length, 0)
})

test('a process completion between roster polls does not leave a phantom running job', async () => {
  const f = setup()
  const proc = { session_id: 'proc', status: 'running', started_epoch: Date.now() / 1000 - 5 }
  f.answers['subagent.roster'].sessions = [{ session_id: 's', background: 1 }]
  f.answers['process.list'].processes = [proc]
  await f.tracker.refresh()
  Object.assign(proc, { status: 'exited', exit_code: 0, exited_at: Date.now() / 1000 })
  f.emit('tool.complete', { name: 'terminal' })
  await settle()
  assert.deepEqual(f.rows().map(r => [r.kind, r.state]), [['process', 'done']])
})

test('actions address a single live child; stale chat bindings cannot control another task', async () => {
  const f = setup()
  f.emit('subagent.start', { subagent_id: 'child' })
  await settle()
  const row = f.rows()[0]
  f.answers['subagent.steer'] = { status: 'queued' }
  assert.equal(await f.tracker.control(row, 'steer', 'Check CI'), 'Guidance queued')
  assert.deepEqual(f.calls[0], ['subagent.steer', { session_id: 'r', subagent_id: 'child', text: 'Check CI' }])
  f.emit('session.info', { stored_session_id: 'different' })
  await assert.rejects(f.tracker.control(row, 'interrupt'), /no longer attached/)
  assert.equal(f.calls.filter(([name]) => name === 'subagent.interrupt').length, 0)
})

test('same IDs on two machines stay separate; missing route never falls back to local', async () => {
  const f = setup()
  for (const connectionId of ['local', 'away']) {
    f.emit('session.info', { stored_session_id: 's' }, { connectionId })
    f.emit('subagent.start', { subagent_id: 'child' }, { connectionId })
  }
  await settle()
  assert.equal(f.rows().length, 2)
  await assert.rejects(f.tracker.control(f.rows()[1], 'interrupt'), /unavailable/)
  assert.deepEqual(f.calls, [])
})

test('a late poll cannot revive a finished child or write after unload', async () => {
  const f = setup(), { promise, resolve } = Promise.withResolvers()
  f.answers['subagent.list'] = promise
  f.emit('subagent.start', { subagent_id: 'child' })
  const poll = f.tracker.refresh()
  await settle()
  f.emit('subagent.complete', { subagent_id: 'child', status: 'completed' })
  await settle()
  f.close()
  resolve({ subagents: [{ subagent_id: 'child', status: 'running' }] })
  await poll
  assert.equal(f.rows()[0].state, 'done')
  assert.equal(f.notes.length, 1)
})
