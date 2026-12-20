'use strict'

// Main-process screen-share runtime: one-shot display grant, independent per-source
// audio policy and an opaque, short-lived Firefox user-action grant. The renderer can
// request the binding flow, but can never supply a node, serial, owner, port or bypass
// flag. No recording or capture node exists until video has started and startAudio is
// called explicitly.

const { app, desktopCapturer } = require('electron')
const { randomBytes } = require('node:crypto')
const { createShareSessionPolicy } = require('./share-policy.cjs')
const { createPlatformAudio } = require('./platform-audio.cjs')
const { PipeWireUserActionBinder } = require('./stream-binding.cjs')

const SOURCE_TTL_MS = 120_000
const AUDIO_TTL_MS = 60_000
const MAX_AUDIO_CHOICES = 64

// Electron's documented DesktopCapturerSource.id formats: window:XX:YY (XX is the
// window id/handle, YY is 1 for the current process and 0 otherwise) and screen:ZZ:0.
// Only the trusted main-process source object reaches this parser; the renderer only
// sees opaque tokens.
function parseSourceId(id) {
  if (typeof id !== 'string') return null
  if (/^screen:[0-9]{1,10}:0$/.test(id)) return { kind: 'display' }
  const match = /^window:([1-9][0-9]{0,19}):[01]$/.exec(id)
  if (!match) return null
  try {
    if (BigInt(match[1]) > 0xffffffffffffffffn) return null
  } catch {
    return null
  }
  return { kind: 'window', hwnd: match[1] }
}

function validOwner(row) {
  if (!row || typeof row !== 'object') return null
  const { pid, serial, appKey, app } = row
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff) return null
  if (typeof serial !== 'string' || !/^[1-9][0-9]{0,19}$/.test(serial)) return null
  if (typeof appKey !== 'string' || !/^[a-f0-9]{64}$/.test(appKey)) return null
  if (typeof app !== 'string' || !app.trim() || app.length > 260 ||
    /[\x00-\x1f\x7f\\/:\u202a-\u202e\u2066-\u2069]/u.test(app)) return null
  return { pid, serial, appKey, app }
}

function validBranch(value) {
  if (!value || typeof value !== 'object') return null
  const anchor = validOwner(value.anchor)
  const target = validOwner(value.target)
  if (!anchor || !target || anchor.pid === target.pid || anchor.appKey !== target.appKey) return null
  return { anchor, target }
}

function createShareRuntime({
  window,
  rendererOrigin,
  devUrl = '',
  getCall,
  diagnostics = () => {},
  captureFactory = null,
  binderFactory = options => new PipeWireUserActionBinder(options),
  sourceProvider = null,
  audioAvailability = null,
  audioBackend = null,
  windowOwnerResolver = null,
  windowBranchResolver = null,
}) {
  // Захват звука не расширяет разрешение на захват экрана и не включает системный микс.
  const platformAudio = audioBackend || createPlatformAudio()
  const sourceBound = platformAudio?.sourceBound === true
  const ownerResolver = typeof windowOwnerResolver === 'function'
    ? windowOwnerResolver
    : (typeof platformAudio?.resolveWindowOwner === 'function' ? platformAudio.resolveWindowOwner : null)
  const branchResolver = typeof windowBranchResolver === 'function'
    ? windowBranchResolver
    : (typeof platformAudio?.resolveWindowBranch === 'function' ? platformAudio.resolveWindowBranch : null)
  const audioReady = () => (typeof audioAvailability === 'function' ? audioAvailability() : platformAudio.available())
  const audioUnavailableReason = () =>
    (platformAudio && typeof platformAudio.reason === 'function' ? platformAudio.reason() : null) || 'pipewire-tools-missing'
  const makeCapture = options => captureFactory
    ? new captureFactory(options)
    : platformAudio.createCapture(options)
  const ownPids = () => [
    process.pid,
    ...(typeof app?.getAppMetrics === 'function' ? app.getAppMetrics() : [])
      .map(metric => Number(metric.pid))
      .filter(pid => Number.isFinite(pid) && pid > 0),
  ]
  const policy = createShareSessionPolicy({
    rendererOrigin,
    devUrl,
    trustedWebContentsId: window.webContents.id,
    isWindowVisible: () => !window.isDestroyed() && window.isVisible(),
  })
  let sourceChoices = new Map()
  let audioChoices = new Map()
  let audioChoicesEpoch = 0
  let allGrant = null
  let activeCallId = null
  let capture = null
  let pendingCapture = null
  let captureToken = null
  let bindingSession = null
  let audioBinding = null
  let bindingEpoch = 0
  // The share session and source grant are invalidated on begin/stop, source
  // re-list/selection and each newly authorized display request. Async display
  // resolution captures both epochs and never applies effects to a newer session.
  let shareEpoch = 0
  let sourceGrantEpoch = 0
  // Windows source-bound grant: display → all eligible third-party apps;
  // window → only the verified owner process tree. Kept in main only; raw ids never
  // cross IPC.
  let sourceAudioBinding = null

  function send(channel, payload) {
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return false
    window.webContents.send(channel, payload)
    return true
  }

  function clearAudioChoices() {
    audioChoicesEpoch += 1
    allGrant = null
    audioChoices = new Map()
  }

  function clearSourceBinding() {
    sourceAudioBinding = null
  }

  function clearBinding(notify = false) {
    bindingEpoch += 1
    const session = bindingSession
    const had = Boolean(session || audioBinding)
    bindingSession = null
    audioBinding = null
    if (session) session.cancel()
    if (notify && had) send('share:audio-binding', { phase: 'cancelled' })
  }

  function clearSourceChoices() {
    sourceChoices = new Map()
  }

  function stopPolicy() {
    shareEpoch += 1
    sourceGrantEpoch += 1
    policy.stop()
  }

  async function sources() {
    // The X11 path under a bare Xvfb can occasionally race its first pixel buffer;
    // retrying is a transport detail, not a broader grant.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const found = sourceProvider
          ? await sourceProvider()
          : await desktopCapturer.getSources({
            types: ['screen', 'window'],
            thumbnailSize: { width: 320, height: 180 },
            fetchWindowIcons: false,
          })
        if (found.length) return found
      } catch {
        /* retry */
      }
      await new Promise(resolve => setTimeout(resolve, 350))
    }
    return []
  }

  async function stopAudio() {
    const active = capture
    const pending = pendingCapture
    const had = Boolean(active || pending || captureToken || bindingSession || audioBinding)
    capture = null
    pendingCapture = null
    // Invalidate first: no late chunk, bind completion or start completion can reactivate.
    captureToken = null
    clearBinding(true)
    clearAudioChoices()
    const stopping = [...new Set([active, pending].filter(Boolean))]
    await Promise.all(stopping.map(current => current.stop().catch(() => undefined)))
    if (had) send('share:audio-ended', { reason: 'stopped' })
  }

  async function resolveWindowBinding(hwnd) {
    if (ownerResolver) {
      try {
        const row = validOwner(await ownerResolver(hwnd))
        if (row) return { anchor: row, owner: row }
      } catch { /* legacy whole-root owner refused; only the narrow branch may resolve */ }
    }
    if (branchResolver) {
      try {
        const branch = validBranch(await branchResolver(hwnd))
        if (branch) return { anchor: branch.anchor, owner: branch.target }
      } catch { /* fail closed to video-only */ }
    }
    return null
  }

  const runtime = {
    // Allowed in the picker before video: this performs pw-dump only. Actual capture is
    // still gated by policy.audioAllowed() in startAudio after videoStarted.
    async bindAudio() {
      if (!policy.status().active || capture || pendingCapture) return { ok: false, reason: 'share-not-active' }
      // The pause/resume binder is PipeWire-specific. Platforms without it fail closed
      // with their own reason before any dump command could run.
      if (platformAudio.bindable === false) {
        return { ok: false, reason: audioUnavailableReason() === 'pipewire-tools-missing' ? 'binding-unsupported' : audioUnavailableReason() }
      }
      if (!audioReady()) return { ok: false, reason: audioUnavailableReason() }
      clearBinding()
      const epoch = bindingEpoch
      let session
      try {
        const binder = binderFactory({
          ownPids,
          onStatus: status => {
            if (epoch === bindingEpoch) send('share:audio-binding', status)
          },
        })
        session = await binder.begin()
        if (epoch !== bindingEpoch || !policy.status().active) {
          session.cancel()
          return { ok: false, reason: 'cancelled' }
        }
        bindingSession = session
        send('share:audio-binding', { phase: 'awaiting-pause' })
        const binding = await session.wait()
        if (bindingSession !== session || epoch !== bindingEpoch || !policy.status().active || capture || pendingCapture) {
          return { ok: false, reason: 'cancelled' }
        }
        bindingSession = null
        audioBinding = binding
        diagnostics({ kind: 'share-audio-bound', expiresAt: binding.expiresAt })
        send('share:audio-binding', { phase: 'bound', expiresAt: binding.expiresAt })
        return { ok: true, expiresAt: binding.expiresAt }
      } catch (error) {
        const current = epoch === bindingEpoch
        if (bindingSession === session) bindingSession = null
        const reason = current ? (error?.code || 'binding-failed') : 'cancelled'
        diagnostics({ kind: 'share-audio-bind-failed', reason })
        if (current) send('share:audio-binding', { phase: reason === 'cancelled' ? 'cancelled' : 'failed', reason })
        return { ok: false, reason }
      }
    },

    async cancelAudioBinding() {
      clearBinding(true)
      return true
    },

    async begin(callId, frame) {
      if (!callId || typeof callId !== 'string') return false
      const call = await getCall(callId).catch(() => null)
      if (!call || call.state !== 'active' || call.self_state !== 'joined') {
        diagnostics({ kind: 'share-begin-rejected', reason: 'call-not-active' })
        return false
      }
      await stopAudio()
      clearSourceBinding()
      const begun = policy.begin({
        webContentsId: window.webContents.id,
        isMainFrame: Boolean(frame && frame.parent === null),
        requestingUrl: frame && frame.url,
        securityOrigin: frame && frame.origin,
        callId,
      })
      if (!begun) {
        diagnostics({ kind: 'share-begin-rejected', reason: 'policy' })
        return false
      }
      shareEpoch += 1
      sourceGrantEpoch += 1
      activeCallId = callId
      clearSourceChoices()
      diagnostics({ kind: 'share-begin' })
      return true
    },

    async listSources(frame) {
      if (!policy.status().active) return { sources: [] }
      if (!frame || frame.parent !== null) return { sources: [] }
      clearBinding(true)
      sourceGrantEpoch += 1
      const found = await sources()
      const offered = policy.offerSources(
        window.webContents.id,
        found.map(source => ({ id: source.id, name: source.name })),
      )
      clearSourceChoices()
      const now = Date.now()
      const result = []
      for (let index = 0; index < offered.length; index += 1) {
        const source = found[index]
        const token = offered[index].token
        sourceChoices.set(token, { source, expiresAt: now + SOURCE_TTL_MS })
        result.push({
          token,
          name: offered[index].name,
          kind: source.id.startsWith('screen:') ? 'screen' : 'window',
          thumbnail: source.thumbnail && !source.thumbnail.isEmpty() ? source.thumbnail.toDataURL() : '',
        })
      }
      diagnostics({ kind: 'share-sources', count: result.length })
      return { sources: result }
    },

    selectSource(token) {
      const cached = sourceChoices.get(token)
      if (!cached) return false
      if (cached.expiresAt < Date.now()) {
        sourceChoices.delete(token)
        return false
      }
      const selected = policy.selectSource(window.webContents.id, token)
      if (selected) sourceGrantEpoch += 1
      diagnostics({ kind: 'share-source-selected', ok: selected })
      return selected
    },

    async listAudio() {
      // Listing is allowed in the picker; it never clears an independent Firefox grant.
      if (!policy.status().active) return { available: false, streams: [], reason: 'share-not-active' }
      if (!audioReady()) return { available: false, streams: [], reason: audioUnavailableReason() }
      if (sourceBound) {
        // No independent application selector on Windows: the selected display/window
        // determines audio scope. No raw process identity is exposed.
        clearAudioChoices()
        return { available: true, streams: [], bindable: false, sourceBound: true, reason: null }
      }
      clearAudioChoices()
      const epoch = audioChoicesEpoch
      const listed = await makeCapture({ diagnostics, ownPids }).list()
      if (epoch !== audioChoicesEpoch || !policy.status().active) {
        return { available: false, streams: [], reason: 'cancelled' }
      }
      if (!listed.available) return { available: false, streams: [], reason: listed.reason }
      const now = Date.now()
      const streams = []
      const seen = new Set()
      for (const stream of listed.streams) {
        if (streams.length >= MAX_AUDIO_CHOICES) break
        if (!stream.appKey || seen.has(stream.appKey)) continue
        seen.add(stream.appKey)
        const token = randomBytes(18).toString('base64url')
        const { nodeId, serial, appKey, pid, clientId } = stream
        audioChoices.set(token, { nodeId, serial, appKey, pid, clientId, expiresAt: now + AUDIO_TTL_MS })
        streams.push({ token, label: stream.app || stream.binary || 'Приложение' })
      }
      diagnostics({ kind: 'share-audio-list', count: streams.length })
      allGrant = { token: randomBytes(18).toString('base64url'), expiresAt: now + AUDIO_TTL_MS }
      return { available: true, streams, bindable: platformAudio.bindable === true, allToken: allGrant.token, reason: null }
    },

    async startAudio(request) {
      if (!policy.audioAllowed(window.webContents.id)) return { ok: false, reason: 'share-not-active' }
      if (capture || pendingCapture) return { ok: false, reason: 'already-active' }
      if (!audioReady()) return { ok: false, reason: audioUnavailableReason() }
      const mode = request?.mode
      const tokens = request?.tokens
      if (!['single', 'all', 'source'].includes(mode) || !Array.isArray(tokens) || tokens.length > MAX_AUDIO_CHOICES) {
        return { ok: false, reason: 'bad-selection' }
      }
      async function launchCapture(startOptions) {
        clearAudioChoices()
        const captureId = randomBytes(12).toString('hex')
        captureToken = captureId
        audioBinding = null
        const created = makeCapture({
          diagnostics,
          ownPids,
          isCancelled: () => captureToken !== captureId,
          onChunk: (frame, seq) => {
            if (captureToken !== captureId) return
            send('share:audio-chunk', { seq, sampleRate: 48_000, channels: 2, pcm: new Uint8Array(frame) })
          },
          onEnded: reason => {
            if (captureToken !== captureId) return
            capture = null
            pendingCapture = null
            captureToken = null
            clearBinding()
            clearAudioChoices()
            send('share:audio-ended', { reason })
            diagnostics({ kind: 'share-audio-ended', reason })
          },
        })
        pendingCapture = created
        try {
          const meta = await created.start(startOptions)
          if (captureToken !== captureId || pendingCapture !== created || !policy.audioAllowed(window.webContents.id)) {
            await created.stop().catch(() => undefined)
            if (pendingCapture === created) pendingCapture = null
            return { ok: false, reason: 'cancelled' }
          }
          pendingCapture = null
          capture = created
          return { ok: true, ...meta }
        } catch (error) {
          await created.stop().catch(() => undefined)
          if (captureToken === captureId) captureToken = null
          if (pendingCapture === created) pendingCapture = null
          const reason = captureToken === captureId || error?.code !== 'cancelled'
            ? (error?.code || 'start-failed')
            : 'cancelled'
          diagnostics({ kind: 'share-audio-start-failed', code: reason })
          return { ok: false, reason }
        }
      }
      if (sourceBound) {
        // Renderer can only ask main to start audio for the already-granted source; it
        // cannot choose an application, mode or whole-computer override.
        if (mode !== 'source' || tokens.length !== 0) return { ok: false, reason: 'bad-selection' }
        const binding = sourceAudioBinding
        if (!binding) return { ok: false, reason: 'source-owner-unavailable' }
        if (binding.kind === 'display') {
          return launchCapture({ sources: [], binding: null, liveAll: true, liveApp: null })
        }
        if (binding.kind !== 'window' || !binding.owner || !binding.anchor) {
          return { ok: false, reason: 'source-owner-unavailable' }
        }
        // Revalidate the bound window anchor and branch right before capture. Any loss
        // or change fails closed to video-only; it never widens to other apps.
        const current = await resolveWindowBinding(binding.hwnd)
        if (sourceAudioBinding !== binding || !policy.audioAllowed(window.webContents.id)) {
          return { ok: false, reason: 'cancelled' }
        }
        // A concurrent startAudio for the same grant may have launched while this
        // lookup was pending; never spawn a second helper for one source grant.
        if (capture || pendingCapture) return { ok: false, reason: 'already-active' }
        if (!current || current.owner.pid !== binding.owner.pid || current.owner.serial !== binding.owner.serial ||
          current.owner.appKey !== binding.owner.appKey ||
          current.anchor.pid !== binding.anchor.pid || current.anchor.serial !== binding.anchor.serial ||
          current.anchor.appKey !== binding.anchor.appKey) {
          binding.owner = null
          binding.anchor = null
          diagnostics({ kind: 'share-audio-owner-changed' })
          return { ok: false, reason: 'source-owner-unavailable' }
        }
        binding.owner = current.owner
        binding.anchor = current.anchor
        const ownerTarget = {
          pid: current.owner.pid,
          serial: current.owner.serial,
          appKey: current.owner.appKey,
          app: current.owner.app,
          hwnd: binding.hwnd,
        }
        // Branch path (HWND owner anchor != selected same-executable descendant target)
        // stays main-internal; renderer never receives any identity.
        if (current.anchor.pid !== current.owner.pid) {
          ownerTarget.anchor = {
            pid: current.anchor.pid,
            serial: current.anchor.serial,
            appKey: current.anchor.appKey,
            app: current.anchor.app,
          }
        }
        return launchCapture({
          sources: [],
          binding: null,
          liveAll: false,
          liveApp: current.owner.appKey,
          ownerTarget,
        })
      }
      if (mode === 'source') return { ok: false, reason: 'bad-selection' }
      const bound = mode === 'single' ? audioBinding : null
      // Только отдельный одноразовый токен разрешает захват других приложений.
      const liveAll = mode === 'all'
      const selected = []
      if (liveAll) {
        if (!allGrant || tokens.length !== 1 || tokens[0] !== allGrant.token || allGrant.expiresAt < Date.now()) {
          return { ok: false, reason: 'selection-expired' }
        }
      } else if (bound) {
        if (tokens.length) return { ok: false, reason: 'binding-already-selected' }
      } else {
        if (tokens.length !== 1) return { ok: false, reason: 'bad-selection' }
        const choice = audioChoices.get(tokens[0])
        if (!choice || choice.expiresAt < Date.now()) return { ok: false, reason: 'selection-expired' }
        const { nodeId, serial, appKey, pid, clientId } = choice
        selected.push({ nodeId, serial, appKey, pid, clientId })
      }
      return launchCapture({ sources: selected, binding: bound || null, liveAll, liveApp: selected[0]?.appKey })
    },

    async stopAudio() {
      await stopAudio()
      return true
    },

    async stop() {
      activeCallId = null
      stopPolicy()
      clearSourceChoices()
      await stopAudio()
      clearSourceBinding()
      diagnostics({ kind: 'share-stop' })
      return true
    },

    decideDisplayPermission(details) {
      const allowed = policy.authorizeDisplayPermission({
        webContentsId: window.webContents.id,
        isMainFrame: Boolean(details && details.isMainFrame),
        requestingUrl: details && details.requestingUrl,
        securityOrigin: details && details.securityOrigin,
        mediaTypes: details && details.mediaTypes,
      })
      diagnostics({ kind: 'share-display-permission', allowed, mediaTypes: (details && details.mediaTypes) || [] })
      return allowed
    },

    async handleDisplayRequest(request) {
      const grant = policy.authorizeDisplay({
        webContentsId: window.webContents.id,
        isMainFrame: Boolean(request.frame && request.frame.parent === null),
        requestingUrl: request.frame && request.frame.url,
        securityOrigin: request.securityOrigin,
        userGesture: request.userGesture,
        videoRequested: request.videoRequested,
        audioRequested: request.audioRequested,
      })
      if (!grant) {
        diagnostics({ kind: 'share-display-denied' })
        return null
      }
      // Bind this request to the exact share session, source grant and authorization
      // it came from. A stop/new share/re-list/new selection or a newer request for
      // the same selection invalidates these epochs; stale completions return null
      // without touching the replacement session's choices, binding or policy.
      sourceGrantEpoch += 1
      const grantShareEpoch = shareEpoch
      const grantSourceEpoch = sourceGrantEpoch
      const grantCurrent = () => grantShareEpoch === shareEpoch &&
        grantSourceEpoch === sourceGrantEpoch && policy.status().active
      const cached = sourceChoices.get(grant.token)
      if (!cached || cached.expiresAt < Date.now() || cached.source.id !== grant.sourceId) {
        diagnostics({ kind: 'share-display-source-missing' })
        return null
      }
      let binding = null
      if (sourceBound) {
        const parsed = parseSourceId(cached.source.id)
        if (!parsed) binding = { kind: 'unsupported', owner: null, anchor: null }
        else if (parsed.kind === 'display') binding = { kind: 'display', owner: null, anchor: null }
        else {
          const resolved = await resolveWindowBinding(parsed.hwnd)
          if (!grantCurrent()) {
            diagnostics({ kind: 'share-display-stale' })
            return null
          }
          binding = {
            kind: 'window',
            hwnd: parsed.hwnd,
            owner: resolved ? resolved.owner : null,
            anchor: resolved ? resolved.anchor : null,
          }
        }
      }
      if (!grantCurrent()) {
        diagnostics({ kind: 'share-display-stale' })
        return null
      }
      if (!policy.markDisplayStarted(window.webContents.id, grant.token)) {
        diagnostics({ kind: 'share-display-source-missing' })
        return null
      }
      if (sourceBound) {
        if (binding.kind === 'window' && binding.owner && binding.anchor) {
          // Revalidate ownership/branch around the display authorization boundary: a
          // closed/reused HWND or changed anchor/branch identity fails the grant closed.
          const again = await resolveWindowBinding(binding.hwnd)
          if (!grantCurrent()) {
            if (grantShareEpoch === shareEpoch && grantSourceEpoch === sourceGrantEpoch) {
              // The same grant simply expired while pending; nothing newer to preserve.
              clearSourceChoices()
              clearSourceBinding()
            }
            diagnostics({ kind: 'share-display-stale' })
            return null
          }
          if (!again || again.owner.pid !== binding.owner.pid || again.owner.serial !== binding.owner.serial ||
            again.owner.appKey !== binding.owner.appKey ||
            again.anchor.pid !== binding.anchor.pid || again.anchor.serial !== binding.anchor.serial ||
            again.anchor.appKey !== binding.anchor.appKey) {
            clearSourceChoices()
            clearSourceBinding()
            stopPolicy()
            diagnostics({ kind: 'share-display-owner-changed' })
            return null
          }
          binding.owner = again.owner
          binding.anchor = again.anchor
        }
        sourceAudioBinding = binding
      }
      clearSourceChoices()
      diagnostics({ kind: 'share-display-granted' })
      return cached.source
    },

    status() {
      return {
        ...policy.status(),
        activeCallId,
        audioActive: Boolean(capture),
        audioStarting: Boolean(pendingCapture),
        bindingActive: Boolean(bindingSession || audioBinding),
      }
    },

    dispose() {
      activeCallId = null
      stopPolicy()
      clearSourceChoices()
      captureToken = null
      clearBinding()
      clearAudioChoices()
      clearSourceBinding()
      const stopping = [...new Set([capture, pendingCapture].filter(Boolean))]
      capture = null
      pendingCapture = null
      for (const current of stopping) void current.stop().catch(() => undefined)
    },
  }
  return runtime
}

module.exports = { createShareRuntime, parseSourceId }
