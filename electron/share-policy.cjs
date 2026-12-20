'use strict'

// Screen-share session policy for the Electron main process.
//
// Defaults are deny. A display request is answered only when all of the following hold:
//   * the trusted visible main frame began a share for an active direct call;
//   * the renderer was shown a fresh list of sources and selected exactly one;
//   * the getDisplayMedia request carries a real user gesture, asks for video only,
//     comes from the trusted main frame/window, and has not been used before.
// Selected-application audio is allowed only after that video capture actually started.
// Stopping the share invalidates both the session and every outstanding source token.
// No source title, application name or PCM is stored or logged by this module.

const crypto = require('node:crypto')

const DEFAULT_SESSION_TTL_MS = 120_000
// The display permission must be requested immediately after the source selection.
// A short one-shot arm keeps the ordinary renderer from holding a reusable
// display-capture grant while the share is otherwise idle.
const DISPLAY_PERMISSION_TTL_MS = 5_000
const MAX_SOURCES = 64
const CALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function originKey(value) {
  if (!value || typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'app:' && url.host === 'burmalda') return 'app://burmalda'
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
  } catch {
    // securityOrigin can be a bare origin string.
  }
  if (value === 'app://burmalda') return value
  return value
}

function createShareSessionPolicy({
  rendererOrigin,
  devUrl = '',
  trustedWebContentsId = null,
  isWindowVisible = () => true,
  now = Date.now,
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
} = {}) {
  const rendererKey = originKey(rendererOrigin)
  const devKey = devUrl ? originKey(devUrl) : ''
  let session = null
  let tokens = new Map()

  function originAllowed(value) {
    const key = originKey(value)
    if (!key) return false
    return key === rendererKey || (devKey && key === devKey)
  }

  function trusted(id) {
    return trustedWebContentsId === null || id === trustedWebContentsId
  }

  function active() {
    if (!session) return false
    if (now() >= session.expiresAt) {
      clear()
      return false
    }
    return true
  }

  function trustedFrame({ webContentsId, isMainFrame, requestingUrl, securityOrigin }) {
    if (!isMainFrame) return false
    if (!trusted(webContentsId)) return false
    if (!isWindowVisible()) return false
    if (!originAllowed(requestingUrl)) return false
    if (securityOrigin && !originAllowed(securityOrigin)) return false
    return true
  }

  function clear() {
    session = null
    tokens = new Map()
  }

  return {
    begin(details) {
      if (!trustedFrame(details)) return false
      if (typeof details.callId !== 'string' || !CALL_ID.test(details.callId)) return false
      session = {
        callId: details.callId,
        expiresAt: now() + sessionTtlMs,
        videoStarted: false,
        selectedToken: null,
        displayArmedUntil: 0,
      }
      tokens = new Map()
      return true
    },
    offerSources(webContentsId, sources) {
      if (!active() || !trusted(webContentsId)) return []
      if (!Array.isArray(sources)) return []
      session.expiresAt = now() + sessionTtlMs
      tokens = new Map()
      const offered = []
      for (const source of sources.slice(0, MAX_SOURCES)) {
        if (!source || typeof source.id !== 'string' || !source.id) continue
        const token = crypto.randomBytes(18).toString('base64url')
        tokens.set(token, source.id)
        offered.push({ token, name: typeof source.name === 'string' ? source.name : '' })
      }
      return offered
    },
    selectSource(webContentsId, token) {
      if (!active() || !trusted(webContentsId)) return false
      if (typeof token !== 'string' || !tokens.has(token)) return false
      session.selectedToken = token
      session.expiresAt = now() + sessionTtlMs
      session.displayArmedUntil = now() + DISPLAY_PERMISSION_TTL_MS
      return true
    },
    // Approval for the Chromium display-capture permission, separate from the
    // microphone/camera "media" permission. Electron 45+ surfaces getDisplayMedia
    // (and the legacy chromeMediaSource desktop path) here, so the ordinary
    // renderer never needs a generic empty-mediaTypes grant. The arm is consumed
    // by the first request and never outlives the explicit selection by more than
    // DISPLAY_PERMISSION_TTL_MS.
    authorizeDisplayPermission(details) {
      if (!active()) return false
      if (!trustedFrame(details)) return false
      if (!session.selectedToken || !tokens.has(session.selectedToken)) return false
      if (now() >= (session.displayArmedUntil || 0)) return false
      const types = Array.isArray(details.mediaTypes) ? details.mediaTypes : []
      if (types.length !== 1 || types[0] !== 'video') return false
      session.displayArmedUntil = 0
      return true
    },
    authorizeDisplay(details) {
      if (!active()) return null
      if (!trustedFrame(details)) return null
      if (details.userGesture !== true) return null
      if (details.videoRequested !== true) return null
      if (details.audioRequested !== false) return null
      if (!session.selectedToken || !tokens.has(session.selectedToken)) return null
      const sourceId = tokens.get(session.selectedToken)
      // Invalid attempts above leave the pending choice intact. The runtime marks
      // the capture as started only after it has resolved the exact cached source.
      return { sourceId, token: session.selectedToken }
    },
    markDisplayStarted(webContentsId, token) {
      if (!active() || !trusted(webContentsId)) return false
      if (!session.selectedToken || session.selectedToken !== token) return false
      // One-shot: the token map dies with the first successful capture.
      session.videoStarted = true
      session.selectedToken = null
      session.displayArmedUntil = 0
      tokens = new Map()
      return true
    },
    audioAllowed(webContentsId) {
      if (!active() || !trusted(webContentsId)) return false
      return session.videoStarted === true
    },
    stop() {
      clear()
    },
    status() {
      const isActive = active()
      return {
        active: isActive,
        videoStarted: Boolean(isActive && session.videoStarted),
        hasSelection: Boolean(isActive && session.selectedToken),
      }
    },
  }
}

module.exports = { createShareSessionPolicy, DEFAULT_SESSION_TTL_MS }
