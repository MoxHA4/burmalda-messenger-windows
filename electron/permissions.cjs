'use strict'

// Voice permission policy for the Electron main process.
//
// Defaults are deny. A microphone request is allowed only when all of the following hold:
//   * it comes from the trusted main-frame renderer origin (app://burmalda or the Vite dev origin);
//   * it belongs to the trusted BrowserWindow webContents and that window is visible;
//   * it is audio-only (no camera, no audio+video);
//   * a short-lived one-shot grant was issued after an explicit call/join/mic UI action.
// The grant is consumed by the request and can be revoked on call teardown. Camera,
// display capture, unknown origins/frames, other webContents and hidden windows are denied.

const GRANT_TTL_MS = 30_000

function originKey(value) {
  if (!value || typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'app:' && url.host === 'burmalda') return 'app://burmalda'
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin
  } catch {
    // securityOrigin can be a bare origin string; fall through to the comparisons below.
  }
  if (value === 'app://burmalda') return value
  return value
}

function createVoicePermissionPolicy({
  rendererOrigin,
  devUrl = '',
  trustedWebContentsId = null,
  isWindowVisible = () => true,
  now = Date.now,
} = {}) {
  const rendererKey = originKey(rendererOrigin)
  const devKey = devUrl ? originKey(devUrl) : ''
  let grant = null

  function originAllowed(value) {
    const key = originKey(value)
    if (!key) return false
    if (key === rendererKey) return true
    if (devKey && key === devKey) return true
    return false
  }

  function trusted(id) {
    return trustedWebContentsId === null || id === trustedWebContentsId
  }

  function liveGrant(id) {
    if (!grant) return false
    if (now() >= grant.expiresAt) {
      grant = null
      return false
    }
    if (!trusted(id)) return false
    return true
  }

  function baseAllowed({ webContentsId, isMainFrame, requestingUrl, securityOrigin }) {
    if (!isMainFrame) return false
    if (!trusted(webContentsId)) return false
    if (!isWindowVisible()) return false
    if (!originAllowed(requestingUrl)) return false
    if (securityOrigin && !originAllowed(securityOrigin)) return false
    return true
  }

  return {
    authorize(webContentsId) {
      if (!trusted(webContentsId) || !isWindowVisible()) return false
      grant = { expiresAt: now() + GRANT_TTL_MS, webContentsId }
      return true
    },
    revoke() {
      grant = null
    },
    decideMediaRequest(details) {
      if (!baseAllowed(details)) return false
      const types = details.mediaTypes || []
      if (types.length !== 1 || types[0] !== 'audio') return false
      if (!liveGrant(details.webContentsId)) return false
      grant = null
      return true
    },
    decideMediaCheck(details) {
      if (!baseAllowed(details)) return false
      if (details.mediaType !== 'audio') return false
      return liveGrant(details.webContentsId)
    },
    decideDisplayCapture() {
      return false
    },
  }
}

module.exports = { createVoicePermissionPolicy, GRANT_TTL_MS }
