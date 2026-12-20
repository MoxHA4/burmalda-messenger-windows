'use strict'

// Locked runtime defaults and origin policy for Burmalda Desktop.
//
// The verified Linux entry point is unpackaged (`electron <app-dir>`) and receives its
// backend/SFU/dev URL from the launcher environment. A packaged Windows build has no
// launcher, so its production endpoints are compiled in and environment overrides are
// ignored. Keeping both in one pure module makes the Windows branch testable on Linux.

const PRODUCTION_BACKEND_ORIGIN = 'https://burmalda.uwu.nz:9443'
const PRODUCTION_SFU_URL = 'wss://burmalda.uwu.nz:9443/burmalda-livekit'
const DESKTOP_ORIGIN = 'app://burmalda'

function parseBackendOrigin(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('BURMALDA_BACKEND_URL is not a valid URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Backend must use http(s)')
  if (url.username || url.password) throw new Error('Backend URL must not contain credentials')
  // The API lives at the origin root. A path would make the proxy an arbitrary
  // upstream router, so it is rejected instead of silently ignored.
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('BURMALDA_BACKEND_URL must be an origin without path/query')
  }
  return url.origin
}

// Explicit, narrow SFU destination. Unset means voice is unavailable. Cleartext ws is
// accepted only on loopback.
function parseSfu(raw) {
  const value = String(raw || '').trim()
  if (!value) return null
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('BURMALDA_SFU_URL is not a valid URL')
  }
  if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('BURMALDA_SFU_URL must be ws(s)')
  if (url.username || url.password) throw new Error('BURMALDA_SFU_URL must not contain credentials')
  if (url.search || url.hash) throw new Error('BURMALDA_SFU_URL must not contain query/hash')
  if (url.protocol === 'ws:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Unencrypted SFU must be loopback-only')
  }
  const prefix = url.pathname.replace(/\/+$/, '')
  return { url: url.toString(), origin: url.origin, protocol: url.protocol, prefix }
}

function resolveRuntimeConfig({ platform = process.platform, packaged = false, env = process.env } = {}) {
  const source = env || {}
  if (platform === 'win32' && packaged === true) {
    return {
      locked: true,
      rendererOrigin: DESKTOP_ORIGIN,
      backend: PRODUCTION_BACKEND_ORIGIN,
      sfu: parseSfu(PRODUCTION_SFU_URL),
      devUrl: '',
      diagnostics: '',
      testSourceWindow: false,
    }
  }
  return {
    locked: false,
    rendererOrigin: DESKTOP_ORIGIN,
    backend: parseBackendOrigin(source.BURMALDA_BACKEND_URL || 'https://burmalda.uwu.nz'),
    sfu: parseSfu(source.BURMALDA_SFU_URL || ''),
    devUrl: source.BURMALDA_RENDERER_URL || '',
    diagnostics: source.BURMALDA_DIAGNOSTICS_LOG || '',
    testSourceWindow: source.BURMALDA_SHARE_TEST_WINDOW === '1',
  }
}

function createNetworkPolicy({ sfu = null, devUrl = '' } = {}) {
  const SFU_HTTP_ORIGIN = sfu ? sfu.origin.replace(/^ws/, 'http') : null
  const SFU_WS_ORIGIN = sfu ? sfu.origin.replace(/^http/, 'ws') : null

  function isSfuRequest(raw) {
    if (!sfu) return false
    let url
    try {
      url = new URL(raw)
    } catch {
      return false
    }
    if (url.origin !== sfu.origin) return false
    const pathname = url.pathname
    if (url.protocol === 'ws:' || url.protocol === 'wss:') {
      return pathname === `${sfu.prefix}/rtc` || pathname.startsWith(`${sfu.prefix}/rtc/`)
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return pathname.startsWith(`${sfu.prefix}/rtc/`)
    }
    return false
  }

  function isAllowedPage(url) {
    if (url.startsWith(`${DESKTOP_ORIGIN}/`) || url === DESKTOP_ORIGIN) return true
    if (devUrl && (url.startsWith(`${devUrl}/`) || url === devUrl)) return true
    return false
  }

  function isAllowedRequest(url) {
    if (url.startsWith(`${DESKTOP_ORIGIN}/`) || url === DESKTOP_ORIGIN) return true
    if (devUrl && (url.startsWith(`${devUrl}/`) || url === `${devUrl}/`)) return true
    if (devUrl && (url.startsWith('ws://127.0.0.1:5173/') || url.startsWith('ws://localhost:5173/'))) return true
    if (url.startsWith('devtools://')) return true
    if (isSfuRequest(url)) return true
    return false
  }

  function securityHeaders(contentType) {
    const connect = ["'self'"]
    if (SFU_HTTP_ORIGIN) connect.push(SFU_HTTP_ORIGIN)
    if (SFU_WS_ORIGIN) connect.push(SFU_WS_ORIGIN)
    return {
      'content-type': contentType,
      'content-security-policy':
        `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src ${connect.join(' ')}; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    }
  }

  return { isSfuRequest, isAllowedPage, isAllowedRequest, securityHeaders }
}

module.exports = {
  DESKTOP_ORIGIN,
  PRODUCTION_BACKEND_ORIGIN,
  PRODUCTION_SFU_URL,
  createNetworkPolicy,
  parseBackendOrigin,
  parseSfu,
  resolveRuntimeConfig,
}
