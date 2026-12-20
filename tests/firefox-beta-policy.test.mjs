#!/usr/bin/env node
'use strict'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const {
  beginBinding,
  observeBinding,
} = require('../electron/stream-binding.cjs')
const { resolveCaptureSources } = require('../electron/share-audio.cjs')
const { createShareRuntime } = require('../electron/share-runtime.cjs')

const node = (id, serial, props) => ({
  id,
  type: 'PipeWire:Interface:Node',
  info: { state: 'running', props: {
    'media.class': 'Stream/Output/Audio',
    'object.serial': serial,
    ...props,
  } },
})
const firefox = {
  'node.name': 'Nightly',
  'application.name': 'Nightly',
  'application.process.binary': '/usr/lib/firefox/firefox',
  'application.process.id': 777,
  'client.id': 31,
  'pulse.corked': false,
}
const ordinary = node(10, 110, {
  'node.name': 'ordinary-player', 'application.name': 'Player',
  'application.process.binary': 'vlc', 'application.process.id': 100,
  'client.id': 10, 'media.role': 'Production',
})
const target = node(47, 52, firefox)
const rtc = node(52, 58, firefox)
const raw = JSON.stringify([ordinary, target, rtc])
const bindingSession = beginBinding(raw, { now: 1000, timeoutMs: 5000 })
const paused = structuredClone([ordinary, target, rtc])
paused[1].info.props['pulse.corked'] = true
observeBinding(bindingSession, JSON.stringify(paused), 1100)
const boundResult = observeBinding(bindingSession, raw, 1200)
assert.equal(boundResult.status, 'bound')

// An explicit per-video grant still authorizes only the paused node.
assert.deepEqual(resolveCaptureSources(raw, { binding: boundResult.binding }, [], 1300)
  .map(source => source.nodeId), [47])

const bindingSession2 = beginBinding(raw, { now: 2000, timeoutMs: 5000 })
observeBinding(bindingSession2, JSON.stringify(paused), 2100)
const boundResult2 = observeBinding(bindingSession2, raw, 2200)
const resolved = resolveCaptureSources(raw, {
  sources: [{ nodeId: 10, serial: 110 }], binding: boundResult2.binding,
}, [], 2300)
assert.deepEqual(resolved.map(source => [source.nodeId, source.policy]), [[10, 'ordinary'], [47, 'bound']])
console.log('mixed source policy OK: bound Firefox + ordinary content; narrow grant remains exact')

// Runtime cancellation must invalidate a start that resolves after stopAudio().
const window = {
  webContents: { id: 7, send() {}, isDestroyed: () => false },
  isDestroyed: () => false,
  isVisible: () => true,
}
let releaseStart
let startEntered
const entered = new Promise(resolve => { startEntered = resolve })
let stops = 0
let liveRequest
class FakeCapture {
  constructor() {}
  async list() {
    return { available: true, streams: [{ nodeId: 10, serial: 110, app: 'Player', media: 'first', binary: 'vlc', appKey: 'key', pid: 44 },
      {nodeId: 11, serial: 111, app: 'Player', media: 'second', binary: 'vlc', appKey: 'key', pid: 45 }] }
  }
  async start(input) {
    if (input.liveAll) { liveRequest = input; return { sources: 0 } }
    liveRequest = input
    startEntered()
    await new Promise(resolve => { releaseStart = resolve })
    return { sampleRate: 48000, channels: 2, frameBytes: 3840, sources: 1 }
  }
  async stop() { stops += 1 }
}
const runtime = createShareRuntime({
  window,
  rendererOrigin: 'app://burmalda',
  getCall: async () => ({ state: 'active', self_state: 'joined' }),
  captureFactory: FakeCapture,
  sourceProvider: async () => [{ id: 'screen:1:0', name: 'Screen', thumbnail: null }],
})
const frame = { parent: null, url: 'app://burmalda/index.html', origin: 'app://burmalda' }
assert.equal(await runtime.begin('11111111-1111-4111-8111-111111111111', frame), true)
const listedSources = await runtime.listSources(frame)
const token = listedSources.sources[0].token
assert.equal(runtime.selectSource(token), true)
assert.ok(await runtime.handleDisplayRequest({
  frame, securityOrigin: 'app://burmalda', userGesture: true,
  videoRequested: true, audioRequested: false,
}))
const listed = await runtime.listAudio()
assert.equal(listed.streams.length, 1)
assert.equal(listed.streams[0].label, 'Player')
assert.deepEqual(Object.keys(listed.streams[0]).sort(), ['label','token'])
const pending = runtime.startAudio({ mode: 'single', tokens: [listed.streams[0].token] })
await entered
assert.equal(liveRequest.liveApp, 'key')
assert.equal(liveRequest.liveAll, false)
await runtime.stopAudio()
releaseStart()
const result = await pending
assert.equal(result.ok, false)
assert.equal(result.reason, 'cancelled')
assert.equal(runtime.status().audioActive, false)
assert.ok(stops >= 1, 'late capture was not stopped')
console.log('pending start cancellation OK: late completion cannot reactivate audio')

// A fresh all-mode grant is distinct from a single source, even with no playback.
FakeCapture.prototype.list = async () => ({ available: true, streams: [] })
const empty = await runtime.listAudio()
assert.ok(empty.allToken, 'empty picker must issue a live all grant')
const live = { mode: 'all', tokens: [empty.allToken] }
assert.equal((await runtime.startAudio({ ...live, mode: 'single' })).ok, false)
assert.equal((await runtime.startAudio({ mode: 'all', tokens: [] })).ok, false)
assert.equal((await runtime.startAudio({ mode: 'all', tokens: [listed.streams[0].token] })).ok, false)
assert.equal((await runtime.startAudio(live)).ok, true)
assert.equal(liveRequest.liveAll, true)
await runtime.stopAudio()
assert.equal((await runtime.startAudio(live)).ok, false)
console.log('live grant isolation and teardown OK')
