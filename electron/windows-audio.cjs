'use strict'

const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { join } = require('node:path')
const { existsSync } = require('node:fs')
const { release } = require('node:os')
const runFile = promisify(execFile)
const FRAME = 3840 // 20 мс, 48 кГц, стерео, s16le
const unavailable = 'windows-audio-unavailable'
const failure = code => Object.assign(new Error(code), { code })
const helper = process.resourcesPath && join(process.resourcesPath, 'burmalda-audio.exe')
const readyOnWindows = () => process.platform === 'win32' && Number(release().split('.')[2]) >= 20348 && Boolean(helper && existsSync(helper))
const childOptions = { windowsHide: true, shell: false }
const HWND_ARG = /^[1-9][0-9]{0,19}$/
const APP_LABEL = /[\x00-\x1f\x7f\\/:\u202a-\u202e\u2066-\u2069]/u
async function discoverNative(signal) {
  const { stdout } = await runFile(helper, ['list', String(process.pid)], {
    ...childOptions, signal, encoding: 'utf8', timeout: 3500, maxBuffer: 128 * 1024,
  })
  return JSON.parse(stdout)
}
async function resolveOwnerNative(hwnd) {
  const { stdout } = await runFile(helper, ['owner', String(process.pid), hwnd], {
    ...childOptions, encoding: 'utf8', timeout: 2500, maxBuffer: 64 * 1024,
  })
  return JSON.parse(stdout)
}
async function resolveBranchNative(hwnd) {
  const { stdout } = await runFile(helper, ['owner-branch', String(process.pid), hwnd], {
    ...childOptions, encoding: 'utf8', timeout: 2500, maxBuffer: 64 * 1024,
  })
  return JSON.parse(stdout)
}
function launchNative({ pid, serial, appKey }) {
  return spawn(helper, ['capture', String(process.pid), String(pid), serial, appKey], {
    ...childOptions, stdio: ['ignore', 'pipe', 'ignore'],
  })
}
function launchOwnerNative({ pid, serial, appKey, hwnd }) {
  return spawn(helper, ['capture-owner', String(process.pid), String(pid), serial, appKey, hwnd], {
    ...childOptions, stdio: ['ignore', 'pipe', 'ignore'],
  })
}
function launchBranchNative({ target, anchor, hwnd }) {
  return spawn(helper, ['capture-branch', String(process.pid), String(target.pid), target.serial, target.appKey,
    String(anchor.pid), anchor.serial, hwnd], {
    ...childOptions, stdio: ['ignore', 'pipe', 'ignore'],
  })
}

function validRow(row) {
  if (!row || typeof row !== 'object') return null
  const { pid, serial, appKey, app } = row
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return null
  if (typeof serial !== 'string' || !/^[1-9][0-9]{0,19}$/.test(serial)) return null
  if (typeof appKey !== 'string' || !/^[a-f0-9]{64}$/.test(appKey)) return null
  if (typeof app !== 'string' || !app.trim() || app.length > 260 || APP_LABEL.test(app)) return null
  return { pid, serial, appKey, app }
}

// Список приходит от нативного процесса, а не от окна. Пути и PID в интерфейс не передаём.
function checked(rows, own) {
  if (!Array.isArray(rows) || rows.length > 256) throw failure('invalid-list')
  const seen = new Set()
  const entries = []
  for (const raw of rows) {
    const row = validRow(raw)
    if (!row || seen.has(row.pid)) throw failure('invalid-list')
    seen.add(row.pid)
    if (!own.has(row.pid)) entries.push(row)
  }
  return entries
}

function createWindowsAudio({ ready = readyOnWindows, discover = discoverNative, launch = launchNative,
  resolveOwner = resolveOwnerNative, launchOwner = launchOwnerNative,
  resolveBranch = resolveBranchNative, launchBranch = launchBranchNative,
  every = setInterval, cancel = clearInterval, now = () => performance.now() } = {}) {
  function validBranch(value) {
    if (!value || typeof value !== 'object') return null
    const anchor = validRow(value.anchor)
    const target = validRow(value.target)
    if (!anchor || !target || anchor.pid === target.pid || anchor.appKey !== target.appKey) return null
    return { anchor, target }
  }
  async function resolveWindowOwner(hwnd) {
    if (!ready()) throw failure(unavailable)
    if (typeof hwnd !== 'string' || !HWND_ARG.test(hwnd) || BigInt(hwnd) > 0xffffffffffffffffn) {
      throw failure('owner-unavailable')
    }
    try {
      const row = validRow(await resolveOwner(hwnd))
      if (!row) throw failure('owner-unavailable')
      return row
    } catch (error) {
      throw failure(error?.code === unavailable ? unavailable : 'owner-unavailable')
    }
  }
  async function resolveWindowBranch(hwnd) {
    if (!ready()) throw failure(unavailable)
    if (typeof hwnd !== 'string' || !HWND_ARG.test(hwnd) || BigInt(hwnd) > 0xffffffffffffffffn) {
      throw failure('owner-unavailable')
    }
    try {
      const branch = validBranch(await resolveBranch(hwnd))
      if (!branch) throw failure('owner-unavailable')
      return branch
    } catch (error) {
      throw failure(error?.code === unavailable ? unavailable : 'owner-unavailable')
    }
  }

  function createCapture({ ownPids = () => [], isCancelled = () => false, onChunk = () => {}, onEnded = () => {} } = {}) {
    const abort = new AbortController()
    const inactive = () => abort.signal.aborted || isCancelled()
    async function snapshot() {
      if (inactive()) throw failure('cancelled')
      if (!ready()) throw failure(unavailable)
      const rows = await discover(abort.signal)
      if (inactive()) throw failure('cancelled')
      return checked(rows, new Set([process.pid, ...ownPids()]))
    }
    async function list() {
      try {
        const rows = await snapshot()
        const label = row => row.app.trim().normalize('NFKC').toLowerCase()
        const owners = new Map()
        for (const row of rows) {
          const name = label(row)
          if (!owners.has(name)) owners.set(name, row.appKey)
          else if (owners.get(name) !== row.appKey) owners.set(name, null)
        }
        // Две разные программы с одним именем нельзя выбрать однозначно.
        const streams = rows.filter(row => owners.get(label(row)) === row.appKey)
        return { available: true, streams, reason: null }
      }
      catch { return { available: false, streams: [], reason: inactive() ? 'cancelled' : unavailable } }
    }

    const inputs = new Map()
    let started = false, live = false, seq = 0, clock, watcher
    // Wall-clock frame pacing: a slow/jittered timer catches up instead of lowering the
    // sample rate, and an early tick waits for its 20 ms slot instead of injecting silence.
    let startedAt = 0, framesEmitted = 0
    const TICK_MS = 20
    const MAX_CATCHUP_FRAMES = 4
    const keyOf = row => `${row.pid}:${row.serial}:${row.appKey}`
    function drop(input) {
      if (inputs.get(input.key) !== input) return
      inputs.delete(input.key)
      input.buffer = Buffer.alloc(0)
      input.rejectStart?.(failure('cancelled'))
      if (!input.child.killed) input.child.kill()
    }
    async function stop() {
      if (abort.signal.aborted) return
      live = false
      abort.abort()
      if (clock !== undefined) cancel(clock)
      if (watcher !== undefined) cancel(watcher)
      for (const input of inputs.values()) drop(input)
    }
    function failClosed(reason) {
      if (inactive()) return
      const notify = live
      void stop()
      if (notify) onEnded(reason)
    }
    function connect(row) {
      const key = keyOf(row)
      return new Promise((resolve, reject) => {
        const child = launch(row)
        const input = { child, key, buffer: Buffer.alloc(0), ready: false, rejectStart: reject }
        inputs.set(key, input)
        const current = () => inputs.get(key) === input && !inactive()
        const timer = setTimeout(() => lost('startup-timeout'), 5000)
        input.rejectStart = err => { clearTimeout(timer); reject(err) }
        function lost(reason) {
          if (!current()) return
          if (!input.ready) input.rejectStart(failure(reason))
          drop(input)
          if (!live || reason !== 'source-gone') failClosed(reason)
        }
        child.once('error', () => lost('capture-error'))
        child.stdout.once('error', () => lost('capture-error'))
        child.once('exit', code => lost(code === 0 ? 'source-gone' : 'capture-error'))
        child.once('close', code => lost(code === 0 ? 'source-gone' : 'capture-error'))
        child.stdout.on('data', bytes => {
          if (!current()) return
          input.buffer = Buffer.concat([input.buffer, bytes])
          if (!input.ready) {
            if (input.buffer.length < 4) return
            if (input.buffer.readUInt32BE() !== 0x424d4131) return lost('invalid-stream')
            input.buffer = input.buffer.subarray(4)
            clearTimeout(timer)
            input.ready = true
            input.rejectStart = null
            resolve()
          }
          // При задержке не воспроизводим старый звук и не режем стереопару пополам.
          const extra = Math.floor(input.buffer.length / FRAME) - 6
          if (extra > 0) input.buffer = input.buffer.subarray(extra * FRAME)
        })
      })
    }
    function connectOwner(target) {
      const key = `owner:${target.pid}:${target.serial}:${target.appKey}:${target.hwnd}`
      return new Promise((resolve, reject) => {
        const child = launchOwner(target)
        const input = { child, key, buffer: Buffer.alloc(0), ready: false, rejectStart: reject, owner: true }
        inputs.set(key, input)
        const current = () => inputs.get(key) === input && !inactive()
        let settled = false
        const timer = setTimeout(() => lost('startup-timeout'), 5000)
        function settleReject(err) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(err)
        }
        input.rejectStart = settleReject
        function lost(reason) {
          if (!current()) return
          const wasReady = input.ready
          if (!wasReady) settleReject(failure(reason))
          drop(input)
          if (wasReady) failClosed(reason)
        }
        child.once('error', () => lost('capture-error'))
        child.stdout.once('error', () => lost('capture-error'))
        child.once('exit', code => lost(code === 0 && input.ready ? 'source-gone' : 'capture-error'))
        child.once('close', code => lost(code === 0 && input.ready ? 'source-gone' : 'capture-error'))
        child.stdout.on('data', bytes => {
          if (!current()) return
          input.buffer = Buffer.concat([input.buffer, bytes])
          if (!input.ready) {
            if (input.buffer.length < 4) return
            if (input.buffer.readUInt32BE() !== 0x424d4131) return lost('invalid-stream')
            input.buffer = input.buffer.subarray(4)
            clearTimeout(timer)
            input.ready = true
            if (!settled) {
              settled = true
              input.rejectStart = null
              resolve()
            }
          }
          const extra = Math.floor(input.buffer.length / FRAME) - 6
          if (extra > 0) input.buffer = input.buffer.subarray(extra * FRAME)
        })
      })
    }
    function connectBranch({ target, anchor, hwnd }) {
      const key = `branch:${target.pid}:${target.serial}:${target.appKey}:${anchor.pid}:${anchor.serial}:${hwnd}`
      return new Promise((resolve, reject) => {
        const child = launchBranch({ target, anchor, hwnd })
        const input = { child, key, buffer: Buffer.alloc(0), ready: false, rejectStart: reject, branch: true }
        inputs.set(key, input)
        const current = () => inputs.get(key) === input && !inactive()
        let settled = false
        const timer = setTimeout(() => lost('startup-timeout'), 5000)
        function settleReject(err) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(err)
        }
        input.rejectStart = settleReject
        function lost(reason) {
          if (!current()) return
          const wasReady = input.ready
          if (!wasReady) settleReject(failure(reason))
          drop(input) // clears buffered samples and kills the helper
          if (wasReady) failClosed(reason)
        }
        child.once('error', () => lost('capture-error'))
        child.stdout.once('error', () => lost('capture-error'))
        child.once('exit', code => lost(code === 0 && input.ready ? 'source-gone' : 'capture-error'))
        child.once('close', code => lost(code === 0 && input.ready ? 'source-gone' : 'capture-error'))
        child.stdout.on('data', bytes => {
          if (!current()) return
          input.buffer = Buffer.concat([input.buffer, bytes])
          if (!input.ready) {
            if (input.buffer.length < 4) return
            if (input.buffer.readUInt32BE() !== 0x424d4131) return lost('invalid-stream')
            input.buffer = input.buffer.subarray(4)
            clearTimeout(timer)
            input.ready = true
            if (!settled) {
              settled = true
              input.rejectStart = null
              resolve()
            }
          }
          const extra = Math.floor(input.buffer.length / FRAME) - 6
          if (extra > 0) input.buffer = input.buffer.subarray(extra * FRAME)
        })
      })
    }
    function emitFrame() {
      const frames = []
      for (const input of inputs.values()) {
        if (!input.ready || input.buffer.length < FRAME) continue
        frames.push(input.buffer.subarray(0, FRAME))
        input.buffer = input.buffer.subarray(FRAME)
      }
      if (frames.length === 1) return onChunk(frames[0], ++seq)
      const output = Buffer.alloc(FRAME)
      if (frames.length) {
        for (let i = 0; i < FRAME; i += 2) {
          let sum = 0
          for (const frame of frames) sum += frame.readInt16LE(i)
          output.writeInt16LE(Math.min(32767, Math.max(-32768, sum)), i)
        }
      }
      onChunk(output, ++seq)
    }
    function tick() {
      if (inactive()) return void stop()
      if (!live) return
      const dueSlots = Math.round((now() - startedAt) / TICK_MS) - framesEmitted
      if (dueSlots <= 0) return
      let due = dueSlots
      if (due > MAX_CATCHUP_FRAMES) {
        // A long event-loop stall must not build latency or replay stale audio. Skip the
        // stale wall-clock slots and discard the matching oldest buffered frames.
        const skip = due - MAX_CATCHUP_FRAMES
        framesEmitted += skip
        const dropBytes = skip * FRAME
        for (const input of inputs.values()) {
          if (input.buffer.length >= dropBytes) input.buffer = input.buffer.subarray(dropBytes)
          else input.buffer = Buffer.alloc(0)
        }
        due = MAX_CATCHUP_FRAMES
      }
      for (let slot = 0; slot < due; slot += 1) {
        framesEmitted += 1
        emitFrame()
      }
    }
    async function start({sources, binding, liveAll, liveApp, ownerTarget} = {}) {
      if (!ready()) throw failure(unavailable)
      if (started || inactive()) throw failure('cancelled')
      started = true
      if (ownerTarget !== undefined) {
        const hwnd = ownerTarget?.hwnd
        const pid = ownerTarget?.pid
        const serial = ownerTarget?.serial
        const appKey = ownerTarget?.appKey
        const anchor = ownerTarget?.anchor
        const branch = anchor !== undefined
        if (binding || liveAll !== false || !Array.isArray(sources) || sources.length !== 0 ||
          !ownerTarget || typeof ownerTarget !== 'object' ||
          !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff ||
          typeof serial !== 'string' || !/^[1-9][0-9]{0,19}$/.test(serial) ||
          typeof appKey !== 'string' || !/^[a-f0-9]{64}$/.test(appKey) ||
          typeof hwnd !== 'string' || !HWND_ARG.test(hwnd) || BigInt(hwnd) > 0xffffffffffffffffn ||
          (liveApp !== undefined && liveApp !== appKey) ||
          (branch && (!anchor || typeof anchor !== 'object' ||
            !Number.isSafeInteger(anchor.pid) || anchor.pid <= 0 || anchor.pid > 0xffffffff || anchor.pid === pid ||
            typeof anchor.serial !== 'string' || !/^[1-9][0-9]{0,19}$/.test(anchor.serial) ||
            typeof anchor.appKey !== 'string' || anchor.appKey !== appKey ||
            typeof anchor.app !== 'string' || !anchor.app.trim() || anchor.app.length > 260 || APP_LABEL.test(anchor.app)))) {
          await stop()
          throw failure('bad-selection')
        }
        try {
          if (branch) {
            await connectBranch({
              target: { pid, serial, appKey },
              anchor: { pid: anchor.pid, serial: anchor.serial, appKey: anchor.appKey },
              hwnd,
            })
          } else {
            await connectOwner({ pid, serial, appKey, hwnd })
          }
          if (inactive()) throw failure('cancelled')
          live = true
          startedAt = now()
          framesEmitted = 0
          clock = every(tick, 20)
          return { sampleRate: 48000, channels: 2, frameBytes: FRAME, sources: 1 }
        } catch (error) {
          await stop()
          const allowed = ['bad-selection', 'invalid-stream', 'cancelled', 'source-gone', 'capture-error', 'startup-timeout']
          throw failure(allowed.includes(error?.code) ? error.code : 'capture-error')
        }
      }
      if (ownerTarget === undefined && binding && !Array.isArray(sources)) {
        await stop()
        throw failure('bad-selection')
      }
      if (binding || !Array.isArray(sources) || typeof liveAll !== 'boolean' || (liveAll
        ? sources.length !== 0 || liveApp != null
        : sources.length !== 1 || !liveApp || liveApp !== sources[0]?.appKey)) {
        await stop()
        throw failure('bad-selection')
      }
      let discovering = false
      async function reconcile(initial) {
        if (discovering || inactive()) return
        discovering = true
        try {
          const rows = await snapshot()
          if (inactive()) throw failure('cancelled')
          // При первом запуске нужна именно выбранная сессия. Дальше разрешены
          // новые процессы той же программы, но не её однофамильцы в другой папке.
          if (initial && !liveAll && !rows.some(row => keyOf(row) === keyOf(sources[0]))) {
            throw failure('selection-expired')
          }
          const wanted = new Map(rows.filter(r => liveAll || r.appKey === liveApp).map(r => [keyOf(r), r]))
          if (wanted.size > 64) throw failure('source-limit')
          for (const input of inputs.values()) if (!wanted.has(input.key)) drop(input)
          await Promise.all([...wanted].filter(([key]) => !inputs.has(key)).map(([,row]) => connect(row)))
        } finally { discovering = false }
      }
      try {
        await reconcile(true)
        if (inactive()) throw failure('cancelled')
        live = true
        startedAt = now()
        framesEmitted = 0
        clock = every(tick, 20)
        watcher = every(() => reconcile(false).catch(() => failClosed('discovery-failed')), 500)
        return { sampleRate: 48000, channels: 2, frameBytes: FRAME, sources: inputs.size }
      } catch (error) {
        await stop()
        const allowed = ['selection-expired', 'invalid-stream', 'source-limit', 'cancelled', 'source-gone', 'capture-error', 'startup-timeout']
        throw failure(allowed.includes(error?.code) ? error.code : 'discovery-failed')
      }
    }
    return { list, start, stop }
  }
  return Object.freeze({ id: 'windows-process-audio', platform: 'win32', bindable: false,
    sourceBound: true, available: ready,
    reason: () => ready() ? 'binding-unsupported' : unavailable,
    createCapture, resolveWindowOwner, resolveWindowBranch })
}
module.exports = { createWindowsAudio, windowsAudioBackend: createWindowsAudio() }
