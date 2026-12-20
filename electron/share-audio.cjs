'use strict'

// Linux selected-application audio adapter for Burmalda Desktop screen share.
//
// It does not capture the default sink, a monitor, or a system mix. It asks PipeWire for
// playback stream nodes, then creates a project-owned capture node with `target 0`
// (no automatic link) and links ONLY the authorized nodes' output ports to that capture
// node. The chosen application keeps playing to its own sink; we tap a copy.
//
// All child processes use fixed absolute binaries and argument arrays: no shell, no
// interpolation, no user-supplied command. Node titles, application names and PCM are
// never written to logs.
//
// This is a Linux/PipeWire adapter. Windows would need a different adapter; no Windows
// behaviour is implemented or claimed here.

const { execFile, spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { consumeBinding, parseBindingStreams, pairNumericPorts } = require('./stream-binding.cjs')

const RATE = 48_000
const CHANNELS = 2
const FRAME_BYTES = (RATE / 50) * CHANNELS * 2 // 20 ms, s16 stereo
const START_TIMEOUT_MS = 4_000
const TARGET_POLL_MS = 1_000
const LIVE_POLL_MS = 500
const MAX_SOURCES = 64

const TOOLS = {
  dump: '/usr/bin/pw-dump',
  record: '/usr/bin/pw-record',
  link: '/usr/bin/pw-link',
  cli: '/usr/bin/pw-cli',
}

function available() {
  return process.platform === 'linux' && Object.values(TOOLS).every(tool => {
    try {
      fs.accessSync(tool, fs.constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

function exec(tool, args, timeout = 5_000) {
  return new Promise((resolve, reject) => {
    execFile(tool, args, { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error('pipewire-command-failed')
        failure.code = error.killed ? 'timeout' : 'exec'
        failure.tool = path.basename(tool)
        failure.status = error.code
        failure.stderr = String(stderr || '').slice(0, 400)
        reject(failure)
        return
      }
      resolve(String(stdout || ''))
    })
  })
}

function safeString(value, max = 160) {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

// При выборе приложения важен владелец, а не назначение потока.
// Звонок, вкладка и уведомление одного браузера могут иметь разные роли.
const SYSTEM_AUDIO = /(?:^|[\s/._-])(?:burmalda|бурмалда|speech[-_. ]?dispatcher|espeak(?:-ng)?|gnome-shell|gnome-session|org.gnome.shell|libcanberra|system notifications|system sounds|xdg-desktop-portal|plasmashell|pipewire-pulse|pw-loopback)(?:$|[\s/._-])/i
const SHARED_RUNTIME = /^(?:electron|python[\d.]*|java|node|wine(?:64)?|pw-cat|pw-play|paplay|flatpak)$/i

function applicationKey(app, binary, id, pid) {
  // Не объединяем разные программы на одном интерпретаторе или Electron.
  const executable = path.basename(binary).toLowerCase()
  const name = app.toLowerCase()
  if (!executable || SHARED_RUNTIME.test(executable)) {
    return JSON.stringify([binary, name, id || pid])
  }
  return JSON.stringify([binary, id || name])
}

// GNOME Showtime's Ubuntu package produces roleless Pulse playback. Neither a
// localized player name nor a shared Python executable identifies that player.
// Compare only the two fixed launcher arguments, not the opened path or URL.
const SHOWTIME_ARGV = Buffer.from('/usr/bin/python3\0/usr/bin/showtime\0')
function isShowtimePlayback(props, client, pid) {
  if (props['media.role'] != null || client['media.role'] != null
    || props['application.icon-name'] !== 'org.gnome.Showtime'
    || props['client.api'] !== 'pipewire-pulse' || client['client.api'] !== 'pipewire-pulse'
    || !Number.isSafeInteger(pid) || pid <= 0 || pid !== Number(client['application.process.id'])
    || pid !== Number(props['application.process.id']) || props['stream.capture.sink']
    || props['application.process.binary'] !== client['application.process.binary']) return false
  try {
    const interpreter = fs.realpathSync('/usr/bin/python3')
    if (path.basename(interpreter) !== client['application.process.binary']
      || fs.readlinkSync(`/proc/${pid}/exe`) !== interpreter) return false
    const prefix = Buffer.alloc(SHOWTIME_ARGV.length)
    const fd = fs.openSync(`/proc/${pid}/cmdline`, 'r')
    try {
      return fs.readSync(fd, prefix, 0, prefix.length, 0) === prefix.length && prefix.equals(SHOWTIME_ARGV)
    } finally { fs.closeSync(fd) }
  } catch { return false }
}

/** Parse `pw-dump` JSON into the playback streams a user can choose. */
function parseStreams(raw, ownPids = []) {
  const ownedPids = new Set([...ownPids].map(Number))
  let objects
  try {
    objects = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(objects)) return []
  const clientPids = new Map()
  const clients = new Map()
  for (const object of objects) {
    if (!object || object.type !== 'PipeWire:Interface:Client') continue
    const props = object.info && object.info.props ? object.info.props : {}
    clients.set(Number(object.id), props)
    const pid = Number(props['application.process.id'] ?? props['pipewire.sec.pid'])
    if (Number.isFinite(pid) && pid > 0) clientPids.set(Number(object.id), pid)
  }
  const streams = []
  for (const object of objects) {
    if (!object || object.type !== 'PipeWire:Interface:Node') continue
    const props = object.info && object.info.props ? object.info.props : {}
    if (props['media.class'] !== 'Stream/Output/Audio') continue
    const directPid = Number(props['application.process.id'])
    const processPid = Number.isFinite(directPid) && directPid > 0
      ? directPid
      : clientPids.get(Number(props['client.id']))
    // app.getAppMetrics() identifies only this application's browser/renderer/GPU
    // processes. Do not ban other Electron apps merely by executable name.
    const client = clients.get(Number(props['client.id'])) || {}
    if (ownedPids.has(processPid) || ownedPids.has(clientPids.get(Number(props['client.id'])))
      || ownedPids.has(Number(client['pipewire.sec.pid']))) continue
    if (!Number.isSafeInteger(processPid) || processPid <= 0) continue
    const state = object.info ? object.info.state : ''
    if (state === 'error') continue
    const nodeId = Number(object.id)
    const serial = Number(props['object.serial'])
    if (!Number.isFinite(nodeId) || nodeId <= 0 || !Number.isSafeInteger(serial) || serial <= 0) continue
    const nodeName = safeString(props['node.name'])
    const app = (safeString(props['application.name']) || safeString(client['application.name'])).trim()
    const binary = (safeString(props['application.process.binary']) || safeString(client['application.process.binary'])).trim()
    const id = (safeString(props['application.id']) || safeString(client['application.id'])).trim()
    const identity = [props, client].flatMap(meta => ['application.name', 'application.process.binary', 'application.id']
      .map(key => safeString(meta[key])))
    if ((!app && !binary && !id) || [...identity, nodeName].some(value => SYSTEM_AUDIO.test(value))) continue
    if ([props, client].some(meta => safeString(meta['media.role']).trim().toLowerCase() === 'accessibility')) continue
    if (/^(desktop|system)$/i.test(app) || props['stream.capture.sink'] || props['stream.monitor']) continue
    const showtime = isShowtimePlayback(props, client, processPid)
    const appKey = showtime ? 'org.gnome.Showtime' : applicationKey(app, binary, id, processPid)
    streams.push({
      nodeId,
      serial,
      nodeName,
      app: app || id,
      appKey,
      clientId: props['client.id'],
      media: safeString(props['media.name']),
      binary,
      pid: Number.isFinite(processPid) ? processPid : null,
      state: safeString(state, 32),
      ...(showtime ? { playerOwner: `${processPid}:${props['client.id']}` } : {}),
    })
  }
  return streams.sort((a, b) => `${a.app}\u0000${a.media}`.localeCompare(`${b.app}\u0000${b.media}`))
}

function ownPidsList(ownPids) {
  return typeof ownPids === 'function' ? ownPids() : ownPids
}

function sourceError(code) {
  return Object.assign(new Error(`share-audio-${code}`), { code })
}

/**
 * Resolve every source under its own policy. A branded main-local grant authorizes only
 * its exact node/serial/owner; every other array entry must independently pass the
 * ordinary playback policy. This function is also the narrow mixed-mode
 * regression seam and consumes the grant at most once.
 */
function resolveCaptureSources(raw, input, ownPids = [], now = Date.now()) {
  const bindingInput = Array.isArray(input) ? null : (input?.binding || input)
  const bound = consumeBinding(bindingInput, now)
  const ordinary = Array.isArray(input) ? input : (Array.isArray(input?.sources) ? input.sources : [])
  if (ordinary.length > MAX_SOURCES || (!bound && ordinary.length === 0)) throw sourceError('bad-selection')
  const ordinaryById = new Map(parseStreams(raw, ownPidsList(ownPids)).map(stream => [stream.nodeId, stream]))
  const boundById = new Map(bound ? parseBindingStreams(raw, ownPidsList(ownPids)).map(stream => [stream.nodeId, stream]) : [])
  const sources = []
  const seen = new Set()
  const add = (selection, policy) => {
    if (!selection || !Number.isFinite(selection.nodeId) || !Number.isFinite(selection.serial)) throw sourceError('bad-selection')
    if (seen.has(selection.nodeId)) return
    seen.add(selection.nodeId)
    const byId = policy === 'bound' ? boundById : ordinaryById
    const current = byId.get(selection.nodeId)
    if (!current || current.serial !== selection.serial) throw sourceError('source-gone')
    if (selection.appKey && (selection.appKey !== current.appKey || selection.pid !== current.pid
      || selection.clientId !== current.clientId)) throw sourceError('owner-changed')
    if (policy === 'bound' && current.ownerKey !== selection.ownerKey) throw sourceError('owner-changed')
    sources.push({
      nodeId: current.nodeId,
      serial: current.serial,
      ownerKey: policy === 'bound' ? current.ownerKey : null,
      nodeName: current.nodeName,
      app: current.app,
      appKey: current.appKey,
      clientId: current.clientId,
      binary: current.binary,
      pid: current.pid,
      ...(current.playerOwner ? { playerOwner: current.playerOwner } : {}),
      policy,
    })
  }
  for (const selection of ordinary) add(selection, 'ordinary')
  if (bound && !seen.has(bound.nodeId)) add(bound, 'bound')
  if (!sources.length) throw sourceError('bad-selection')
  return sources
}

/** Re-run the same independent policies on every periodic graph check. */
function validateCaptureSources(raw, sources, ownPids = []) {
  const pids = ownPidsList(ownPids)
  const ordinaryById = new Map(parseStreams(raw, pids).map(stream => [stream.nodeId, stream]))
  const needsBound = sources.some(source => source.policy === 'bound')
  const boundById = new Map(needsBound ? parseBindingStreams(raw, pids).map(stream => [stream.nodeId, stream]) : [])
  for (const source of sources) {
    const byId = source.policy === 'bound' ? boundById : ordinaryById
    const current = byId.get(source.nodeId)
    if (!current || current.serial !== source.serial) throw sourceError('source-gone')
    if (source.policy === 'bound' && current.ownerKey !== source.ownerKey) throw sourceError('owner-changed')
    if (source.appKey && (source.appKey !== current.appKey || source.pid !== current.pid
      || source.clientId !== current.clientId)) throw sourceError('owner-changed')
    if (source.playerOwner && current.playerOwner !== source.playerOwner) throw sourceError('owner-changed')
  }
}

/**
 * Parse `pw-link -o` / `pw-link -i`. Header lines are `node:port`; indented `|->`
 * lines are links and are ignored. Node/port names are kept opaque here.
 */
function parsePortList(raw) {
  const ports = new Map()
  let current = ''
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line || /^\s/.test(line)) continue
    const index = line.lastIndexOf(':')
    if (index <= 0) continue
    current = line.slice(0, index)
    const port = line.slice(index + 1)
    if (!port) continue
    if (!ports.has(current)) ports.set(current, [])
    ports.get(current).push(port)
  }
  return ports
}

function portSuffix(port) {
  const match = /_(FL|FR|MONO|L|R)$/.exec(port)
  return match ? match[1] : ''
}

/** Pair selected output ports to capture input ports without guessing channels. */
function pairPorts(outputs, inputs) {
  const pairs = []
  const bySuffix = new Map()
  for (const input of inputs) {
    const suffix = portSuffix(input)
    if (suffix && !bySuffix.has(suffix)) bySuffix.set(suffix, input)
  }
  for (const output of outputs) {
    const suffix = portSuffix(output)
    if (suffix === 'MONO') {
      const left = bySuffix.get('FL') || bySuffix.get('L')
      const right = bySuffix.get('FR') || bySuffix.get('R')
      if (left) pairs.push([output, left])
      if (right) pairs.push([output, right])
      continue
    }
    const input = bySuffix.get(suffix === 'L' ? 'FL' : suffix === 'R' ? 'FR' : suffix)
    if (input) pairs.push([output, input])
  }
  if (!pairs.length) {
    for (let index = 0; index < Math.min(outputs.length, inputs.length); index += 1) {
      pairs.push([outputs[index], inputs[index]])
    }
  }
  return pairs
}

class SelectedStreamCapture {
  constructor({ onChunk, onEnded, diagnostics = () => {}, ownPids = [], isCancelled = () => false } = {}) {
    this.onChunk = onChunk || (() => {})
    this.onEnded = onEnded || (() => {})
    this.diagnostics = diagnostics
    this.ownPids = ownPids
    this.isCancelled = isCancelled
    this.child = null
    this.nodeName = ''
    this.nodeId = null
    this.nodeSerial = null
    this.seq = 0
    this.buffer = Buffer.alloc(0)
    this.poll = null
    this.checking = false
    this.followPlayback = false
    this.liveApp = null
    this.selection = null
    this.sources = []
    this.expectedLinks = new Map()
    this.ready = false
    this.stopping = false
    this.startedAt = 0
  }

  #assertActive() {
    if (this.stopping || this.isCancelled()) throw sourceError('cancelled')
  }

  async list() {
    if (!available()) return { available: false, streams: [], reason: 'pipewire-tools-missing' }
    try {
      const streams = parseStreams(await exec(TOOLS.dump, []), ownPidsList(this.ownPids))
      return { available: true, streams, reason: null }
    } catch (error) {
      this.diagnostics({ kind: 'share-audio-list-error', code: error.code || 'unknown' })
      return { available: false, streams: [], reason: 'pipewire-unavailable' }
    }
  }

  async start(input) {
    this.#assertActive()
    if (this.child) throw Object.assign(new Error('share-audio-already-active'), { code: 'already-active' })
    if (!available()) throw Object.assign(new Error('share-audio-unavailable'), { code: 'unavailable' })
    // Only the main process can request live discovery. Consume the Firefox grant
    // once, independently of ordinary streams (which can start or stop at any time).
    this.liveApp = input?.liveApp || null
    const liveAll = input?.liveAll === true
    this.followPlayback = liveAll || Boolean(this.liveApp)
    if (this.followPlayback && input.binding) throw sourceError('bad-selection')
    const raw = await exec(TOOLS.dump, [])
    this.#assertActive()
    this.sources = liveAll ? [] : resolveCaptureSources(raw, input, this.ownPids)
    if (this.liveApp && (this.sources.length !== 1 || this.sources[0].appKey !== this.liveApp)) {
      throw sourceError('bad-selection')
    }
    this.#assertActive()
    this.selection = this.sources[0] || null
    const nonce = randomBytes(6).toString('hex')
    this.nodeName = `burmalda-share-capture-${nonce}`
    this.startedAt = Date.now()
    const properties = JSON.stringify({
      'node.name': this.nodeName,
      'application.name': 'burmalda-share-capture',
      'media.role': 'Communication',
      'node.autoconnect': false,
    })
    // PCM from before start verification is dropped in #onData; reset the delivery state.
    this.ready = false
    this.expectedLinks = new Map()
    this.seq = 0
    this.buffer = Buffer.alloc(0)
    const child = spawn(TOOLS.record, [
      '--target', '0',
      '--rate', String(RATE),
      '--channels', String(CHANNELS),
      '--format', 's16',
      '--raw',
      '--properties', properties,
      '-',
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    this.child = child
    child.stdout.on('data', chunk => this.#onData(chunk))
    child.stderr.on('data', () => { /* never log stream titles or PCM */ })
    child.once('error', () => this.#ended('capture-error'))
    child.once('exit', code => {
      if (!this.stopping) this.#ended('capture-exited', { code })
    })

    let captureNode = null
    const deadline = Date.now() + START_TIMEOUT_MS
    while (Date.now() < deadline) {
      captureNode = await this.#findCaptureNode()
      this.#assertActive()
      if (captureNode) break
      if (child.exitCode !== null) break
      await new Promise(resolve => setTimeout(resolve, 120))
      this.#assertActive()
    }
    if (!captureNode) {
      await this.stop()
      throw Object.assign(new Error('share-audio-capture-start-failed'), { code: 'start-failed' })
    }
    this.nodeId = captureNode.nodeId
    this.nodeSerial = captureNode.serial
    // Select numeric port IDs by node.id ownership, never by a Firefox node name.
    let portObjects
    try {
      portObjects = JSON.parse(await exec(TOOLS.dump, []))
    } catch {
      portObjects = []
    }
    const expected = new Map()
    for (const source of this.sources) {
      let pairs
      try {
        pairs = pairNumericPorts(portObjects, source.nodeId, this.nodeId)
      } catch {
        await this.stop()
        throw Object.assign(new Error('share-audio-ports-unavailable'), { code: 'no-ports' })
      }
      for (const pair of pairs) {
        this.#assertActive()
        await exec(TOOLS.link, [String(pair.outputPortId), String(pair.inputPortId)])
        this.#assertActive()
      }
      expected.set(source.nodeId, pairs)
    }
    this.expectedLinks = expected
    // `pw-link` exit 0 is not proof. One dump must show every selected node still
    // present with the same serial AND exactly the expected Link objects into the owned
    // node before any PCM is released to the consumer.
    const verified = await this.#verifyCapture(this.followPlayback)
    this.#assertActive()
    if (!verified.ok) {
      await this.stop()
      throw Object.assign(new Error(`share-audio-${verified.reason}`), { code: verified.reason })
    }
    this.ready = true
    this.buffer = Buffer.alloc(0)
    this.seq = 0
    this.diagnostics({
      kind: 'share-audio-started',
      sources: this.sources.length,
      links: verified.links,
      rate: RATE,
      at: Date.now(),
      binding: this.sources.map(source => ({
        nodeId: source.nodeId,
        serial: source.serial,
        captureNodeId: this.nodeId,
        captureSerial: this.nodeSerial,
        ports: this.expectedLinks.get(source.nodeId),
      })),
    })
    this.poll = setInterval(() => { void this.#checkSources() }, this.followPlayback ? LIVE_POLL_MS : TARGET_POLL_MS)
    return { sampleRate: RATE, channels: CHANNELS, frameBytes: FRAME_BYTES, sources: this.sources.length }
  }

  #verifyLinks(objects) {
    const expected = this.expectedLinks
    const wantedPairs = [...expected.values()].flat()
    const wantedTotal = wantedPairs.length
    const wantedKeys = new Set(wantedPairs.map(pair => `${pair.outputPortId}/${pair.inputPortId}`))
    const matched = new Set()
    let inputLinks = 0
    for (const object of objects) {
      if (!object || object.type !== 'PipeWire:Interface:Link') continue
      const props = object.info && object.info.props ? object.info.props : {}
      if (Number(props['link.input.node']) !== this.nodeId) continue
      inputLinks += 1
      const outputNode = Number(props['link.output.node'])
      if (!expected.has(outputNode)) continue
      const key = `${Number(props['link.output.port'])}/${Number(props['link.input.port'])}`
      if (wantedKeys.has(key)) matched.add(key)
    }
    // Revalidate exact numeric ports, serials and ownership on every recheck.
    const ports = new Map()
    for (const object of objects) {
      if (object?.type === 'PipeWire:Interface:Port') ports.set(Number(object.id), object)
    }
    for (const pair of wantedPairs) {
      const output = ports.get(pair.outputPortId)
      const input = ports.get(pair.inputPortId)
      const outProps = output?.info?.props || {}
      const inProps = input?.info?.props || {}
      if (Number(outProps['object.serial']) !== pair.outputPortSerial
        || Number(inProps['object.serial']) !== pair.inputPortSerial
        || Number(outProps['node.id']) !== pair.outputNodeId
        || Number(inProps['node.id']) !== pair.inputNodeId) {
        return { ok: false, reason: 'port-verify-failed' }
      }
    }
    // Any extra link into the owned capture node means a foreign stream would be mixed.
    if (inputLinks !== wantedTotal || matched.size !== wantedTotal) return { ok: false, reason: 'link-verify-failed' }
    return { ok: true, links: matched.size }
  }

  // Single dump for identity, policy and links. Used for start validation and for every
  // periodic re-check; there is no claim of a zero window between polls.
  async #verifyCapture(discover = false) {
    let raw
    try {
      raw = await exec(TOOLS.dump, [])
    } catch {
      return { ok: false, reason: 'check-failed' }
    }
    let objects
    try {
      objects = JSON.parse(raw)
    } catch {
      return { ok: false, reason: 'check-failed' }
    }
    if (!Array.isArray(objects)) return { ok: false, reason: 'check-failed' }
    const capturePresent = objects.some(object => object?.type === 'PipeWire:Interface:Node'
      && Number(object.id) === this.nodeId
      && Number(object.info?.props?.['object.serial']) === this.nodeSerial
      && object.info?.props?.['node.name'] === this.nodeName)
    if (!capturePresent) return { ok: false, reason: 'capture-gone' }
    this.#assertActive()
    if (this.followPlayback) {
      // A destroyed node takes its links with it. Never silently forgive policy or
      // ownership changes on a surviving node, nor a stray link to a recycled ID.
      const serials = new Map(objects.filter(o => o?.type === 'PipeWire:Interface:Node')
        .map(o => [Number(o.id), Number(o.info?.props?.['object.serial'])]))
      this.sources = this.sources.filter(source => {
        if (serials.get(source.nodeId) === source.serial) return true
        this.expectedLinks.delete(source.nodeId)
        return false
      })
      this.selection = this.sources[0] || null
    }
    try {
      validateCaptureSources(raw, this.sources, this.ownPids)
    } catch (error) {
      return { ok: false, reason: error?.code || 'source-gone' }
    }
    const verified = this.#verifyLinks(objects)
    if (!verified.ok || !discover) return verified
    const pending = []
    for (const stream of parseStreams(raw, ownPidsList(this.ownPids))) {
      if (this.liveApp && stream.appKey !== this.liveApp) continue
      if (this.sources.length + pending.length >= MAX_SOURCES) break
      if (this.expectedLinks.has(stream.nodeId) || !stream.pid || stream.serial <= 0) continue
      try {
        const pairs = pairNumericPorts(objects, stream.nodeId, this.nodeId)
        pending.push({ source: { ...stream, policy: 'ordinary' }, pairs })
      } catch (error) {
        if (error?.code !== 'no-ports') throw error // newly created node: retry next tick
      }
    }
    if (!pending.length) return verified

    // Block delivery during graph mutation. Recheck every port and the complete
    // input link set before reopening, without resetting the running sequence.
    this.ready = false
    this.buffer = Buffer.alloc(0)
    for (const { source, pairs } of pending) {
      this.#assertActive()
      this.sources.push(source)
      this.expectedLinks.set(source.nodeId, pairs)
      for (const pair of pairs) {
        this.#assertActive()
        try {
          await exec(TOOLS.link, [String(pair.outputPortId), String(pair.inputPortId)])
        } catch {
          // A transient player may already have exited. Only a fresh, exact graph
          // (including removal of all its links) can make that safe to ignore.
          break
        }
      }
    }
    this.#assertActive()
    return this.#verifyCapture(false)
  }

  async #findCaptureNode() {
    const raw = await exec(TOOLS.dump, [])
    let objects
    try {
      objects = JSON.parse(raw)
    } catch {
      return null
    }
    const matches = []
    for (const object of objects) {
      if (!object || object.type !== 'PipeWire:Interface:Node') continue
      const props = object.info && object.info.props ? object.info.props : {}
      if (props['node.name'] !== this.nodeName) continue
      const id = Number(object.id)
      const serial = Number(props['object.serial'])
      if (Number.isFinite(id) && Number.isFinite(serial)) matches.push({ nodeId: id, serial })
    }
    return matches.length === 1 ? matches[0] : null
  }

  #onData(chunk) {
    if (this.stopping) return
    // No frame leaves before start has verified node identity, policy and every link.
    // Pre-verification PCM (including silence) is discarded, never replayed.
    if (!this.ready || this.isCancelled() || !this.sources.length) return
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    while (this.buffer.length >= FRAME_BYTES) {
      const frame = this.buffer.subarray(0, FRAME_BYTES)
      this.buffer = this.buffer.subarray(FRAME_BYTES)
      this.seq += 1
      try {
        this.onChunk(frame, this.seq)
      } catch {
        void this.stop()
        return
      }
    }
  }

  async #checkSources() {
    if (this.stopping || this.checking) return
    this.checking = true
    let verified
    try {
      verified = await this.#verifyCapture(this.followPlayback)
    } catch {
      verified = { ok: false, reason: 'check-failed' }
    } finally {
      this.checking = false
    }
    if (this.stopping || this.isCancelled()) return
    if (verified.ok) {
      this.ready = true
      this.diagnostics({ kind: 'share-audio-rechecked', at: Date.now(), links: verified.links })
      return
    }
    this.diagnostics({ kind: 'share-audio-check-failed', reason: verified.reason })
    // Fail closed for audio: notify first, then tear down the owned links/node.
    this.#ended(verified.reason)
    await this.stop()
  }

  #ended(reason, detail = {}) {
    if (this.stopping) return
    this.stopping = true
    if (this.poll) clearInterval(this.poll)
    this.poll = null
    this.diagnostics({ kind: 'share-audio-ended', reason })
    this.onEnded(reason, detail)
  }

  async stop() {
    if (this.stopping && !this.child) return
    this.stopping = true
    if (this.poll) clearInterval(this.poll)
    this.poll = null
    const child = this.child
    this.child = null
    if (child && child.exitCode === null) {
      try { child.kill('SIGTERM') } catch { /* gone */ }
      await new Promise(resolve => {
        let done = false
        const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve() } }
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* gone */ }
          finish()
        }, 1500)
        child.once('exit', finish)
      })
    }
    // Killing the client destroys its ports/links. Destroy a lingering owned node only
    // if it still carries our unique name, never an arbitrary node.
    try {
      const dump = JSON.parse(await exec(TOOLS.dump, []))
      for (const object of Array.isArray(dump) ? dump : []) {
        if (!object || object.type !== 'PipeWire:Interface:Node') continue
        const props = object.info && object.info.props ? object.info.props : {}
        if (props['node.name'] !== this.nodeName) continue
        await exec(TOOLS.cli, ['destroy', String(object.id)])
      }
    } catch {
      /* already gone */
    }
    this.buffer = Buffer.alloc(0)
    this.selection = null
    this.sources = []
    this.expectedLinks = new Map()
    this.ready = false
    this.nodeName = ''
    this.nodeId = null
    this.nodeSerial = null
    this.startedAt = 0
    this.diagnostics({ kind: 'share-audio-stopped', sequence: this.seq })
  }
}

function nodeNameForPorts(node) {
  // Chrome/PipeWire app streams normally expose `application.name` as the node name.
  // pw-cat tests use an explicit node.name inside application.name, so accept either.
  return node.nodeName || node.app || ''
}

module.exports = {
  SelectedStreamCapture,
  available,
  parseStreams,
  resolveCaptureSources,
  validateCaptureSources,
  parsePortList,
  pairPorts,
  RATE,
  CHANNELS,
  FRAME_BYTES,
}
