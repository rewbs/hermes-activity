// Standalone Hermes Desktop plugin. No build step or private app imports.
import { atom, host, icons, PALETTE_AREA, usePortalShell, useQuery, useValue } from '@hermes/plugin-sdk'
import { createElement as h, useEffect, useRef, useState } from 'react'

const ID = 'hermes-activity'
const PANE = `${ID}:panel`
const LIMIT = 200
const ARCHIVE_WINDOW = 60 * 60 * 1000
const idleOptions = [1, 2, 3, 4, 5, 10, 20, LIMIT]
const key = (...parts) => JSON.stringify(parts)
const live = row => row.state === 'running' || row.state === 'queued'
const text = value => typeof value === 'string' ? value.trim() : ''
const label = value => text(value).replace(/\s+/g, ' ').slice(0, 140)
function replyLabel(body) {
  return label(body.slice(0, 800).replace(/^\s*(?:#{1,6}|[-*>])\s+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, ''))
}
function replySummary(r) {
  const what = { failed: 'Reply failed', stopped: 'Reply stopped', unknown: 'Lost track of reply' }[r.state] || 'Replied'
  const duration = r.time - r.start
  return [r.tool?.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase()), `${what} at ${new Date(r.time).toLocaleTimeString()}`,
    duration >= 1000 && age(duration)].filter(Boolean).join(' · ')
}
const status = value => ({ completed: 'done', complete: 'done', interrupted: 'stopped', cancelled: 'stopped', error: 'failed', timeout: 'failed' }[value] || value || 'running')
// Split units of one delegate_task call are "<call>-<n>"; task_index counts across the whole call.
const taskKey = (delegation, index) => delegation && index != null ? key(String(delegation).replace(/-\d+$/, ''), index) : ''
const kindName = { turn: 'Reply', agent: 'Subagent', process: 'Terminal', bg: 'Background prompt', count: 'Terminal' }
const newest = (a, b) => b.time - a.time
const ownerKey = o => key(o.connectionId, o.profile)
const chatKey = o => key(o.connectionId, o.profile, o.sid)
const rowKey = r => key(chatKey(r), r.kind, r.id)
const fallback = sid => `Chat · ${sid.slice(-8)}`
const scope = () => ({ connectionId: host.state.connectionId.get() || '', profile: host.state.gatewayProfile.get() || 'default' })
function focused() {
  const owner = host.state.focusedSessionOwner.get() || { ...scope(), profile: host.state.focusedSessionProfile.get() || scope().profile }
  const rt = host.state.focusedSessionId.get()
  return { ...owner, rt, sid: host.state.focusedStoredSessionId.get() || rt }
}

// Only use an explicit Desktop route when the target isn't the current socket.
async function routeFor(owner) {
  if (ownerKey(owner) === ownerKey(scope())) return null
  const routes = await host.profileRoutes(owner.connectionId)
  const route = routes.find(r => r.connectionId === owner.connectionId && r.profile === owner.profile)
  if (!route) throw new Error('Chat connection unavailable')
  return route
}
async function request(owner, method, params = {}) {
  const route = await routeFor(owner)
  if (route) return host.requestProfile(route, method, params, 8000)
  if (ownerKey(owner) !== ownerKey(scope())) throw new Error('Connection changed')
  return host.request(method, params, 8000)
}

// Keep a completed parent beside its children. Never join IDs across chats,
// and don't infer a terminal's parent from timing or a similarly named tool.
export function forest(rows) {
  const nodes = rows.map(row => ({ row, children: [], time: row.time, running: live(row), unread: !!row.unread }))
  const agents = new Map(nodes.filter(n => n.row.kind === 'agent').map(n => [n.row.id, n]))
  const roots = []
  for (const node of nodes) {
    let parent = agents.get(node.row.parent)
    for (let p = parent; p; p = p.up) if (p === node) { parent = null; break }
    if (parent) {
      node.up = parent
      parent.children.push(node)
    } else roots.push(node)
  }
  function order(list) {
    for (const node of list) {
      delete node.up
      order(node.children)
      for (const child of node.children) {
        node.running ||= child.running
        node.unread ||= child.unread
        node.time = Math.max(node.time, child.time)
      }
    }
    list.sort((a, b) => Number(b.running) - Number(a.running) || newest(a, b))
  }
  order(roots)
  return roots
}

function history(rows, archives) {
  return rows.filter(r => !live(r) && r.kind !== 'count').sort(newest).slice(0, LIMIT).map(r => {
    const { connectionId, profile, sid, title, kind, id, parent, child, state, time, start, unread, exit } = r
    // Never save shell arguments, output, response bodies or live transcripts.
    return { connectionId, profile, sid, title, kind, id, parent, child, state, time, start, unread, exit,
      name: kind === 'process' ? `Terminal · ${id.slice(-8)}` : kind === 'turn' ? undefined : r.name,
      assistantRow: r.assistantRow, tool: kind === 'turn' ? r.tool : undefined, archivedAt: archives.get(chatKey(r)) }
  })
}

export function createTracker(ctx) {
  const saved = ctx.storage.get('recent-v1', [])
  const rows = new Map()
  const archives = new Map(), archiveReads = new Map(), restore = new Set()
  for (const item of Array.isArray(saved) ? saved : []) {
    if (!item?.sid || !item.id || !kindName[item.kind]) continue
    const { archivedAt, ...r } = item
    if (Number.isFinite(archivedAt)) archives.set(chatKey(r), archivedAt)
    if (r.kind === 'turn') {
      r.name = replySummary(r)
      if (r.assistantRow) restore.add(chatKey(r))
    }
    rows.set(rowKey(r), r)
  }
  const bindings = new Map(), titles = new Map(), turns = new Map(), counts = new Map()
  const pending = new Map(), dirty = new Set(), lastRead = new Map()
  const data = atom([]), view = atom({ all: false, selected: null })
  const alerts = atom(ctx.storage.get('alerts', true))
  const savedLimit = ctx.storage.get('idleLimit', 3)
  const idleLimit = atom(idleOptions.includes(savedLimit) ? savedLimit : 3)
  const banner = atom('')
  let disposed = false, serial = 0, scheduled = false, save = false
  const bindingKey = (o, rt) => key(ownerKey(o), rt)
  const list = () => [...rows.values()]
  const titleOf = o => titles.get(chatKey(o)) || o.title || fallback(o.sid)
  const allFor = o => list().filter(r => chatKey(r) === chatKey(o))
  const expiresAt = o => (archives.get(chatKey(o)) ?? Infinity) + ARCHIVE_WINDOW
  let expiry
  function setArchived(o, archived, at = Date.now()) {
    if (disposed || typeof archived !== 'boolean') return
    const k = chatKey(o)
    archiveReads.delete(k)
    if (archives.has(k) === archived) return
    if (archived) archives.set(k, at)
    else archives.delete(k)
    publish(true)
  }
  async function checkArchive(o, at) {
    const k = chatKey(o), token = {}
    archiveReads.set(k, token)
    const info = await request(o, 'session.info', { session_id: o.sid }).catch(() => null)
    if (disposed || archiveReads.get(k) !== token) return
    archiveReads.delete(k)
    setArchived(o, info?.archived, at)
  }
  // Only the mutation carries a live transition. A cold snapshot has no archive
  // date: don't grant old archives a new hour just because Desktop restarted.
  const cold = new Map(list().map(r => [ownerKey(r), r]))
  async function reconcileArchives(owner, at = 0) {
    const chats = new Map(list().filter(r => ownerKey(r) === ownerKey(owner)).map(r => [chatKey(r), r]))
    if (!chats.size) return
    const token = {}
    for (const k of chats.keys()) archiveReads.set(k, token)
    try {
      const route = await routeFor(owner)
      if (disposed || (!route && ownerKey(owner) !== ownerKey(scope()))) return
      const page = await host.listPersistedSessions(route, { profile: owner.profile, limit: 500 })
      const active = new Set(page.sessions.filter(s => !s.archived).flatMap(s => [s.id, s._lineage_root_id, ...(s._lineage_ids || [])]))
      for (const [k, r] of chats) {
        if (disposed || archiveReads.get(k) !== token) continue
        if (active.has(r.sid)) setArchived(r, false)
        else if (!archives.has(k)) await checkArchive(r, at)
      }
    } catch {
      // A failed list isn't an archive. Retry when this owner is next polled.
      if (!disposed) cold.set(ownerKey(owner), owner)
    } finally {
      for (const k of chats.keys()) if (archiveReads.get(k) === token) archiveReads.delete(k)
    }
  }
  // One bounded read per visible chat after reload. Never guess by timestamp or position.
  async function restoreReplies(o) {
    if (disposed || !restore.delete(chatKey(o))) return
    const page = await request(o, 'session.transcript', { session_id: o.sid, order: 'latest', limit: 40 }).catch(() => null)
    if (disposed || page?.session_id !== o.sid || !Array.isArray(page.rows)) return
    const replies = new Map(page.rows.filter(m => m.role === 'assistant').map(m => [m.row_id, text(m.text)]))
    for (const r of allFor(o)) {
      if (r.kind !== 'turn' || !r.assistantRow || r.detail) continue
      const body = replies.get(r.assistantRow)
      if (!body) continue
      rows.set(rowKey(r), { ...r, name: replyLabel(body) || r.name, detail: body.slice(0, 2400) })
      publish()
    }
  }
  function flush() {
    scheduled = false
    const items = list()
    if (save) {
      const completed = history(items, archives)
      ctx.storage.set('recent-v1', completed)
      const keep = new Set(completed.map(rowKey))
      for (const r of items) if (!live(r) && !keep.has(rowKey(r))) rows.delete(rowKey(r))
      save = false
    }
    const extra = []
    for (const [k, count] of counts) {
      // A completion event can trigger process.list before the next roster poll.
      // A process that exited after this count was sampled already accounts for one slot.
      const missing = count.total - items.filter(r => chatKey(r) === k && r.kind === 'process' &&
        (live(r) || (r.exited && r.time >= count.time && r.start <= count.time))).length
      if (missing > 0) extra.push({ ...count, title: titleOf(count), kind: 'count', id: 'other', state: 'running',
        weight: missing, name: `${missing} background process${missing === 1 ? '' : 'es'}`, detail: 'Open this chat to load process details.' })
    }
    // Keep history intact for Unarchive. Filter once for both the panel and its chip.
    const now = Date.now(), visible = []
    let next = Infinity
    for (const r of [...list(), ...extra]) {
      const until = expiresAt(r)
      if (until <= now) continue
      next = Math.min(next, until)
      visible.push(until === Infinity ? r : { ...r, archivedAt: until - ARCHIVE_WINDOW })
    }
    clearTimeout(expiry)
    if (!disposed && Number.isFinite(next)) expiry = setTimeout(() => publish(), next - now)
    data.set(visible)
  }
  function publish(persist = false) {
    save ||= persist
    if (!scheduled) {
      scheduled = true
      queueMicrotask(() => { if (!disposed) flush() })
    }
  }
  function bind(owner, rt, stored, title) {
    const k = bindingKey(owner, rt)
    const sid = (stored !== rt && stored) || bindings.get(k) || rt
    const o = { connectionId: owner.connectionId, profile: owner.profile, sid, rt }
    if (!sid) return o
    if (rt && stored && rt !== stored && bindings.get(k) !== stored) {
      // A draft can receive events before Desktop tells us its durable id.
      const draft = chatKey({ ...o, sid: rt })
      if (archives.has(draft)) {
        setArchived(o, true, archives.get(draft))
        archives.delete(draft)
      }
      for (const [id, r] of rows) {
        if (r.sid !== rt || ownerKey(r) !== ownerKey(o)) continue
        rows.delete(id)
        const next = { ...r, sid, title: titles.get(chatKey(o)) || r.title }
        if (view.get().selected === id) view.set({ ...view.get(), selected: rowKey(next) })
        rows.set(rowKey(next), next)
        publish(true)
      }
    }
    if (rt) bindings.set(k, sid)
    const name = label(title)
    if (name && name !== titles.get(chatKey(o))) {
      titles.set(chatKey(o), name)
      for (const r of allFor(o)) rows.set(rowKey(r), { ...r, title: name })
      publish(true)
    }
    return o
  }
  function reveal(all, selected = null) {
    if (disposed) return
    view.set({ all, selected })
    host.undismissPane?.(PANE)
    host.revealPane(PANE)
  }
  function mark(match, remove = false) {
    for (const [k, r] of rows) {
      if (!live(r) && expiresAt(r) > Date.now() && match(r)) {
        if (remove) rows.delete(k)
        else if (r.unread) rows.set(k, { ...r, unread: false })
      }
    }
    publish(true)
  }
  async function open(row, sid = row.sid) {
    try {
      const route = await routeFor(row)
      if (disposed || (!route && ownerKey(row) !== ownerKey(scope()))) return
      await host.openSession(sid, route ? { route } : { profile: row.profile })
      if (!disposed) mark(r => rowKey(r) === rowKey(row))
    } catch { host.notify({ kind: 'warning', message: 'Could not open this chat. Check its connection.' }) }
  }
  function upsert(o, kind, id, fields, silent = false) {
    if (!id || disposed) return
    const k = rowKey({ ...o, kind, id }), old = rows.get(k)
    if (old && !live(old) && old.state !== 'unknown') return
    const now = Date.now()
    const row = { ...old, ...o, id, kind, title: titleOf(o), time: now, start: old?.start || now }
    for (const [field, value] of Object.entries(fields)) if (value != null && value !== '') row[field] = value
    if (!live(row)) {
      const summary = kind === 'turn' ? replySummary(row) : kind === 'process' ? 'Terminal command' : row.name
      if (kind === 'turn') row.name = replyLabel(row.detail || '') || summary
      const visibleReply = kind === 'turn' && chatKey(focused()) === chatKey(o) && document.hasFocus()
      row.unread = !silent && !visibleReply && row.state !== 'stopped' && row.state !== 'unknown'
      if (row.unread && alerts.get() && expiresAt(row) > now) {
        host.notify({ id: `${ID}:${k}`, kind: row.state === 'failed' ? 'warning' : 'info',
          title: row.title, message: `${row.state === 'failed' ? 'Failed' : 'Finished'}: ${summary}`,
          durationMs: 6500, action: { label: 'View activity', onClick: () => {
            const sid = row.sid === row.rt ? bindings.get(bindingKey(row, row.rt)) || row.sid : row.sid
            reveal(true, rowKey({ ...row, sid }))
          } } })
      }
    }
    rows.set(k, row)
    publish(!live(row))
  }
  function agent(o, p, state, source) {
    if (!p.subagent_id) return
    const id = p.subagent_id, prev = rows.get(rowKey({ ...o, kind: 'agent', id }))
    if (source === 'roster' && prev?.rt) return
    upsert(o, 'agent', id, {
      name: label(p.goal) || prev?.name || 'Delegated work', state: status(state), parent: p.parent_id, child: p.child_session_id,
      model: p.model, tools: p.tool_count, tool: p.tool_name || p.last_tool, detail: text(p.summary).slice(0, 4000),
      start: p.started_at ? p.started_at * 1000 : undefined, origin: source, steer: p.accepting_steer,
      task: taskKey(p.delegation_id, p.task_index)
    }, source !== 'event')
  }
  function processSnapshot(o, processes, since) {
    const seen = new Set()
    for (const p of processes) {
      const id = p.session_id
      if (!id) continue
      seen.add(id)
      const done = p.status === 'exited', exit = p.exit_code
      const old = rows.get(rowKey({ ...o, kind: 'process', id }))
      const ended = p.exited_at * 1000
      if (done && !old && (!ended || ended < since)) continue
      upsert(o, 'process', id, { name: label(p.command) || 'Terminal command', exit, exited: done,
        state: done ? (exit ? 'failed' : 'done') : 'running', detail: text(p.output_tail || p.output_preview).slice(-4000),
        start: p.started_epoch ? p.started_epoch * 1000 : undefined, time: done && ended ? ended : undefined })
    }
    for (const r of allFor(o)) if (r.kind === 'process' && r.rt === o.rt && live(r) && !seen.has(r.id)) lost(r)
  }
  // Disappearance alone isn't evidence of success. No completion alert on a missing record.
  function lost(r) {
    const row = { ...r, state: 'unknown', time: Date.now(), unread: false }
    if (r.kind === 'turn') row.name = replySummary(row)
    rows.set(rowKey(r), row)
    publish(true)
  }
  const boot = Date.now()
  async function inspect(o) {
    if (!o.rt || disposed) return
    const k = bindingKey(o, o.rt)
    if (pending.has(k)) { dirty.add(k); return pending.get(k) }
    const since = lastRead.get(k) || boot
    const started = Date.now()
    const job = Promise.allSettled(['process.list', 'subagent.list'].map(method => request(o, method, { session_id: o.rt })))
      .then(([procs, children]) => {
        if (disposed || bindings.get(k) !== o.sid) return
        if (Array.isArray(procs.value?.processes)) {
          lastRead.set(k, started)
          processSnapshot(o, procs.value.processes, since)
        }
        const agents = children.value?.subagents
        if (Array.isArray(agents)) {
          for (const p of agents) agent(o, p, p.status, 'snapshot')
          // Newer gateways also list how finished children ended. A batch is recorded only once all of it
          // finishes, so a child already marked lost can still settle here.
          const outcomes = new Map((children.value.outcomes || []).map(x => [taskKey(x.delegation_id, x.task_index), status(x.status)]))
          for (const r of allFor(o)) {
            if (r.kind !== 'agent' || r.rt !== o.rt || agents.some(a => a.subagent_id === r.id)) continue
            if (r.state !== 'unknown' && !(live(r) && r.time < started - 6000)) continue
            const state = r.task && outcomes.get(r.task)
            if (state && state !== 'unknown') upsert(o, 'agent', r.id, { state: state === 'done' || state === 'stopped' ? state : 'failed' }, true)
            else if (live(r)) lost(r)
          }
        }
        if (chatKey(o) === chatKey(focused())) banner.set(procs.status === 'rejected' || children.status === 'rejected' ? 'Some live details unavailable. Retrying…' : '')
      }).finally(() => {
        pending.delete(k)
        if (dirty.delete(k)) {
          const sid = bindings.get(k)
          if (sid) void inspect({ ...o, sid })
        }
      })
    pending.set(k, job)
    return job
  }
  function event(e) {
    if (disposed || e.replayed) return
    const { type, session_id: rt } = e, p = e.payload || {}, focus = focused()
    const owner = { connectionId: e.connectionId || (rt && rt === focus.rt ? focus.connectionId : scope().connectionId),
      profile: e.profile || p.profile_name || (rt && rt === focus.rt ? focus.profile : scope().profile) }
    if (!owner.connectionId) return
    if (type === 'sessions.changed') {
      // The sidebar can archive a detached chat without a session.updated frame.
      for (const change of p.changes || [{ full_refresh: true }]) {
        const target = { ...owner, profile: change.profile || owner.profile }
        if (change.full_refresh) { void reconcileArchives(target, Date.now()); continue }
        if (change.tree_changed === false) continue
        for (const sid of change.session_ids || []) {
          const o = { ...target, sid }
          if (allFor(o).length || counts.has(chatKey(o))) void checkArchive(o, Date.now())
        }
      }
      return
    }
    if (type === 'session.updated') {
      const sid = bindings.get(bindingKey(owner, rt)) || p.session_id || rt
      if (sid) setArchived({ ...owner, sid }, p.archived)
      return
    }
    if (type === 'session.title' && p.session_id) { bind(owner, null, p.session_id, p.title); return }
    if (!rt) return
    const k = bindingKey(owner, rt)
    const stored = type === 'session.info' ? p.stored_session_id : null
    const o = bind(owner, rt, stored || (rt === focus.rt && ownerKey(owner) === ownerKey(focus) ? focus.sid : null), type === 'session.info' ? p.title : null)
    if (type === 'session.info') setArchived(o, p.archived)
    else if (type === 'message.start' || type === 'message.complete') {
      const done = type === 'message.complete'
      const prior = turns.get(k)
      const receipt = p.persisted_turn?.submission_id || p.persisted_turn?.final_assistant_row_id
      if (done && receipt && allFor(o).some(r => r.kind === 'turn' && r.receipt === receipt)) return
      const id = prior?.id || p.turn_id || receipt || `${Date.now()}:${++serial}`
      if (!done) turns.set(k, prior || { id, start: Date.now() })
      else turns.delete(k)
      const body = text(p.error) || text(p.text) || text(p.rendered) || text(p.failure_reason) || prior?.interim || ''
      upsert(o, 'turn', id, { name: 'Writing reply', start: prior?.start, receipt, tool: prior?.tool,
        assistantRow: p.persisted_turn?.final_assistant_row_id,
        state: done ? status(p.status || (p.error ? 'failed' : 'done')) : 'running',
        detail: done ? body.slice(0, 2400) : '' })
      if (done) void inspect(o)
    } else if (type === 'message.interim') {
      const turn = turns.get(k)
      if (turn && text(p.text)) turn.interim = text(p.text).slice(0, 2400)
    } else if (type === 'background.complete') {
      upsert(o, 'bg', p.task_id || `bg:${Date.now()}`, { name: `Background prompt ${p.task_id || ''}`, state: 'done', detail: text(p.text).slice(0, 4000) })
    } else if (type.startsWith('subagent.')) {
      const done = type === 'subagent.complete'
      agent(o, p, p.status || (done ? 'done' : type === 'subagent.spawn_requested' ? 'queued' : 'running'), 'event')
      if (done) void inspect(o)
    } else if (type === 'tool.complete') {
      const turn = turns.get(k)
      if (turn) turn.tool = label(p.name)
      if (['terminal', 'process_manage', 'tool_call', 'delegate_task'].includes(p.name)) void inspect(o)
    }
  }
  for (const type of ['session.info', 'session.title', 'session.updated', 'sessions.changed', 'message.start', 'message.interim', 'message.complete', 'background.complete', 'tool.complete',
    'subagent.spawn_requested', 'subagent.start', 'subagent.progress', 'subagent.tool', 'subagent.complete']) ctx.onEvent(type, event)
  flush()
  ctx.onDispose(() => { disposed = true; clearTimeout(expiry); if (save) flush() })

  async function refresh() {
    const here = focused()
    if (disposed || !here.connectionId) return false
    for (const [k, owner] of cold) {
      if (owner.connectionId !== here.connectionId) continue
      cold.delete(k)
      void reconcileArchives(owner)
    }
    const started = Date.now(), targets = new Map()
    function watch(o) { if (o.rt) targets.set(bindingKey(o, o.rt), o) }
    if (here.rt) watch(bind(here, here.rt, here.sid))
    for (const r of list()) if (live(r) && r.rt) watch(bind(r, r.rt))
    const [active, roster] = await Promise.allSettled(['session.active_list', 'subagent.roster'].map(m => request(here, m, { profile: here.profile })))
    if (disposed) return false
    const sessions = active.value?.sessions
    const liveById = new Map()
    for (const s of sessions || []) {
      if (!s.id || !s.session_key) continue
      const o = bind(here, s.id, s.session_key, s.title)
      liveById.set(o.sid, o)
      if (['working', 'streaming', 'waiting'].includes(s.status)) {
        watch(o)
        // A reload may join a turn mid-stream. Don't reopen one settled while the poll was in flight.
        const k = bindingKey(o, o.rt)
        if (!turns.has(k) && !allFor(o).some(r => r.kind === 'turn' && r.time >= started)) {
          const id = `joined:${started}:${++serial}`
          turns.set(k, { id, start: started })
          upsert(o, 'turn', id, { name: s.status === 'waiting' ? 'Waiting for input' : 'Writing reply', state: 'running' })
        }
      }
    }
    const rosterRows = roster.value?.sessions
    if (Array.isArray(rosterRows)) {
      const agents = new Set()
      for (const [k, r] of counts) if (ownerKey(r) === ownerKey(here)) counts.delete(k)
      for (const s of rosterRows) {
        const o = liveById.get(s.session_id) || { connectionId: here.connectionId, profile: here.profile, sid: s.session_id }
        watch(o)
        if (s.background) counts.set(chatKey(o), { ...o, time: started, total: s.background })
        for (const p of s.tasks || []) {
          agents.add(rowKey({ ...o, kind: 'agent', id: p.subagent_id }))
          agent(o, p, p.status, 'roster')
        }
      }
      for (const r of list()) if (ownerKey(r) === ownerKey(here) && r.origin === 'roster' && live(r) && !agents.has(rowKey(r))) lost(r)
      publish()
    }
    for (const r of list()) {
      if (!live(r) || !r.rt || ownerKey(r) !== ownerKey(here) || r.time > started - 10000 || !Array.isArray(sessions)) continue
      const s = sessions.find(x => x.id === r.rt)
      if (!s || (r.kind === 'turn' && s.status === 'idle')) {
        lost(r)
        if (r.kind === 'turn') turns.delete(bindingKey(r, r.rt))
      }
    }
    await Promise.all([...targets.values()].map(inspect))
    if (!here.rt) banner.set(!sessions && !rosterRows ? 'Waiting for live activity data…' : '')
    return true
  }
  async function control(row, action, note) {
    const current = rows.get(rowKey(row))
    if (disposed || !current || !live(current) || current.rt !== row.rt || !row.rt || bindings.get(bindingKey(row, row.rt)) !== row.sid) throw new Error('Task is no longer attached')
    const params = { session_id: row.rt }
    if (row.kind === 'process') {
      const result = await request(row, 'process.kill', { ...params, process_id: row.id })
      if (!['killed', 'already_exited'].includes(result.status)) throw new Error('Process did not stop')
    } else {
      const result = await request(row, `subagent.${action}`, { ...params, subagent_id: row.id, ...(note ? { text: note } : {}) })
      if (action === 'tail') return result.text || 'No live transcript yet.'
      if (action === 'steer' ? result.status !== 'queued' : !result.found) throw new Error('Request not accepted')
    }
    void inspect(row)
    return action === 'steer' ? 'Guidance queued' : 'Stop requested'
  }
  return { data, view, alerts, banner, refresh, reveal, open, mark, control, restoreReplies, idleLimit,
    setIdleLimit(value) { idleLimit.set(value); ctx.storage.set('idleLimit', value) },
    toggleAlerts() { alerts.set(!alerts.get()); ctx.storage.set('alerts', alerts.get()) } }
}

const css = `
.ha { --line:var(--ui-stroke-secondary); --dim:var(--ui-text-tertiary); --tint:color-mix(in srgb,currentColor 6%,transparent); --hot:var(--ui-accent); display:flex; flex-direction:column; height:100%; min-width:0; font-size:12px; line-height:1.45; color:var(--ui-text-primary) }
.ha button,.ha-chip { font:inherit; color:inherit; cursor:pointer; background:transparent; border:0; display:inline-flex; align-items:center; gap:5px; border-radius:6px; padding:5px 7px; min-width:0 }
.ha button:hover,.ha-chip:hover,.ha button[aria-pressed=true] { background:var(--tint, var(--chrome-action-hover)); color:var(--ui-text-primary) }
.ha button:focus-visible,.ha textarea:focus-visible,.ha-chip:focus-visible { outline:2px solid var(--ui-accent); outline-offset:-2px }
.ha button:disabled { opacity:.45; cursor:default }
.ha .bar,.ha .actions,.ha .group { display:flex; align-items:center; gap:4px; flex-wrap:wrap }
.ha .bar { padding:10px 10px 7px; color:var(--dim); justify-content:space-between; border-bottom:1px solid var(--line) }
.ha .tabs { border:1px solid var(--line); padding:2px; border-radius:8px; display:flex; gap:2px }
.ha .tabs button { padding:4px 9px; font-weight:500 }
.ha .scroll { flex:1; min-height:0; overflow:auto; padding:0 9px 18px; overscroll-behavior:contain }
.ha .group { padding:12px 4px 6px; font-weight:600; flex-wrap:nowrap }
.ha .group + div { margin-bottom:6px }
.ha .group button { padding:3px; flex:1; justify-content:flex-start }
.ha .archived { flex:none; font-size:10px; font-weight:500; padding:1px 6px; border-radius:9px; color:var(--ui-text-secondary); background:var(--tint); border:1px solid var(--line) }
.ha .clip { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; min-width:0; text-align:left }
.ha .line { display:flex; align-items:center; gap:2px; border-radius:7px }
.ha .line.open { background:var(--tint) }
.ha .row { flex:1; text-align:left; gap:9px; padding:8px 6px; overflow:hidden }
.ha .row > svg,.ha .group svg { flex:none }
.ha .tree { margin-left:15px; padding-left:6px; border-left:1px solid var(--line) }
.ha .dim,.ha time { color:var(--dim); font-size:11px; font-weight:400 }
.ha time { flex:none; font-variant-numeric:tabular-nums }
.ha .detail { padding:7px 9px 10px; border-left:2px solid var(--hot); margin:3px 0 5px 9px; overflow-wrap:anywhere }
.ha pre,.ha textarea { max-height:180px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; margin:6px 0; background:var(--tint); color:inherit; border:1px solid var(--line); border-radius:6px; padding:7px; font-size:11px; user-select:text; width:100%; box-sizing:border-box }
.ha textarea { font:inherit; resize:vertical }
.ha .actions button { border:1px solid var(--line); font-size:11px }
.ha .foot { border-top:1px solid var(--line); padding:6px 9px; justify-content:space-between; display:flex; flex-wrap:wrap; align-items:center }
.ha .foot select { font:inherit; color:inherit; background:transparent; border:1px solid var(--line); padding:2px; border-radius:5px; cursor:pointer }
.ha button.more { color:var(--hot); font-size:11px; margin-left:22px }
.ha .empty { padding:40px 15px; display:grid; justify-items:center; gap:9px; text-align:center; color:var(--dim) }
.ha .empty strong { color:var(--ui-text-primary); font-size:13px }
.ha .dot { flex:none; background:var(--hot); width:6px; height:6px; border-radius:50% }
.ha-chip { -webkit-app-region:no-drag; font-size:11px; gap:5px; padding:4px 7px; font-variant-numeric:tabular-nums }
.ha-chip b { color:var(--ui-accent) }
`
const icon = (name, size = 14, style) => h(icons[name] || icons.Activity, { size, style, 'aria-hidden': true })
const button = (title, onClick, children, props) => h('button', { type: 'button', title, 'aria-label': title, onClick, ...props }, children || title)
const running = rows => rows.reduce((n, r) => n + (live(r) ? r.weight || 1 : 0), 0)
const unseen = rows => rows.filter(r => r.unread).length

// The redesigned shell keeps title bar slots mounted but hidden. Use that
// single mount for polling, and put the visible button in each composer.
function ActivityHost({ tracker: t }) {
  const count = running(useValue(t.data))
  const online = useValue(host.state.gateway) === 'open'
  const owner = useValue(host.state.focusedSessionOwner)
  const rt = useValue(host.state.focusedSessionId), sid = useValue(host.state.focusedStoredSessionId)
  useQuery({ queryKey: [ID, owner, rt, sid, useValue(host.state.connectionId), useValue(host.state.gatewayProfile)],
    queryFn: t.refresh, enabled: online, refetchInterval: count ? 4000 : 20000,
    refetchIntervalInBackground: true, retry: false, gcTime: 0 })
  return usePortalShell() ? null : h(Indicator, { tracker: t })
}
function ComposerIndicator({ tracker }) {
  return usePortalShell() ? h(Indicator, { tracker }) : null
}
function Indicator({ tracker: t }) {
  const rows = useValue(t.data), count = running(rows), unread = unseen(rows)
  const title = `Activity: ${count} running, ${unread} unread`
  return h('span', { style: { display: 'inline-flex' } }, h('style', null, css),
    button(title, () => t.reveal(true), h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
      icon('Activity', 16), count > 0 ? count : null, unread > 0 ? h('b', null, `● ${unread}`) : null), { className: 'ha-chip' }))
}

function Details({ tracker: t, row: r }) {
  const [mode, setMode] = useState(''), [note, setNote] = useState(''), [feedback, setFeedback] = useState('')
  const canAct = live(r) && r.rt && ['agent', 'process'].includes(r.kind)
  async function run(action) {
    setMode('busy')
    try { setFeedback(await t.control(r, action, note.trim())) }
    catch (err) { setFeedback(err.message) }
    setMode('')
  }
  return h('div', { className: 'detail' },
    !(r.kind === 'turn' && r.detail) && h('div', null, r.name),
    h('div', { className: 'dim' }, [new Date(r.time).toLocaleString(), r.model, r.tools != null && `${r.tools} tools`, r.exit != null && `exit ${r.exit}`].filter(Boolean).join(' · ')),
    r.detail && h('pre', null, r.detail),
    h('div', { className: 'actions', style: { marginTop: 6 } },
      button('Open chat', () => t.open(r)),
      r.child && button('Open subagent', () => t.open(r, r.child)),
      canAct && !mode && r.kind === 'agent' && button('Live tail', () => run('tail')),
      canAct && !mode && r.kind === 'agent' && r.steer !== false && button('Steer', () => setMode('steer')),
      canAct && !mode && button('Stop', () => setMode('stop')),
      canAct && mode === 'stop' && button('Confirm stop', () => run('interrupt')),
      canAct && mode === 'steer' && h('textarea', { 'aria-label': 'Guidance', value: note, placeholder: 'Guide the next step…', onChange: e => setNote(e.target.value) }),
      canAct && mode === 'steer' && button('Send guidance', () => run('steer'), null, { disabled: !note.trim() }),
      canAct && ['steer', 'stop'].includes(mode) && button('Cancel', () => setMode(''))),
    (feedback || mode === 'busy') && h('pre', { role: 'status' }, mode === 'busy' ? 'Requesting…' : feedback))
}

function age(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`
}
const contains = (node, selected) => rowKey(node.row) === selected || node.children.some(n => contains(n, selected))
function Branch({ tracker: t, node, selected, now }) {
  const r = node.row, k = rowKey(r), open = selected === k
  const [fold, setFold] = useState(false), ref = useRef(null)
  const online = useValue(host.state.gateway) === 'open'
  useEffect(() => {
    if (!online || !r.assistantRow || r.detail) return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return
      observer.disconnect()
      void t.restoreReplies(r)
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [online, k, r.assistantRow, r.detail])
  useEffect(() => {
    if (open) {
      if (r.unread) t.mark(item => rowKey(item) === k)
      ref.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, r.unread])
  useEffect(() => {
    if (selected && !open && contains(node, selected)) setFold(false)
  }, [selected])
  const color = live(r) ? 'var(--hot)' : r.state === 'failed' ? 'var(--ui-red)' : r.state === 'done' ? 'var(--ui-green)' : 'var(--dim)'
  const glyph = { process: 'Terminal', agent: 'GitFork', turn: 'MessageSquareText', bg: 'Clock', count: 'Terminal' }[r.kind]
  const toggle = () => t.view.set({ ...t.view.get(), selected: open ? null : k })
  return h('div', { ref, 'data-kind': r.kind, 'data-state': r.state },
    h('div', { className: `line${open ? ' open' : ''}` },
      node.children.length > 0 && button(fold ? 'Expand children' : 'Collapse children', () => setFold(!fold),
        icon('ChevronRight', 12, { transform: fold ? '' : 'rotate(90deg)' }), { 'aria-expanded': !fold }),
      button(`${kindName[r.kind]}: ${r.name}`, toggle, h('span', { style: { display: 'contents' } },
        icon(glyph, 15, { color, flexShrink: 0 }),
        h('span', { style: { minWidth: 0, flex: 1, display: 'grid', gap: 2 } },
          h('span', { className: 'clip', style: { fontWeight: r.unread ? 600 : 450 } }, r.name),
          h('span', { className: 'clip dim' }, h('span', { style: { color } }, r.state === 'unknown' ? 'No longer tracked' : r.state),
            ` · ${kindName[r.kind]}`, r.tool && live(r) ? ` · ${r.tool}` : '', r.exit != null ? ` · exit ${r.exit}` : '')),
        (r.unread || (fold && node.unread)) && h('span', { className: 'dot', title: 'Unread' }),
        h('time', { title: new Date(r.time).toLocaleString() }, live(r) ? (r.start ? age(now - r.start) : '') : now - r.time < 10000 ? 'now' : `${age(now - r.time)} ago`)),
      { className: 'row', 'aria-expanded': open })),
    open && h(Details, { tracker: t, row: r }),
    !fold && node.children.length > 0 && h('div', { className: 'tree' }, node.children.map(child => h(Branch, { key: rowKey(child.row), tracker: t, node: child, selected, now }))))
}

// The list is newest first. Reserve a slot for an older notification target.
export function visibleRows(list, limit, selected) {
  const pinned = selected && list.find(r => !live(r) && rowKey(r) === selected)
  let remaining = limit - (pinned ? 1 : 0)
  return list.filter(r => live(r) || r === pinned || remaining-- > 0)
}

function ChatRows({ tracker, list, limit, selected, now }) {
  const [expanded, setExpanded] = useState(false)
  const recent = visibleRows(list, limit, selected)
  const hidden = list.length - recent.length
  const nodes = forest(expanded ? list : recent)
  return h('div', null,
    nodes.map(node => h(Branch, { key: rowKey(node.row), tracker, node, selected, now })),
    hidden > 0 && button(expanded ? 'Show fewer' : `Show ${hidden} more`, () => setExpanded(!expanded), null,
      { className: 'more', 'aria-expanded': expanded }))
}

export function orderedChats(items) {
  const groups = new Map()
  for (const r of items) {
    if (!groups.has(chatKey(r))) groups.set(chatKey(r), [])
    groups.get(chatKey(r)).push(r)
  }
  return [...groups.values()].sort((a, b) => Number(a[0].archivedAt != null) - Number(b[0].archivedAt != null) ||
    Number(!!unseen(b)) - Number(!!unseen(a)) || newest(a[0], b[0]))
}

function Panel({ tracker: t }) {
  const { all, selected } = useValue(t.view), rows = useValue(t.data), alerts = useValue(t.alerts), warning = useValue(t.banner)
  const limit = useValue(t.idleLimit)
  const online = useValue(host.state.gateway) === 'open'
  useValue(host.state.focusedSessionOwner); useValue(host.state.focusedStoredSessionId); useValue(host.state.focusedSessionId)
  const [now, setNow] = useState(Date.now), [confirm, setConfirm] = useState(false)
  const [filter, setFilter] = useState(false)
  const here = focused(), scopeId = chatKey(here)
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 2000); return () => clearInterval(timer) }, [])
  useEffect(() => { setConfirm(false); setFilter(false) }, [all, scopeId, selected])
  const matches = r => all || chatKey(r) === scopeId
  const items = rows.filter(matches).sort(newest)
  const ordered = orderedChats(items)
  function group(list) {
    const first = list[0], matching = filter ? list.filter(r => r.unread || selected === rowKey(r)) : list
    if (!matching.length) return null
    return h('section', { key: chatKey(first) },
      h('div', { className: 'group' },
        button(`Open ${first.title}`, () => t.open(first), h('span', { className: 'clip' }, first.title)),
        first.archivedAt != null && h('span', { className: 'archived', title: `Archived at ${new Date(first.archivedAt).toLocaleTimeString()}` }, 'Archived'),
        all && h('span', { className: 'dim clip', title: `${first.connectionId} / ${first.profile}`, style: { maxWidth: '38%' } }, first.profile),
        unseen(list) > 0 && button(`Mark ${first.title} read`, () => t.mark(r => chatKey(r) === chatKey(first)), `${unseen(list)} new`, { style: { color: 'var(--hot)', fontSize: 11 } })),
      h(ChatRows, { key: key(limit, filter), tracker: t, list: matching, limit, selected, now }))
  }
  return h('div', { className: 'ha', 'aria-label': 'Activity panel' },
    h('style', null, css),
    h('div', { className: 'bar' }, h('div', { className: 'tabs' },
      button('This chat', () => t.view.set({ all: false }), null, { 'aria-pressed': !all }),
      button('All chats', () => t.view.set({ all: true }), null, { 'aria-pressed': all })),
      button('Show unread only', () => setFilter(!filter), `${unseen(items)} unread`, { 'aria-pressed': filter }),
      button('Activity notices', t.toggleAlerts, icon('Bell', 15, { opacity: alerts ? 1 : .45 }), { 'aria-pressed': alerts, title: alerts ? 'Mute activity notices' : 'Enable activity notices' })),
    h('div', { className: 'scroll' },
      (!online || warning) && h('p', { role: 'status', className: 'dim' }, online ? warning : 'Offline · Showing last known activity'),
      items.length && (!filter || unseen(items)) ? ordered.map(group) : h('div', { className: 'empty' }, icon('Activity', 28),
        h('strong', null, filter ? 'All caught up' : 'No activity yet'),
        filter ? button('Show all activity', () => setFilter(false)) : 'Replies, delegated work and terminal jobs will appear here as they run.')),
    h('div', { className: 'foot dim' }, h('span', null, `${running(items)} running`),
      h('label', null, 'Idle per chat ', h('select', { value: limit, onChange: e => t.setIdleLimit(Number(e.target.value)) },
        idleOptions.map(n => h('option', { key: n, value: n }, n === LIMIT ? 'All' : n)))),
      confirm ? h('span', null, button('Clear finished', () => { t.mark(matches, true); setConfirm(false) }), button('Cancel', () => setConfirm(false))) :
        h('span', null, button('Mark all read', () => t.mark(matches), null, { disabled: !unseen(items) }),
          button('Clear finished activity', () => setConfirm(true), icon('Trash2'), { disabled: !items.some(r => !live(r)) }))))
}

export default {
  id: ID, name: 'Activity', version: '0.1.0',
  description: 'Follow replies, subagents and background commands across your chats.',
  register(ctx) {
    const tracker = createTracker(ctx)
    ctx.register({ id: 'panel', area: 'panes', title: 'Activity', data: { placement: 'right', width: '350px' }, render: () => h(Panel, { tracker }) })
    ctx.register({ id: 'indicator', area: 'titleBar.right', order: 10, render: () => h(ActivityHost, { tracker }) })
    ctx.register({ id: 'composer', area: 'composer.actions', order: 10, render: () => h(ComposerIndicator, { tracker }) })
    for (const [id, label, all] of [['thread', 'Activity: This chat', false], ['all', 'Activity: All chats', true]]) {
      ctx.register({ id, area: PALETTE_AREA, data: { id: `${ID}.${id}`, label, icon: icons.Activity,
        keywords: ['background', 'jobs', 'subagents', 'notifications'], run: () => tracker.reveal(all) } })
    }
  }
}
