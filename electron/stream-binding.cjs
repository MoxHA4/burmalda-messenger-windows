'use strict'

// Main-process-only, short-lived binding by an explicit user pause/resume action.
// This module never records audio. Names/roles are not positive identification: the
// only grant is one observed running -> paused/corked -> running transition of the
// same PipeWire nodeId + object.serial + owner. The returned object is branded in a
// module-local WeakSet, expires quickly and can be consumed by the adapter only once.

const { execFileSync } = require('node:child_process')

const DEFAULT_TIMEOUT_MS = 12_000
const BINDING_TTL_MS = 10_000
const issuedBindings = new WeakSet()
const FORBIDDEN_ROLES = new Set(['communication', 'event', 'notification', 'accessibility'])
const SPEECH_DISPATCHER = /(^|[\s._-])speech[-_. ]?dispatcher([\s._-]|$)/i
const DISCORD = /(^|[\s._-])discord([\s._-]|$)/i
const FIREFOX_BINARIES = new Set(['firefox', 'firefox-bin', 'firefox-esr', 'firefox-nightly'])

function objectsOf(raw) {
  if (Array.isArray(raw)) return raw
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function text(value) {
  return typeof value === 'string' ? value.slice(0, 160) : ''
}

function positiveNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

function binaryName(value) {
  return text(value).toLowerCase().split('/').filter(Boolean).pop() || ''
}

function ownerKeyFor({ clientId, pid, app, binary }) {
  return JSON.stringify([clientId, pid, app, binary])
}

function activityOf(object) {
  const props = object?.info?.props || {}
  const corked = props['pulse.corked']
  if (corked === true || corked === 1 || corked === '1' || corked === 'true') return 'paused'
  const state = text(object?.info?.state).toLowerCase()
  if (state === 'paused' || state === 'corked') return 'paused'
  if (state === 'running') return 'running'
  return 'other'
}

// Roleless streams are candidates only for this explicit action flow. Every existing
// negative guard remains; a missing role is never sufficient for listing or capture.
function parseBindingStreams(raw, ownPids = []) {
  const objects = objectsOf(raw)
  const owned = new Set((typeof ownPids === 'function' ? ownPids() : ownPids).map(Number))
  const clients = new Map()
  for (const object of objects) {
    if (object?.type !== 'PipeWire:Interface:Client') continue
    const props = object.info?.props || {}
    const pid = positiveNumber(props['application.process.id'] ?? props['pipewire.sec.pid'])
    const clientId = positiveNumber(object.id)
    if (clientId) clients.set(clientId, {
      pid,
      binary: text(props['application.process.binary']),
    })
  }
  const streams = []
  for (const object of objects) {
    if (object?.type !== 'PipeWire:Interface:Node') continue
    const props = object.info?.props || {}
    if (props['media.class'] !== 'Stream/Output/Audio' || object.info?.state === 'error') continue
    if (props['stream.monitor'] === true || props['stream.monitor'] === 'true') continue
    const nodeId = positiveNumber(object.id)
    const serial = positiveNumber(props['object.serial'])
    if (!nodeId || !serial) continue
    const app = text(props['application.name'])
    const binary = text(props['application.process.binary'])
    const nodeName = text(props['node.name'])
    if ([app, binary, nodeName].some(value => DISCORD.test(value) || SPEECH_DISPATCHER.test(value))) continue
    const role = text(props['media.role']).trim().toLowerCase()
    if (FORBIDDEN_ROLES.has(role)) continue
    const clientId = positiveNumber(props['client.id'])
    const client = clients.get(clientId) || null
    const directPid = positiveNumber(props['application.process.id'])
    const pid = directPid || client?.pid || null
    const ownerBinary = binary || client?.binary || ''
    // A roleless name is never enough. The explicit flow is limited to a numeric
    // PipeWire client + process owner whose executable is Firefox (Nightly uses the
    // same firefox binary). Contradictory node/client process identities are rejected.
    if (!clientId || !pid || !FIREFOX_BINARIES.has(binaryName(ownerBinary))) continue
    if (directPid && client?.pid && directPid !== client.pid) continue
    if (binary && client?.binary && binaryName(binary) !== binaryName(client.binary)) continue
    if (pid && owned.has(pid)) continue
    const identity = { clientId, pid, app, binary }
    streams.push({
      nodeId,
      serial,
      ...identity,
      ownerKey: ownerKeyFor(identity),
      nodeName,
      state: text(object.info?.state),
      activity: activityOf(object),
    })
  }
  return streams
}

function failed(session, reason) {
  session.done = true
  session.result = { status: 'failed', reason, transitions: session.transitions.slice() }
  return session.result
}

function beginBinding(raw, { ownPids = [], now = Date.now(), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const baseline = parseBindingStreams(raw, ownPids)
  const candidates = new Map()
  for (const stream of baseline) {
    if (stream.activity === 'running') candidates.set(`${stream.nodeId}/${stream.serial}`, stream)
  }
  return {
    startedAt: now,
    deadline: now + timeoutMs,
    candidates,
    ownPids,
    paused: null,
    pausedSeen: new Set(),
    transitions: [],
    done: false,
    result: null,
  }
}

function observeBinding(session, raw, now = Date.now()) {
  if (session.done) return session.result
  if (now > session.deadline) return failed(session, session.paused ? 'resume-timeout' : 'no-transition')
  const current = parseBindingStreams(raw, session.ownPids || [])
  const byId = new Map(current.map(stream => [stream.nodeId, stream]))

  // Once a pause candidate exists, its identity and ownership are fail-closed.
  if (session.paused) {
    const selected = session.paused.stream
    const same = byId.get(selected.nodeId)
    if (!same || same.serial !== selected.serial) return failed(session, 'source-gone')
    if (same.ownerKey !== selected.ownerKey) return failed(session, 'owner-changed')
  }

  for (const [key, before] of session.candidates) {
    const same = byId.get(before.nodeId)
    if (!same || same.serial !== before.serial || same.ownerKey !== before.ownerKey) continue
    if (same.activity !== 'paused') continue
    if (!session.pausedSeen.has(key)) {
      session.pausedSeen.add(key)
      session.transitions.push({
        nodeId: before.nodeId,
        serial: before.serial,
        from: 'running',
        to: 'paused',
        at: now,
      })
    }
    if (session.pausedSeen.size > 1) return failed(session, 'ambiguous')
    if (!session.paused) session.paused = { stream: before, key }
  }

  if (!session.paused) return { status: 'waiting', phase: 'awaiting-pause', transitions: session.transitions.slice() }
  const selected = session.paused.stream
  const resumed = byId.get(selected.nodeId)
  if (resumed.activity === 'running') {
    session.transitions.push({ nodeId: selected.nodeId, serial: selected.serial, from: 'paused', to: 'running', at: now })
    const binding = Object.freeze({
      nodeId: selected.nodeId,
      serial: selected.serial,
      ownerKey: selected.ownerKey,
      clientId: selected.clientId,
      pid: selected.pid,
      boundAt: now,
      expiresAt: now + BINDING_TTL_MS,
      transitions: Object.freeze(session.transitions.map(item => Object.freeze({ ...item }))),
    })
    issuedBindings.add(binding)
    session.done = true
    session.result = { status: 'bound', binding, transitions: session.transitions.slice() }
    return session.result
  }
  return { status: 'waiting', phase: 'awaiting-resume', transitions: session.transitions.slice() }
}

function consumeBinding(binding, now = Date.now()) {
  if (!binding || typeof binding !== 'object' || !issuedBindings.has(binding)) return null
  issuedBindings.delete(binding)
  if (now > binding.expiresAt) {
    throw Object.assign(new Error('share-audio-binding-expired'), { code: 'binding-expired' })
  }
  return {
    nodeId: binding.nodeId,
    serial: binding.serial,
    ownerKey: binding.ownerKey,
    clientId: binding.clientId,
    pid: binding.pid,
    userBound: true,
    transitions: binding.transitions,
  }
}

function portChannel(props) {
  const explicit = text(props['audio.channel']).toUpperCase()
  if (explicit) return explicit
  const match = /_(FL|FR|MONO|L|R)$/.exec(text(props['port.name']))
  return match ? match[1] : ''
}

// Resolve ports exclusively by their numeric `node.id` ownership. Port names are used
// only to match channels after ownership is established, never to select a node.
function pairNumericPorts(raw, sourceNodeId, captureNodeId) {
  const outputs = []
  const inputs = []
  for (const object of objectsOf(raw)) {
    if (object?.type !== 'PipeWire:Interface:Port') continue
    const props = object.info?.props || {}
    const owner = positiveNumber(props['node.id'])
    const portId = positiveNumber(object.id)
    const serial = positiveNumber(props['object.serial'])
    if (!portId || !serial) continue
    const direction = text(props['port.direction'] || object.info?.direction).toLowerCase()
    const item = { portId, serial, nodeId: owner, channel: portChannel(props) }
    if (owner === sourceNodeId && ['out', 'output'].includes(direction)) outputs.push(item)
    if (owner === captureNodeId && ['in', 'input'].includes(direction)) inputs.push(item)
  }
  const byChannel = new Map()
  for (const input of inputs) {
    if (input.channel && !byChannel.has(input.channel)) byChannel.set(input.channel, input)
  }
  const pairs = []
  for (const output of outputs) {
    const normalized = output.channel === 'L' ? 'FL' : output.channel === 'R' ? 'FR' : output.channel
    if (normalized === 'MONO') {
      for (const channel of ['FL', 'FR']) {
        const input = byChannel.get(channel) || byChannel.get(channel === 'FL' ? 'L' : 'R')
        if (input) pairs.push({ output, input, channel })
      }
      continue
    }
    const input = byChannel.get(normalized)
    if (input) pairs.push({ output, input, channel: normalized })
  }
  if (!pairs.length) throw Object.assign(new Error('share-audio-no-ports'), { code: 'no-ports' })
  return pairs.map(({ output, input, channel }) => ({
    outputPortId: output.portId,
    outputPortSerial: output.serial,
    outputNodeId: output.nodeId,
    inputPortId: input.portId,
    inputPortSerial: input.serial,
    inputNodeId: input.nodeId,
    channel,
  }))
}

function defaultDump() {
  return execFileSync('/usr/bin/pw-dump', [], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

class PipeWireBindingSession {
  constructor(raw, options) {
    this.dump = options.dump
    this.pollIntervalMs = options.pollIntervalMs
    this.onStatus = options.onStatus || (() => {})
    this.state = beginBinding(raw, options)
    this.cancelled = false
  }

  cancel() {
    this.cancelled = true
    if (!this.state.done) failed(this.state, 'cancelled')
  }

  async wait() {
    let phase = ''
    while (!this.cancelled) {
      const result = observeBinding(this.state, await this.dump(), Date.now())
      if (result.status === 'bound') return result.binding
      if (result.status === 'failed') {
        throw Object.assign(new Error(`share-audio-binding-${result.reason}`), {
          code: result.reason,
          transitions: result.transitions,
        })
      }
      if (result.phase && result.phase !== phase) {
        phase = result.phase
        this.onStatus({ phase })
      }
      await new Promise(resolve => setTimeout(resolve, this.pollIntervalMs))
    }
    throw Object.assign(new Error('share-audio-binding-cancelled'), { code: 'cancelled' })
  }
}

class PipeWireUserActionBinder {
  constructor({ dump = defaultDump, ownPids = [], pollIntervalMs = 80, timeoutMs = DEFAULT_TIMEOUT_MS, onStatus } = {}) {
    this.options = { dump, ownPids, pollIntervalMs, timeoutMs, onStatus }
  }

  async begin() {
    // Baseline is ready before wait() returns control to the trusted main caller.
    return new PipeWireBindingSession(await this.options.dump(), this.options)
  }
}

module.exports = {
  PipeWireUserActionBinder,
  activityOf,
  beginBinding,
  observeBinding,
  consumeBinding,
  pairNumericPorts,
  parseBindingStreams,
  BINDING_TTL_MS,
}
