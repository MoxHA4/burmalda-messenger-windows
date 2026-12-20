import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createWindowsAudio } = require('../electron/windows-audio.cjs')
const { createShareRuntime, parseSourceId } = require('../electron/share-runtime.cjs')

const A = { pid: 72, serial: '1001', appKey: 'a'.repeat(64), app: 'film.exe' }
const B = { pid: 73, serial: '1002', appKey: 'b'.repeat(64), app: 'film.exe' }
const FRAME = 3840
const read = pcm => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)

function windowStub() {
  const sent = []
  return {
    sent,
    isDestroyed: () => false,
    isVisible: () => true,
    webContents: { id: 5, isDestroyed: () => false, send: (channel, payload) => sent.push([channel, payload]) },
  }
}

function fakeChild(state, kind, payload) {
  const p = Object.assign(new EventEmitter(), {
    kind,
    payload,
    stdout: new EventEmitter(),
    killed: false,
    kill() { this.killed = true },
  })
  state.jobs.push(p)
  if (!state.delayHeader) {
    queueMicrotask(() => {
      p.stdout.emit('data', Buffer.from('BM'))
      p.stdout.emit('data', Buffer.from('A1'))
    })
  }
  return p
}

function setup({ rows = [], owner = null, branch = null, delayHeader = false } = {}) {
  const state = { rows, owner, branch, ownerCalls: [], branchCalls: [], jobs: [], events: new Map(), frames: [], ended: [], sent: [], diags: [], delayHeader, virtualMs: 0 }
  const backend = createWindowsAudio({
    ready: () => true,
    discover: async () => state.rows,
    resolveOwner: async hwnd => {
      state.ownerCalls.push(hwnd)
      const value = typeof state.owner === 'function' ? state.owner(hwnd, state.ownerCalls.length) : state.owner
      if (value instanceof Error) throw value
      if (!value) throw new Error('owner-failed')
      return value
    },
    resolveBranch: async hwnd => {
      state.branchCalls.push(hwnd)
      const value = typeof state.branch === 'function' ? state.branch(hwnd, state.branchCalls.length) : state.branch
      if (value instanceof Error) throw value
      if (!value) throw new Error('branch-failed')
      return value
    },
    launch: row => fakeChild(state, 'list', row),
    launchOwner: target => fakeChild(state, 'owner', target),
    launchBranch: target => fakeChild(state, 'branch', target),
    every: (fn, ms) => { state.events.set(ms, fn); return ms },
    cancel: id => state.events.delete(id),
    now: () => state.virtualMs,
  })
  const win = windowStub()
  state.window = win
  state.backend = backend
  const runtime = createShareRuntime({
    window: win,
    rendererOrigin: 'app://burmalda',
    getCall: async () => ({ state: 'active', self_state: 'joined' }),
    diagnostics: event => state.diags.push(event),
    audioBackend: backend,
    sourceProvider: async () => [
      { id: 'screen:0:0', name: 'Screen 1', thumbnail: null },
      { id: 'window:12345:0', name: 'Film', thumbnail: null },
      { id: 'window:67890:0', name: 'Other', thumbnail: null },
    ],
  })
  state.runtime = runtime
  state.frame = { parent: null, url: 'app://burmalda/index.html', origin: 'app://burmalda' }
  state.tick = () => { state.virtualMs += 20; state.events.get(20)?.() }
  state.refresh = () => state.events.get(500)?.()
  return state
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const displayRequest = frame => ({
  frame, securityOrigin: frame.origin, userGesture: true,
  videoRequested: true, audioRequested: false,
})

async function pick(s, index) {
  assert.equal(await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame), true)
  const listed = await s.runtime.listSources(s.frame)
  assert.equal(listed.sources.length, 3)
  assert.equal(s.runtime.selectSource(listed.sources[index].token), true)
  const displayed = await s.runtime.handleDisplayRequest({
    frame: s.frame, securityOrigin: s.frame.origin, userGesture: true,
    videoRequested: true, audioRequested: false,
  })
  assert.ok(displayed)
  assert.equal(displayed.id, listed.sources[index].name === 'Screen 1' ? 'screen:0:0'
    : listed.sources[index].name === 'Film' ? 'window:12345:0' : 'window:67890:0')
  return listed.sources[index]
}

function feed(job, n) {
  const b = Buffer.alloc(FRAME)
  b.writeInt16LE(n)
  b.writeInt16LE(-n, 2)
  job.stdout.emit('data', b.subarray(0, 3))
  job.stdout.emit('data', b.subarray(3))
}

test('parseSourceId accepts only trusted Electron screen/window formats', () => {
  assert.deepEqual(parseSourceId('screen:0:0'), { kind: 'display' })
  assert.deepEqual(parseSourceId('screen:12:0'), { kind: 'display' })
  assert.deepEqual(parseSourceId('window:12345:0'), { kind: 'window', hwnd: '12345' })
  assert.deepEqual(parseSourceId('window:12345:1'), { kind: 'window', hwnd: '12345' })
  for (const bad of ['screen:0:1', 'screen::0', 'screen:0', 'window:0:0', 'window:12345',
    'window:12345:2', 'window:abc:0', 'window:-1:0', 'window:99999999999999999999999:0', '', null, 42]) {
    assert.equal(parseSourceId(bad), null, String(bad))
  }
})

test('source-bound display starts silent, discovers late eligible apps, excludes own PIDs and leaks no raw rows', async () => {
  const s = setup({ rows: [] })
  await pick(s, 0)
  const listed = await s.runtime.listAudio()
  assert.deepEqual(listed, { available: true, streams: [], bindable: false, sourceBound: true, reason: null })
  assert.equal('allToken' in listed, false)
  assert.equal(listed.streams.some(stream => /pid|serial|appKey|hwnd/i.test(JSON.stringify(stream))), false)
  const started = await s.runtime.startAudio({ mode: 'source', tokens: [] })
  assert.equal(started.ok, true)
  assert.equal(started.sources, 0)
  s.tick()
  assert.equal(s.frames.length, 0)
  const chunks = () => s.window.sent.filter(([channel]) => channel === 'share:audio-chunk')
  assert.equal(chunks().length, 1)
  assert.equal(read(chunks()[0][1].pcm).readInt16LE(0), 0)

  // Late source appears after a silent start; Burmalda's own PID marker is never captured.
  s.rows = [A, { ...A, pid: process.pid }]
  await s.refresh()
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].kind, 'list')
  assert.equal(s.jobs[0].payload.pid, A.pid)
  feed(s.jobs[0], 1729)
  s.tick()
  const latest = read(chunks().at(-1)[1].pcm)
  assert.equal(latest.readInt16LE(0), 1729)
  assert.equal(latest.readInt16LE(2), -1729)

  // Removing the app drops its helper and returns to silence.
  s.rows = []
  await s.refresh()
  assert.ok(s.jobs.every(job => job.killed || job.kind === 'list'))
  await s.runtime.stop()
  assert.equal(s.runtime.status().active, false)
})

test('window mode captures only the verified owning application, never another app with the same basename', async () => {
  const s = setup({ rows: [A], owner: B })
  await pick(s, 1)
  assert.deepEqual(s.ownerCalls, ['12345', '12345'])
  const listed = await s.runtime.listAudio()
  assert.equal(listed.sourceBound, true)
  assert.deepEqual(listed.streams, [])
  // Independent app selector / whole-computer override are rejected outright.
  assert.equal((await s.runtime.startAudio({ mode: 'all', tokens: [] })).ok, false)
  assert.equal((await s.runtime.startAudio({ mode: 'single', tokens: ['app'] })).ok, false)
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: ['app'] })).ok, false)
  assert.equal(s.jobs.length, 0)
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].kind, 'owner')
  assert.equal(s.jobs[0].payload.appKey, B.appKey)
  assert.equal(s.jobs[0].payload.pid, B.pid)
  assert.equal(s.jobs[0].payload.hwnd, '12345')
  // The playing A process exists in list rows but no list capture is started for window mode.
  assert.equal(s.jobs.some(job => job.kind === 'list'), false)
  feed(s.jobs[0], 2200)
  s.tick()
  const chunk = s.window.sent.filter(([channel]) => channel === 'share:audio-chunk').at(-1)[1]
  assert.equal(read(chunk.pcm).readInt16LE(0), 2200)
  // Raw identities never cross to the renderer.
  for (const [channel, payload] of s.window.sent.filter(([name]) => name.startsWith('share:'))) {
    if (channel === 'share:audio-chunk') {
      assert.deepEqual(Object.keys(payload).sort(), ['channels', 'pcm', 'sampleRate', 'seq'])
      assert.equal(payload.pcm.byteLength, FRAME)
      continue
    }
    const text = JSON.stringify(payload)
    for (const raw of [String(B.pid), B.serial, B.appKey, '12345']) {
      assert.equal(text.includes(raw), false, `renderer saw ${raw} on ${channel}`)
    }
  }
  await s.runtime.stop()
})

test('window mode handles silent start and late frames from the verified owner without substitute sources', async () => {
  const s = setup({ rows: [A], owner: B })
  await pick(s, 1)
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  s.tick()
  const chunks = () => s.window.sent.filter(([channel]) => channel === 'share:audio-chunk')
  assert.equal(chunks().length, 1)
  assert.equal(read(chunks()[0][1].pcm).readInt16LE(0), 0)
  // Late playback frames of the bound owner arrive on the same helper; another app row changes nothing.
  s.rows = [A, { ...A, pid: 999, serial: '9999' }]
  await s.refresh()
  assert.equal(s.jobs.length, 1)
  feed(s.jobs[0], 3333)
  s.tick()
  assert.equal(read(chunks().at(-1)[1].pcm).readInt16LE(0), 3333)
  // Owner exit after streaming ends audio cleanly and never relaunches a substitute.
  s.jobs[0].emit('exit', 0)
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(s.window.sent.some(([channel, payload]) => channel === 'share:audio-ended' && payload.reason === 'source-gone'))
  await s.runtime.stop()
})

test('window owner unavailable or invalid fails closed to video-only and never widens to all apps', async () => {
  for (const owner of [null, new Error('denied'), { ...A, serial: '0' }, { ...A, appKey: 'X'.repeat(64) }]) {
    const s = setup({ rows: [A], owner })
    await pick(s, 1)
    assert.equal(s.runtime.status().videoStarted, true)
    const result = await s.runtime.startAudio({ mode: 'source', tokens: [] })
    assert.deepEqual(result, { ok: false, reason: 'source-owner-unavailable' })
    assert.equal(s.jobs.length, 0)
    assert.equal(s.runtime.status().audioActive, false)
    await s.runtime.stop()
  }
})

test('window ownership loss around display authorization denies the grant; loss before audio start fails closed', async () => {
  const s = setup({ rows: [A], owner: (hwnd, n) => (n === 1 ? A : B) })
  await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame)
  const { sources } = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(sources[1].token), true)
  assert.equal(await s.runtime.handleDisplayRequest({
    frame: s.frame, securityOrigin: s.frame.origin, userGesture: true,
    videoRequested: true, audioRequested: false,
  }), null)
  assert.equal(s.runtime.status().active, false)

  let calls = 0
  const t = setup({ rows: [A], owner: () => (++calls <= 2 ? A : B) })
  await pick(t, 1)
  const lost = await t.runtime.startAudio({ mode: 'source', tokens: [] })
  assert.deepEqual(lost, { ok: false, reason: 'source-owner-unavailable' })
  assert.equal(t.jobs.length, 0)
  await t.runtime.stop()
})

test('stop/cancel during pending owner capture start kills the helper and emits no late chunks', async () => {
  const s = setup({ rows: [], owner: A, delayHeader: true })
  await pick(s, 1)
  const pending = s.runtime.startAudio({ mode: 'source', tokens: [] })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(s.jobs.length, 1)
  await s.runtime.stopAudio()
  s.jobs[0].stdout.emit('data', Buffer.from('BM'))
  s.jobs[0].stdout.emit('data', Buffer.from('A1'))
  feed(s.jobs[0], 4242)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(s.jobs[0].killed, true)
  assert.equal(s.window.sent.some(([channel]) => channel === 'share:audio-chunk'), false)
  await s.runtime.stop()
})

test('mixed window owner uses only the verified same-exe branch and never leaks branch/anchor identities', async () => {
  const anchor = { pid: 80, serial: '2001', appKey: 'c'.repeat(64), app: 'opera.exe' }
  const target = { pid: 81, serial: '2002', appKey: anchor.appKey, app: 'opera.exe' }
  const s = setup({ rows: [target], owner: new Error('owner-ambiguous-tree:different-app'), branch: { anchor, target } })
  await pick(s, 1)
  assert.deepEqual(s.ownerCalls, ['12345', '12345'])
  assert.deepEqual(s.branchCalls, ['12345', '12345'])
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].kind, 'branch')
  assert.equal(s.jobs[0].payload.target.pid, target.pid)
  assert.equal(s.jobs[0].payload.target.appKey, target.appKey)
  assert.equal(s.jobs[0].payload.anchor.pid, anchor.pid)
  assert.equal(s.jobs[0].payload.anchor.serial, anchor.serial)
  assert.equal(s.jobs[0].payload.hwnd, '12345')
  assert.equal(s.jobs.some(job => job.kind === 'list' || job.kind === 'owner'), false)
  feed(s.jobs[0], 2277)
  s.tick()
  const chunk = s.window.sent.filter(([channel]) => channel === 'share:audio-chunk').at(-1)[1]
  assert.equal(read(chunk.pcm).readInt16LE(0), 2277)
  for (const [channel, payload] of s.window.sent.filter(([name]) => name.startsWith('share:'))) {
    if (channel === 'share:audio-chunk') continue
    const text = JSON.stringify(payload)
    for (const raw of [String(target.pid), target.serial, target.appKey, String(anchor.pid), anchor.serial, anchor.appKey, '12345']) {
      assert.equal(text.includes(raw), false, `renderer saw ${raw} on ${channel}`)
    }
  }
  await s.runtime.stop()
})

test('branch resolution loss around grant/start fails closed to video-only and never widens', async () => {
  const anchor = { pid: 80, serial: '2001', appKey: 'c'.repeat(64), app: 'opera.exe' }
  const target = { pid: 81, serial: '2002', appKey: anchor.appKey, app: 'opera.exe' }
  const other = { ...target, serial: '2003' }
  const bad = [
    { anchor, target: other },
    { anchor, target: { ...target, appKey: 'd'.repeat(64) } },
    { anchor: { ...anchor, serial: '9' }, target },
    null,
    { target },
  ]
  for (const second of bad) {
    const s = setup({ rows: [target], owner: new Error('owner-ambiguous-tree:different-app'), branch: (hwnd, n) => (n === 1 ? { anchor, target } : second) })
    await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame)
    const { sources } = await s.runtime.listSources(s.frame)
    assert.equal(s.runtime.selectSource(sources[1].token), true)
    assert.equal(await s.runtime.handleDisplayRequest({
      frame: s.frame, securityOrigin: s.frame.origin, userGesture: true,
      videoRequested: true, audioRequested: false,
    }), null)
    assert.equal(s.runtime.status().active, false)
    await s.runtime.stop()
  }
  // Grant succeeds, then branch changes before audio start -> video-only, no helper.
  const s = setup({ rows: [target], owner: new Error('owner-ambiguous-tree:different-app'), branch: (hwnd, n) => (n <= 2 ? { anchor, target } : { anchor, target: other }) })
  await pick(s, 1)
  assert.deepEqual(await s.runtime.startAudio({ mode: 'source', tokens: [] }), { ok: false, reason: 'source-owner-unavailable' })
  assert.equal(s.jobs.length, 0)
  assert.equal(s.runtime.status().audioActive, false)
  await s.runtime.stop()
})

test('stop during pending branch start kills the helper and emits no late chunks', async () => {
  const anchor = { pid: 80, serial: '2001', appKey: 'c'.repeat(64), app: 'opera.exe' }
  const target = { pid: 81, serial: '2002', appKey: anchor.appKey, app: 'opera.exe' }
  const s = setup({ rows: [], owner: new Error('owner-ambiguous-tree:different-app'), branch: { anchor, target }, delayHeader: true })
  await pick(s, 1)
  const pending = s.runtime.startAudio({ mode: 'source', tokens: [] })
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(s.jobs.length, 1)
  await s.runtime.stopAudio()
  s.jobs[0].stdout.emit('data', Buffer.from('BM'))
  s.jobs[0].stdout.emit('data', Buffer.from('A1'))
  feed(s.jobs[0], 4242)
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(s.jobs[0].killed, true)
  assert.equal(s.window.sent.some(([channel]) => channel === 'share:audio-chunk'), false)
  await s.runtime.stop()
})

test('screen audio path is unchanged: no branch resolution, standard list capture, 20 ms frame pacing', async () => {
  const anchor = { pid: 80, serial: '2001', appKey: 'c'.repeat(64), app: 'opera.exe' }
  const target = { pid: 81, serial: '2002', appKey: anchor.appKey, app: 'opera.exe' }
  const s = setup({ rows: [target], owner: new Error('denied'), branch: { anchor, target } })
  await pick(s, 0)
  assert.deepEqual(s.branchCalls, [])
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].kind, 'list')
  assert.equal(s.jobs[0].payload.pid, target.pid)
  const first = Buffer.alloc(FRAME)
  first.writeInt16LE(111, 0)
  const second = Buffer.alloc(FRAME)
  second.writeInt16LE(222, 0)
  s.jobs[0].stdout.emit('data', Buffer.concat([first, second]))
  s.tick()
  s.tick()
  const chunks = s.window.sent.filter(([channel]) => channel === 'share:audio-chunk').map(([, payload]) => payload)
  assert.equal(chunks.length, 2)
  assert.equal(read(chunks[0].pcm).readInt16LE(0), 111)
  assert.equal(chunks[0].seq, 1)
  assert.equal(read(chunks[1].pcm).readInt16LE(0), 222)
  assert.equal(chunks[1].seq, 2)
  assert.equal(chunks[0].sampleRate, 48000)
  assert.equal(chunks[0].channels, 2)
  await s.runtime.stop()
})

test('unsupported source id falls back closed instead of choosing all apps', async () => {
  const s = setup({ rows: [A], owner: A })
  s.runtime = createShareRuntime({
    window: s.window,
    rendererOrigin: 'app://burmalda',
    getCall: async () => ({ state: 'active', self_state: 'joined' }),
    audioBackend: s.backend,
    sourceProvider: async () => [{ id: 'window:12345', name: 'Odd', thumbnail: null }],
  })
  await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame)
  const { sources } = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(sources[0].token), true)
  assert.ok(await s.runtime.handleDisplayRequest({
    frame: s.frame, securityOrigin: s.frame.origin, userGesture: true,
    videoRequested: true, audioRequested: false,
  }))
  const result = await s.runtime.startAudio({ mode: 'source', tokens: [] })
  assert.deepEqual(result, { ok: false, reason: 'source-owner-unavailable' })
  assert.equal(s.jobs.length, 0)
  await s.runtime.stop()
})

async function waitFor(check, ms = 500) {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('stale display grant during deferred owner lookup cannot affect a replaced share', async () => {
  const gate = deferred()
  const C = { pid: 90, serial: '3001', appKey: 'e'.repeat(64), app: 'control.exe' }
  const s = setup({
    rows: [A, C],
    owner: (hwnd, n) => (hwnd === '12345' ? (n === 1 ? gate.promise : A) : C),
  })
  assert.equal(await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame), true)
  let listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[1].token), true)
  const pending = s.runtime.handleDisplayRequest(displayRequest(s.frame))
  await waitFor(() => s.ownerCalls.length === 1)
  await s.runtime.stop()
  assert.equal(await s.runtime.begin('22222222-2222-4222-8222-222222222222', s.frame), true)
  listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[2].token), true)
  gate.resolve(A)
  assert.equal(await pending, null)
  assert.equal(s.runtime.status().active, true)
  assert.ok(s.diags.some(event => event.kind === 'share-display-stale'))
  const shown = await s.runtime.handleDisplayRequest(displayRequest(s.frame))
  assert.ok(shown)
  assert.equal(shown.id, 'window:67890:0')
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].payload.appKey, C.appKey)
  assert.equal(s.jobs[0].payload.pid, C.pid)
  await s.runtime.stop()
})

test('stale branch display grant after deferred second lookup cannot overwrite a replaced share', async () => {
  const anchor = { pid: 80, serial: '2001', appKey: 'c'.repeat(64), app: 'opera.exe' }
  const target = { pid: 81, serial: '2002', appKey: anchor.appKey, app: 'opera.exe' }
  const anchorC = { pid: 82, serial: '2003', appKey: 'e'.repeat(64), app: 'control.exe' }
  const targetC = { pid: 83, serial: '2004', appKey: anchorC.appKey, app: 'control.exe' }
  const gate = deferred()
  let first = true
  const s = setup({
    rows: [target, targetC],
    owner: new Error('owner-ambiguous-tree:different-app'),
    branch: hwnd => {
      if (hwnd === '12345') {
        if (first) { first = false; return { anchor, target } }
        return gate.promise
      }
      return { anchor: anchorC, target: targetC }
    },
  })
  assert.equal(await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame), true)
  let listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[1].token), true)
  const pending = s.runtime.handleDisplayRequest(displayRequest(s.frame))
  await waitFor(() => s.branchCalls.length === 2)
  await s.runtime.stop()
  assert.equal(await s.runtime.begin('22222222-2222-4222-8222-222222222222', s.frame), true)
  listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[2].token), true)
  gate.resolve({ anchor, target })
  assert.equal(await pending, null)
  assert.equal(s.runtime.status().active, true)
  const shown = await s.runtime.handleDisplayRequest(displayRequest(s.frame))
  assert.ok(shown)
  assert.equal(shown.id, 'window:67890:0')
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].kind, 'branch')
  assert.equal(s.jobs[0].payload.target.pid, targetC.pid)
  assert.equal(s.jobs[0].payload.anchor.pid, anchorC.pid)
  await s.runtime.stop()
})

test('stale owner mismatch after deferred second lookup cannot stop a replaced share', async () => {
  const gate = deferred()
  const C = { pid: 90, serial: '3001', appKey: 'e'.repeat(64), app: 'control.exe' }
  const changed = { ...A, serial: '9999' }
  const s = setup({
    rows: [A, C],
    owner: (hwnd, n) => (hwnd === '12345' ? (n === 1 ? A : gate.promise) : C),
  })
  assert.equal(await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame), true)
  let listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[1].token), true)
  const pending = s.runtime.handleDisplayRequest(displayRequest(s.frame))
  await waitFor(() => s.ownerCalls.length === 2)
  await s.runtime.stop()
  assert.equal(await s.runtime.begin('22222222-2222-4222-8222-222222222222', s.frame), true)
  listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[2].token), true)
  gate.resolve(changed)
  assert.equal(await pending, null)
  assert.equal(s.runtime.status().active, true)
  assert.equal(s.runtime.status().videoStarted, false)
  const shown = await s.runtime.handleDisplayRequest(displayRequest(s.frame))
  assert.ok(shown)
  assert.equal(shown.id, 'window:67890:0')
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].payload.appKey, C.appKey)
  await s.runtime.stop()
})

test('superseded display request after deferred lookup cannot overwrite the newer grant', async () => {
  const gate = deferred()
  const C = { pid: 90, serial: '3001', appKey: 'e'.repeat(64), app: 'control.exe' }
  const s = setup({
    rows: [A, C],
    owner: (hwnd, n) => (hwnd === '12345' ? (n === 1 ? A : gate.promise) : C),
  })
  assert.equal(await s.runtime.begin('11111111-1111-4111-8111-111111111111', s.frame), true)
  let listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[1].token), true)
  const stale = s.runtime.handleDisplayRequest(displayRequest(s.frame))
  await waitFor(() => s.ownerCalls.length === 2)
  listed = await s.runtime.listSources(s.frame)
  assert.equal(s.runtime.selectSource(listed.sources[2].token), true)
  const fresh = await s.runtime.handleDisplayRequest(displayRequest(s.frame))
  assert.ok(fresh)
  assert.equal(fresh.id, 'window:67890:0')
  gate.resolve(A)
  assert.equal(await stale, null)
  assert.equal(s.runtime.status().active, true)
  assert.equal(s.runtime.status().videoStarted, true)
  assert.equal((await s.runtime.startAudio({ mode: 'source', tokens: [] })).ok, true)
  assert.equal(s.jobs.length, 1)
  assert.equal(s.jobs[0].payload.appKey, C.appKey)
  assert.equal(s.jobs[0].payload.pid, C.pid)
  await s.runtime.stop()
})

test('concurrent startAudio for the same window grant launches at most one helper', async () => {
  const gate = deferred()
  const s = setup({ rows: [A], owner: (hwnd, n) => (n <= 2 ? A : gate.promise) })
  await pick(s, 1)
  assert.equal(s.ownerCalls.length, 2)
  const first = s.runtime.startAudio({ mode: 'source', tokens: [] })
  const second = s.runtime.startAudio({ mode: 'source', tokens: [] })
  await waitFor(() => s.ownerCalls.length === 4)
  gate.resolve(A)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(s.jobs.length, 1)
  const results = await Promise.all([first, second])
  assert.equal(results.filter(result => result.ok).length, 1)
  assert.equal(results.filter(result => result.reason === 'already-active').length, 1)
  feed(s.jobs[0], 1234)
  s.tick()
  const chunk = s.window.sent.filter(([channel]) => channel === 'share:audio-chunk').at(-1)?.[1]
  assert.ok(chunk)
  assert.equal(read(chunk.pcm).readInt16LE(0), 1234)
  await s.runtime.stop()
})
