// Deterministic playback-clock harness for Windows outgoing presentation audio.
// Uses the real production electron/windows-audio.cjs parser/mixer and the real
// production public/share-pcm-worklet.js running in a vm AudioWorkletProcessor shim.
// Virtual time is measured in 48 kHz frames. No network, files, audio devices or user data.
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const require = createRequire(import.meta.url)
const { createWindowsAudio } = require('../electron/windows-audio.cjs')

export const RATE = 48_000
export const FRAME_FRAMES = 960 // 20 ms
export const FRAME_BYTES = 3840
export const PACKET_FRAMES = 480 // 10 ms helper packet
const WORKLET_QUANTUM = 128

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

class MinHeap {
  constructor() { this.items = [] }
  push(item) {
    const a = this.items
    a.push(item)
    let i = a.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.less(a[p], a[i])) break
      ;[a[p], a[i]] = [a[i], a[p]]
      i = p
    }
  }
  pop() {
    const a = this.items
    if (!a.length) return undefined
    const top = a[0]
    const last = a.pop()
    if (a.length) {
      a[0] = last
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let m = i
        if (l < a.length && this.less(a[l], a[m])) m = l
        if (r < a.length && this.less(a[r], a[m])) m = r
        if (m === i) break
        ;[a[i], a[m]] = [a[m], a[i]]
        i = m
      }
    }
    return top
  }
  less(x, y) {
    return x.time < y.time || (x.time === y.time && (x.priority < y.priority ||
      (x.priority === y.priority && x.seq < y.seq)))
  }
  get size() { return this.items.length }
}

class Timeline {
  constructor() {
    this.now = 0
    this.seq = 0
    this.heap = new MinHeap()
    this.intervals = new Map()
    this.actionLog = []
  }
  schedule(time, fn, priority = 2) {
    const seq = ++this.seq
    this.heap.push({ time: Math.max(0, Math.round(time)), priority, seq, fn })
    return seq
  }
  setInterval(fn, ms, options = {}) {
    const period = Math.max(1, Math.round(ms * RATE / 1000))
    const extra = Math.round((options.periodExtraMs || 0) * RATE / 1000)
    const rand = options.seed !== undefined ? mulberry32(options.seed) : null
    const jitterFrames = Math.round((options.jitterMs || 0) * RATE / 1000)
    const stallEvery = options.stallEvery || 0
    const stallFrames = Math.round((options.stallMs || 0) * RATE / 1000)
    const handle = { alive: true, timer: null }
    let count = 0
    let nominal = this.now + period
    const arm = () => {
      if (!handle.alive) return
      let time = nominal + extra * count
      if (jitterFrames) time += Math.round((rand() * 2 - 1) * jitterFrames)
      if (stallEvery && count > 0 && count % stallEvery === 0) time += stallFrames
      if (time <= this.now) time = this.now + 1
      const event = this.schedule(time, () => {
        if (!handle.alive) return
        const firedAt = this.now
        fn()
        count += 1
        nominal += period
        // A blocked timer loop loses missed fires instead of bursting them.
        while (nominal + extra * count <= firedAt) {
          nominal += period
          count += 1
        }
        arm()
      }, 2)
      handle.timer = event
    }
    this.intervals.set(handle, true)
    arm()
    return handle
  }
  clearInterval(handle) {
    if (!handle) return
    handle.alive = false
    this.intervals.delete(handle)
  }
  runUntil(endFrame) {
    while (this.heap.size) {
      const next = this.heap.items[0]
      if (next.time > endFrame) break
      const item = this.heap.pop()
      if (item.time > this.now) this.now = item.time
      item.fn()
    }
    this.now = Math.max(this.now, endFrame)
  }
}

function loadProductionWorklet() {
  const source = readFileSync(new URL('../public/share-pcm-worklet.js', import.meta.url), 'utf8')
  let ProcessorClass = null
  class AudioWorkletProcessor {
    constructor() {
      this.port = { onmessage: null }
    }
  }
  const context = vm.createContext({
    AudioWorkletProcessor,
    Float32Array,
    Math,
    registerProcessor: (name, cls) => {
      if (name !== 'burmalda-share-pcm') throw new Error(`unexpected processor ${name}`)
      ProcessorClass = cls
    },
  })
  vm.runInContext(source, context, { filename: 'share-pcm-worklet.js' })
  if (!ProcessorClass) throw new Error('worklet did not register')
  const processor = new ProcessorClass()
  const stats = { messages: 0, maxQueueFrames: 0, resets: 0 }
  const originalHandler = processor.port.onmessage
  processor.port.onmessage = event => {
    stats.messages += 1
    const before = processor.queuedFrames
    originalHandler(event)
    if (processor.queuedFrames < before && before > 0 && processor.queue.length === 0 &&
        event.data instanceof Float32Array) {
      // Guard cannot be observed by simple monotonic comparison because accepted chunks also
      // reset to zero; mark when the incoming chunk was discarded (queuedFrames stayed 0).
      if (processor.queuedFrames === 0) stats.resets += 1
    }
    if (processor.queuedFrames > stats.maxQueueFrames) stats.maxQueueFrames = processor.queuedFrames
  }
  return { processor, stats }
}

function writeToneFrame(pcm, frameIndex, startSample, frames, amplitude = 8192) {
  for (let i = 0; i < frames; i += 1) {
    const n = startSample + i
    const left = Math.round(amplitude * Math.sin(2 * Math.PI * 440 * n / RATE))
    const right = 1000 + frameIndex
    const off = i * 4
    pcm.writeInt16LE(left, off)
    pcm.writeInt16LE(right, off + 2)
  }
}

function buildHelperPacket(packetIndex, amplitude = 8192) {
  const startSample = packetIndex * PACKET_FRAMES
  const pcm = Buffer.alloc(PACKET_FRAMES * 4)
  for (let i = 0; i < PACKET_FRAMES; i += 1) {
    const n = startSample + i
    const frameIndex = Math.floor(n / FRAME_FRAMES)
    const left = Math.round(amplitude * Math.sin(2 * Math.PI * 440 * n / RATE))
    const right = 1000 + frameIndex
    const off = i * 4
    pcm.writeInt16LE(left, off)
    pcm.writeInt16LE(right, off + 2)
  }
  return pcm
}

function pcmToFloats(frame) {
  const view = new Int16Array(frame.buffer, frame.byteOffset, Math.floor(frame.byteLength / 2))
  const floats = new Float32Array(view.length)
  for (let i = 0; i < view.length; i += 1) floats[i] = view[i] / 32768
  return floats
}

function analyzeOutput({ outLeft, outRight, expectedMarkers, deliveredMarkers }) {
  const renderedByMarker = new Map()
  let firstSignal = -1
  let lastSignal = -1
  let zeroRun = 0
  let zeroRunStart = -1
  const gaps = []
  for (let i = 0; i < outRight.length; i += 1) {
    const marker = Math.round(outRight[i] * 32768)
    if (marker > 0) {
      if (firstSignal < 0) firstSignal = i
      lastSignal = i
      if (zeroRun >= 32) gaps.push({ at: zeroRunStart, frames: zeroRun })
      zeroRun = 0
      zeroRunStart = -1
      renderedByMarker.set(marker, (renderedByMarker.get(marker) || 0) + 1)
    } else {
      if (firstSignal >= 0) {
        if (zeroRun === 0) zeroRunStart = i
        zeroRun += 1
      }
    }
  }
  const startMarker = firstSignal >= 0 ? Math.round(outRight[firstSignal] * 32768) : null
  const endMarker = lastSignal >= 0 ? Math.round(outRight[lastSignal] * 32768) : null
  const expected = [...expectedMarkers]
  const missingExpected = expected.filter(marker => !renderedByMarker.has(marker))
  const deliveredSet = new Set(deliveredMarkers)
  const missingDelivered = [...deliveredSet].filter(marker => !renderedByMarker.has(marker))
  let shortDelivered = 0
  for (const marker of deliveredSet) {
    const count = renderedByMarker.get(marker) || 0
    if (count > 0 && count < FRAME_FRAMES) shortDelivered += FRAME_FRAMES - count
  }
  let zeroFrames = 0
  for (const gap of gaps) zeroFrames += gap.frames
  let clipped = 0
  for (let i = 0; i < outLeft.length; i += 1) {
    if (outLeft[i] >= 32767 / 32768 || outLeft[i] <= -32768 / 32768) clipped += 1
  }
  return {
    startupSilenceFrames: firstSignal < 0 ? outRight.length : firstSignal,
    firstSignalFrame: firstSignal,
    lastSignalFrame: lastSignal,
    outputFrames: outRight.length,
    startMarker,
    endMarker,
    gaps: gaps.length,
    underflowFrames: zeroFrames,
    gapSamples: gaps.slice(0, 20).map(g => `${(g.at / RATE).toFixed(3)}s:${g.frames}f`),
    expectedFrames: expected.length,
    deliveredChunks: deliveredSet.size,
    deliveredFramesRendered: [...renderedByMarker.keys()].length,
    missingExpectedFrames: missingExpected.length,
    missingExpectedMarkers: missingExpected.slice(0, 12),
    missingDeliveredFrames: missingDelivered.length,
    missingDeliveredMarkers: missingDelivered.slice(0, 12),
    shortDeliveredFrames: shortDelivered,
    clippedSamples: clipped,
  }
}

export async function runWindowsScenario({
  seconds = 10,
  tick = {},
  helper = {},
  ipc = {},
  amplitude = 8192,
  mode = 'owner',
} = {}) {
  const durationFrames = Math.round(seconds * RATE)
  const packetCount = Math.ceil(durationFrames / PACKET_FRAMES)
  const frameCount = Math.ceil(durationFrames / FRAME_FRAMES)
  const timeline = new Timeline()
  const { processor, stats: workletStats } = loadProductionWorklet()
  const helperRand = mulberry32(helper.seed ?? 101)
  const ipcRand = mulberry32(ipc.seed ?? 202)
  const columns = {
    outLeft: [],
    outRight: [],
  }
  let outputFramesRendered = 0
  const expectedMarkers = new Set()
  for (let f = 0; f < frameCount; f += 1) expectedMarkers.add(1000 + f)
  const emittedMarkers = []
  let emittedChunks = 0
  let deliveredChunks = 0
  const deliveredMarkers = []
  const launchRecords = []

  const scheduleOutputQuantum = () => {
    const totalRenderFrames = durationFrames + Math.round(0.5 * RATE)
    const quanta = Math.ceil(totalRenderFrames / WORKLET_QUANTUM)
    for (let q = 0; q < quanta; q += 1) {
      const left = new Float32Array(WORKLET_QUANTUM)
      const right = new Float32Array(WORKLET_QUANTUM)
      timeline.schedule(q * WORKLET_QUANTUM, () => {
        processor.process([], [[left, right]])
        columns.outLeft.push(left)
        columns.outRight.push(right)
        outputFramesRendered += WORKLET_QUANTUM
      }, 3)
    }
  }

  const deliverChunk = (pcm, seq) => {
    const floats = pcmToFloats(pcm)
    const marker = Math.round(floats[1] * 32768)
    emittedMarkers.push(marker)
    emittedChunks += 1
    const delay = Math.round((ipc.delayMs ?? 1) * RATE / 1000) +
      Math.round(ipcRand() * (ipc.jitterMs ?? 0) * RATE / 1000)
    timeline.schedule(timeline.now + delay, () => {
      deliveredChunks += 1
      if (marker > 0) deliveredMarkers.push(marker)
      processor.port.onmessage({ data: floats })
    }, 1)
  }

  const makeChild = (target, sources) => {
    const child = Object.assign(new EventEmitter(), {
      target,
      stdout: new EventEmitter(),
      killed: false,
      kill() { this.killed = true },
    })
    queueMicrotask(() => child.stdout.emit('data', Buffer.from('BMA1')))
    let previous = -1
    const count = sources?.length
    if (count) {
      // all-mode multi-source feed: schedule each source's helper packets.
      for (let s = 0; s < count; s += 1) {
        const sourceId = sources[s]
        for (let p = 0; p < packetCount; p += 1) {
          let arrival = p * PACKET_FRAMES + Math.round(helperRand() * (helper.jitterMs ?? 0) * RATE / 1000)
          if (arrival <= previous) arrival = previous + 1
          previous = arrival
          timeline.schedule(arrival, () => {
            child.stdout.emit('data', buildHelperPacket(p, sources[s].amplitude ?? amplitude))
          }, 0)
        }
      }
    } else {
      for (let p = 0; p < packetCount; p += 1) {
        let arrival = p * PACKET_FRAMES + Math.round(helperRand() * (helper.jitterMs ?? 0) * RATE / 1000)
        if (arrival <= previous) arrival = previous + 1
        previous = arrival
        timeline.schedule(arrival, () => {
          child.stdout.emit('data', buildHelperPacket(p, amplitude))
        }, 0)
      }
    }
    launchRecords.push(child)
    return child
  }

  const A = { pid: 72, serial: '1001', appKey: 'a'.repeat(64), app: 'film.exe' }
  const B = { pid: 73, serial: '1002', appKey: 'b'.repeat(64), app: 'sound.exe' }
  const rows = mode === 'all' ? [A, B] : [A]
  const adapter = createWindowsAudio({
    ready: () => true,
    discover: async () => rows,
    launch: row => makeChild(row, null),
    resolveOwner: async () => A,
    launchOwner: target => makeChild(target, null),
    every: (fn, ms) => timeline.setInterval(fn, ms, ms === 20 ? tick : { seed: 303 }),
    cancel: handle => timeline.clearInterval(handle),
    now: () => timeline.now / RATE * 1000,
  })
  const capture = adapter.createCapture({
    ownPids: () => [],
    onChunk: (frame, seq) => deliverChunk(frame, seq),
    onEnded: () => {},
  })
  const startOptions = mode === 'owner'
    ? { sources: [], binding: null, liveAll: false, liveApp: A.appKey,
        ownerTarget: { pid: A.pid, serial: A.serial, appKey: A.appKey, app: A.app, hwnd: '12345' } }
    : { sources: [], binding: null, liveAll: true, liveApp: null }
  const meta = await capture.start(startOptions)

  scheduleOutputQuantum()
  // t=0 starts after start() resolves; helper events scheduled at frame 0 are still pending.
  timeline.runUntil(durationFrames + Math.round(0.5 * RATE))
  await capture.stop()
  const outLeft = new Float32Array(columns.outLeft.flatMap(c => Array.from(c)))
  const outRight = new Float32Array(columns.outRight.flatMap(c => Array.from(c)))
  const metrics = analyzeOutput({
    outLeft,
    outRight,
    expectedMarkers,
    deliveredMarkers,
  })
  return {
    meta,
    metrics,
    workletStats,
    emittedChunks,
    deliveredChunks,
    expectedChunkMarkers: frameCount,
    adapterMissingFrames: [...expectedMarkers].filter(m => !emittedMarkers.includes(m)).length,
    adapterMarkerCountSample: emittedMarkers.slice(0, 3),
  }
}

export async function runDirectScenario({
  seconds = 10,
  helper = {},
  ipc = {},
  amplitude = 8192,
} = {}) {
  // Linux-like event-driven delivery (completed 20 ms frames pushed as stdout arrives),
  // feeding the same real production worklet. Isolates worklet behavior from Windows timers.
  const durationFrames = Math.round(seconds * RATE)
  const frameCount = Math.ceil(durationFrames / FRAME_FRAMES)
  const timeline = new Timeline()
  const { processor, stats: workletStats } = loadProductionWorklet()
  const helperRand = mulberry32(helper.seed ?? 101)
  const ipcRand = mulberry32(ipc.seed ?? 202)
  const columns = { outLeft: [], outRight: [] }
  const expectedMarkers = new Set()
  const deliveredMarkers = []
  for (let f = 0; f < frameCount; f += 1) expectedMarkers.add(1000 + f)

  const quanta = Math.ceil((durationFrames + Math.round(0.5 * RATE)) / WORKLET_QUANTUM)
  for (let q = 0; q < quanta; q += 1) {
    const left = new Float32Array(WORKLET_QUANTUM)
    const right = new Float32Array(WORKLET_QUANTUM)
    timeline.schedule(q * WORKLET_QUANTUM, () => {
      processor.process([], [[left, right]])
      columns.outLeft.push(left)
      columns.outRight.push(right)
    }, 3)
  }
  let previous = -1
  for (let f = 0; f < frameCount; f += 1) {
    let arrival = f * FRAME_FRAMES + Math.round(helperRand() * (helper.jitterMs ?? 0) * RATE / 1000)
    if (arrival <= previous) arrival = previous + 1
    previous = arrival
    timeline.schedule(arrival, () => {
      const pcm = Buffer.alloc(FRAME_BYTES)
      writeToneFrame(pcm, f, f * FRAME_FRAMES, FRAME_FRAMES, amplitude)
      const floats = pcmToFloats(pcm)
      const delay = Math.round((ipc.delayMs ?? 1) * RATE / 1000) +
        Math.round(ipcRand() * (ipc.jitterMs ?? 0) * RATE / 1000)
      timeline.schedule(timeline.now + delay, () => {
        deliveredMarkers.push(1000 + f)
        processor.port.onmessage({ data: floats })
      }, 1)
    }, 0)
  }
  timeline.runUntil(durationFrames + Math.round(0.5 * RATE))
  const outLeft = new Float32Array(columns.outLeft.flatMap(c => Array.from(c)))
  const outRight = new Float32Array(columns.outRight.flatMap(c => Array.from(c)))
  const metrics = analyzeOutput({ outLeft, outRight, expectedMarkers, deliveredMarkers })
  return { metrics, workletStats }
}

export async function runAllModeClipCheck({ amplitudeA = 26200, amplitudeB = 26200, seconds = 1 } = {}) {
  const timeline = new Timeline()
  const A = { pid: 72, serial: '1001', appKey: 'a'.repeat(64), app: 'film.exe' }
  const B = { pid: 73, serial: '1002', appKey: 'b'.repeat(64), app: 'sound.exe' }
  const frames = []
  const children = []
  const makeChild = () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      killed: false,
      kill() { this.killed = true },
    })
    queueMicrotask(() => child.stdout.emit('data', Buffer.from('BMA1')))
    for (let p = 0; p < Math.ceil(seconds * 50); p += 1) {
      timeline.schedule(p * PACKET_FRAMES, () => {
        const pcm = buildHelperPacket(p, 1)
        for (let i = 0; i < PACKET_FRAMES; i += 1) {
          const n = p * PACKET_FRAMES + i
          const val = Math.round((children.length > 1 ? amplitudeB : amplitudeA) *
            Math.sin(2 * Math.PI * 440 * n / RATE))
          pcm.writeInt16LE(val, i * 4)
          pcm.writeInt16LE(val, i * 4 + 2)
        }
        child.stdout.emit('data', pcm)
      }, 0)
    }
    children.push(child)
    return child
  }
  const adapter = createWindowsAudio({
    ready: () => true,
    discover: async () => [A, B],
    launch: () => makeChild(),
    resolveOwner: async () => A,
    launchOwner: () => makeChild(),
    every: (fn, ms) => timeline.setInterval(fn, ms, { seed: 303 }),
    cancel: h => timeline.clearInterval(h),
    now: () => timeline.now / RATE * 1000,
  })
  const capture = adapter.createCapture({
    onChunk: frame => frames.push(Buffer.from(frame)),
    onEnded: () => {},
  })
  await capture.start({ sources: [], binding: null, liveAll: true, liveApp: null })
  timeline.runUntil(Math.round(seconds * RATE) + 2 * PACKET_FRAMES * 2)
  await capture.stop()
  let clipped = 0
  let maxAbs = 0
  for (const frame of frames) {
    for (let off = 0; off < frame.length; off += 2) {
      const sample = frame.readInt16LE(off)
      if (Math.abs(sample) > maxAbs) maxAbs = Math.abs(sample)
      if (sample >= 32767 || sample <= -32768) clipped += 1
    }
  }
  return { frames: frames.length, clippedSamples: clipped, maxAbs, totalSamples: frames.length * FRAME_BYTES / 2 }
}

export async function runBaselineMatrix() {
  const scenarios = {
    windows_ideal: await runWindowsScenario({ seconds: 10, tick: {}, helper: {}, ipc: { delayMs: 1, jitterMs: 0 } }),
    windows_jitter: await runWindowsScenario({
      seconds: 10,
      tick: { jitterMs: 1.5, seed: 11 },
      helper: { jitterMs: 1, seed: 101 },
      ipc: { delayMs: 1, jitterMs: 1.5, seed: 202 },
    }),
    windows_slow_timer_20_5ms: await runWindowsScenario({
      seconds: 10,
      tick: { periodExtraMs: 0.5, seed: 11 },
      helper: {},
      ipc: { delayMs: 1, jitterMs: 0 },
    }),
    windows_timer_stalls: await runWindowsScenario({
      seconds: 10,
      tick: { jitterMs: 1, stallEvery: 40, stallMs: 60, seed: 11 },
      helper: { jitterMs: 0.5, seed: 101 },
      ipc: { delayMs: 1, jitterMs: 1, seed: 202 },
    }),
    direct_event_driven_ideal: await runDirectScenario({ seconds: 10, helper: {}, ipc: { delayMs: 1, jitterMs: 0 } }),
    direct_event_driven_jitter: await runDirectScenario({
      seconds: 10,
      helper: { jitterMs: 1, seed: 101 },
      ipc: { delayMs: 1, jitterMs: 1.5, seed: 202 },
    }),
    all_mode_clip_2x26200: await runAllModeClipCheck(),
  }
  return scenarios
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const matrix = await runBaselineMatrix()
  console.log(JSON.stringify(matrix, null, 2))
}
