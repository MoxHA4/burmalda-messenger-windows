'use strict'

// Burmalda Desktop — Electron main process.
//
// Security boundary:
//   * the renderer never gets Node.js, a generic IPC bridge or a session cookie;
//   * built files are served from the privileged standard scheme app://burmalda;
//   * /api/* is proxied only to one configured backend origin, with a memory-only
//     cookie jar and a fixed desktop Origin;
//   * every other request/navigation is denied and can be logged for verification.
//
// The backend still performs its own Origin/CSRF check. A deployed backend must
// allowlist app://burmalda (BURMALDA_ORIGINS) for the packaged client to work;
// this process never disables that check and never sends a fake web origin.

const { app, BrowserWindow, Menu, ipcMain, protocol, safeStorage, session, clipboard } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const { apiAllowed, apiUpload, fileResponse } = require('./api-policy.cjs')
const { createVoicePermissionPolicy } = require('./permissions.cjs')
const { createShareRuntime } = require('./share-runtime.cjs')
const { createSessionVault } = require('./session-vault.cjs')
const { resolveRuntimeConfig, createNetworkPolicy } = require('./runtime-config.cjs')

const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, 'dist')
// Packaged Windows is locked to the production endpoints; unpackaged Linux keeps the
// verified launcher-driven environment overrides.
const RUNTIME = resolveRuntimeConfig({ platform: process.platform, packaged: app.isPackaged, env: process.env })
const DESKTOP_ORIGIN = RUNTIME.rendererOrigin
const APP_HOST = 'burmalda'
const DEV_URL = RUNTIME.devUrl
const BACKEND = RUNTIME.backend
const DIAGNOSTICS = RUNTIME.diagnostics
const SFU = RUNTIME.sfu
const { isSfuRequest, isAllowedPage, isAllowedRequest, securityHeaders } = createNetworkPolicy({ sfu: SFU, devUrl: DEV_URL })

if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId('nz.uwu.burmalda.desktop')
}

// Local lifetime of the persisted session. The backend cookie is issued for 7 days by
// default; the local copy is clamped again inside the vault and never exceeds it.
function sessionTtlMs() {
  if (RUNTIME.locked) return undefined
  const raw = (process.env.BURMALDA_SESSION_TTL_HOURS || '').trim()
  if (!raw) return undefined
  const hours = Number(raw)
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new Error('BURMALDA_SESSION_TTL_HOURS must be a positive number of hours')
  }
  return hours * 3_600_000
}

let mainWindow = null
let voicePolicy = null
let shareRuntime = null
let testSourceWindow = null
let sessionVault = null
let sessionAccountId = null
let sessionRestoredAtStart = false

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

// Memory-only jar: the renderer never sees it and it is the live source of truth while
// the app runs. The only copy that outlives the process is the encrypted vault record.
const cookies = new Map()

function diagnostics(entry) {
  if (!DIAGNOSTICS) return
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
  fs.appendFile(DIAGNOSTICS, line, { mode: 0o600 }).catch(() => {})
}

// One-way view for the trusted renderer: capability + which account the stored secret
// belongs to. The opaque cookie never crosses IPC and is never logged.
function sessionStatus() {
  if (!sessionVault) {
    return {
      storage: 'unavailable',
      backend: null,
      reason: 'not-ready',
      persisted: false,
      accountId: sessionAccountId,
      restoredAtStart: false,
    }
  }
  const state = sessionVault.status()
  return {
    storage: state.storage,
    backend: state.backend,
    reason: state.reason,
    persisted: state.persisted,
    accountId: state.accountId || sessionAccountId,
    restoredAtStart: sessionRestoredAtStart,
  }
}

function forgetSessionSecret(reason) {
  sessionAccountId = null
  sessionRestoredAtStart = false
  if (!sessionVault) return
  void sessionVault.clear(reason)
}

// Restore must finish before the renderer exists, otherwise the first /auth/me would
// race the vault and report a logout that never happened.
async function restoreSession() {
  try {
    sessionVault = createSessionVault({
      file: path.join(app.getPath('userData'), 'session.vault'),
      backendOrigin: BACKEND,
      safeStorage,
      platform: process.platform,
      ttlMs: sessionTtlMs(),
      diagnostics,
    })
  } catch {
    sessionVault = null
    diagnostics({ kind: 'session-secret', action: 'init', result: 'error' })
    return
  }
  try {
    const restored = await sessionVault.load()
    if (restored) {
      cookies.set('burmalda_session', restored.token)
      sessionAccountId = restored.accountId
      sessionRestoredAtStart = true
      diagnostics({ kind: 'session-secret', action: 'restore', result: 'ok' })
    }
  } catch {
    diagnostics({ kind: 'session-secret', action: 'restore', result: 'error' })
  }
  const state = sessionVault.status()
  if (state.storage !== 'secure') {
    diagnostics({ kind: 'session-secret', action: 'storage', result: state.storage, reason: state.reason })
  }
}

// Fetch/Response forbids a body for these statuses, even an empty Buffer.
const NO_BODY_STATUSES = new Set([204, 205, 304])

function cookieHeader() {
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

// Mirrors the server-issued Max-Age so the local record cannot outlive the cookie.
let sessionCookieMaxAgeMs = null
let sessionCookieIssuedAt = 0

function storeCookies(response) {
  const values = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  for (const header of values) {
    const [pair] = header.split(';')
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    // Only the backend's own opaque session cookie is retained. Anything else
    // (analytics, preference cookies from future server changes) is ignored.
    if (name !== 'burmalda_session') continue
    const expired = /(?:^|;)\s*max-age=0(?:;|$)/i.test(header) || value === ''
    const maxAge = /(?:^|;)\s*max-age=(\d+)\s*(?:;|$)/i.exec(header)
    if (expired) {
      cookies.delete(name)
      sessionCookieMaxAgeMs = null
      forgetSessionSecret('cookie-expired')
      continue
    }
    const previous = cookies.get(name)
    cookies.set(name, value)
    sessionCookieMaxAgeMs = maxAge ? Number(maxAge[1]) * 1000 : null
    sessionCookieIssuedAt = Date.now()
    if (previous !== value) {
      // A brand-new opaque session. The account it belongs to is unknown until the
      // renderer confirms it, and the backend already revoked the previous token, so
      // a record for the old token must not survive this moment.
      sessionAccountId = null
      if (sessionVault) void sessionVault.clear('replaced')
    }
  }
}

async function proxyApi(request) {
  const incoming = new URL(request.url)
  if (!apiAllowed(request.method, incoming.pathname)) {
    diagnostics({ kind: 'api-rejected', method: request.method, path: incoming.pathname })
    return jsonResponse(405, { error: 'Этот запрос не поддерживается.' })
  }
  const file = incoming.pathname.includes('/files/')
  const upload = await apiUpload(request, incoming.pathname)
  if (upload.status) return jsonResponse(upload.status, {
    error: upload.status === 415 ? 'Формат файла не поддерживается.' : 'Запрос слишком большой.',
  })
  const { body } = upload
  const headers = {
    accept: file && request.method === 'GET' ? 'application/octet-stream' : 'application/json',
    origin: DESKTOP_ORIGIN,
    'user-agent': `BurmaldaDesktop/${app.getVersion()}`,
  }
  if (upload.type) headers['content-type'] = upload.type
  const sentSession = cookies.get('burmalda_session')
  if (cookies.size) headers.cookie = cookieHeader()
  const upstream = `${BACKEND}${incoming.pathname}${incoming.search}`
  let response
  try {
    response = await fetch(upstream, {
      method: request.method,
      headers,
      body,
      redirect: 'error',
      signal: file ? AbortSignal.any([request.signal, AbortSignal.timeout(300_000)]) : AbortSignal.timeout(15_000),
    })
  } catch {
    diagnostics({ kind: 'api-error', method: request.method, path: incoming.pathname })
    return jsonResponse(502, { error: 'Нет связи с сервером. Проверьте подключение и повторите.' })
  }
  storeCookies(response)
  // A stale request from an old session must not erase a newer session cookie.
  if (response.status === 401 && cookies.get('burmalda_session') === sentSession) {
    cookies.clear()
    sessionCookieMaxAgeMs = null
    forgetSessionSecret('unauthorized')
  }
  diagnostics({ kind: 'api', method: request.method, path: incoming.pathname, status: response.status })
  let payload = null
  if (!NO_BODY_STATUSES.has(response.status)) {
    try {
      payload = file && request.method === 'GET'
        ? await fileResponse(response)
        : Buffer.from(await response.arrayBuffer())
    } catch {
      return jsonResponse(502, { error: 'Не удалось получить ответ сервера.' })
    }
  }
  const responseHeaders = {
    'content-type': response.headers.get('content-type') || 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }
  return new Response(payload, { status: response.status, headers: responseHeaders })
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

// Read-only active-call check for the share runtime. It reuses the same memory-only
// cookie jar as the renderer proxy and never returns anything to the renderer.
async function activeCall(callId) {
  if (!/^[0-9a-f-]{36}$/i.test(callId)) return null
  const headers = { accept: 'application/json', origin: DESKTOP_ORIGIN }
  if (cookies.size) headers.cookie = cookieHeader()
  try {
    const response = await fetch(`${BACKEND}/api/calls/${callId}`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return null
    const body = await response.json()
    return body && body.call ? body.call : null
  } catch {
    return null
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
}

async function serveStatic(pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const target = path.resolve(DIST, relative)
  if (target !== DIST && !target.startsWith(DIST + path.sep)) {
    return new Response('Not found', { status: 404 })
  }
  try {
    const data = await fs.readFile(target)
    return new Response(data, {
      status: 200,
      headers: securityHeaders(MIME[path.extname(target).toLowerCase()] || 'application/octet-stream'),
    })
  } catch {
    return new Response('Not found', { status: 404 })
  }
}

async function handleAppRequest(request) {
  const url = new URL(request.url)
  if (url.host !== APP_HOST) return new Response('Not found', { status: 404 })
  if (url.pathname.startsWith('/api/')) return proxyApi(request)
  if (url.pathname === '/api') return new Response('Not found', { status: 404 })
  return serveStatic(url.pathname)
}

function configureSession(browserSession) {
  // Default deny. Only an explicit, one-shot microphone authorization issued by the
  // trusted main-frame renderer can turn into a getUserMedia grant. Camera,
  // unknown origins/frames, other webContents and hidden windows fail. Screen capture
  // uses Chromium's separate display-capture capability and the share session policy;
  // it is never authorized by a microphone/camera grant or empty mediaTypes.
  browserSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permission === 'display-capture') {
      const allowed = Boolean(shareRuntime?.decideDisplayPermission({
        requestingUrl: details.requestingUrl,
        securityOrigin: details.securityOrigin,
        isMainFrame: details.isMainFrame,
        mediaTypes: details.mediaTypes,
      }))
      callback(allowed)
      return
    }
    if (permission !== 'media') {
      diagnostics({ kind: 'permission-denied', permission })
      callback(false)
      return
    }
    const allowed = Boolean(voicePolicy?.decideMediaRequest({
      requestingUrl: details.requestingUrl,
      securityOrigin: details.securityOrigin,
      isMainFrame: details.isMainFrame,
      mediaTypes: details.mediaTypes,
      webContentsId: webContents.id,
    }))
    diagnostics({ kind: 'media-permission', allowed, mediaTypes: details.mediaTypes || [] })
    callback(allowed)
  })
  browserSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (permission === 'display-capture') return false
    if (permission !== 'media') return false
    return Boolean(voicePolicy?.decideMediaCheck({
      requestingUrl: details.requestingUrl || requestingOrigin,
      securityOrigin: details.securityOrigin || requestingOrigin,
      isMainFrame: details.isMainFrame,
      mediaType: details.mediaType,
      webContentsId: webContents?.id ?? -1,
    }))
  })
  if (typeof browserSession.setDisplayMediaRequestHandler === 'function') {
    browserSession.setDisplayMediaRequestHandler(async (request, callback) => {
      if (!shareRuntime) {
        diagnostics({ kind: 'share-display-denied' })
        callback(null)
        return
      }
      try {
        const source = await shareRuntime.handleDisplayRequest(request)
        callback(source ? { video: source } : null)
      } catch {
        diagnostics({ kind: 'share-display-error' })
        callback(null)
      }
    })
  }
  browserSession.setDevicePermissionHandler(() => false)
  browserSession.webRequest.onBeforeRequest((details, callback) => {
    if (isAllowedRequest(details.url)) {
      if (isSfuRequest(details.url)) {
        diagnostics({ kind: 'sfu', method: details.method, path: new URL(details.url).pathname })
      }
      callback({ cancel: false })
      return
    }
    diagnostics({ kind: 'request-blocked', url: details.url.split('?')[0] })
    callback({ cancel: true })
  })
}

function trustedMainFrame(event) {
  const expectedOrigin = DEV_URL || DESKTOP_ORIGIN
  if (!event.senderFrame || event.senderFrame.origin !== expectedOrigin) return false
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false
  return event.senderFrame === event.sender.mainFrame
}

function createWindow() {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    backgroundColor: '#050407',
    title: 'Burmalda Desktop',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      backgroundThrottling: false,
    },
  })
  win.removeMenu()
  mainWindow = win
  voicePolicy = createVoicePermissionPolicy({
    rendererOrigin: DESKTOP_ORIGIN,
    devUrl: DEV_URL,
    trustedWebContentsId: win.webContents.id,
    isWindowVisible: () => !win.isDestroyed() && win.isVisible(),
  })
  shareRuntime = createShareRuntime({
    window: win,
    rendererOrigin: DESKTOP_ORIGIN,
    devUrl: DEV_URL,
    getCall: activeCall,
    diagnostics,
  })
  if (typeof win.on === 'function') {
    win.on('closed', () => {
      if (mainWindow === win) mainWindow = null
      if (voicePolicy) voicePolicy.revoke()
      if (shareRuntime) shareRuntime.dispose()
      shareRuntime = null
      if (testSourceWindow && !testSourceWindow.isDestroyed()) testSourceWindow.destroy()
      testSourceWindow = null
    })
  }
  win.webContents.setWindowOpenHandler(({ url }) => {
    diagnostics({ kind: 'window-open-blocked', url: url.split('?')[0] })
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedPage(url)) {
      event.preventDefault()
      diagnostics({ kind: 'navigation-blocked', url: url.split('?')[0] })
    }
  })
  win.webContents.on('will-redirect', (event, url) => {
    if (!isAllowedPage(url)) {
      event.preventDefault()
      diagnostics({ kind: 'redirect-blocked', url: url.split('?')[0] })
    }
  })
  win.webContents.on('will-attach-webview', event => event.preventDefault())
  win.once('ready-to-show', () => win.show())
  win.loadURL(DEV_URL || `${DESKTOP_ORIGIN}/index.html`)
  return win
}

// Explicit test-only owned video source. It is created only when the harness sets
// BURMALDA_SHARE_TEST_WINDOW=1, lives on the isolated Xvfb display and exists to prove
// that decoded browser frames are moving. It is not a production picker and never loads
// remote content.
function createTestSourceWindow() {
  if (!RUNTIME.testSourceWindow || testSourceWindow) return
  const win = new BrowserWindow({
    width: 1024,
    height: 640,
    x: 0,
    y: 0,
    frame: false,
    show: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  })
  testSourceWindow = win
  win.on('closed', () => { if (testSourceWindow === win) testSourceWindow = null })
  // Test-only owned source. Served from the same app:// origin and existing CSP so
  // the app allowlist does not have to admit an arbitrary data: URL. The window has
  // no preload and no IPC bridge; the page only draws an animated canvas.
  void win.loadURL(`${DESKTOP_ORIGIN}/test/share-source.html`)
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null)
  configureSession(session.defaultSession)
  protocol.handle('app', handleAppRequest)
  // Restore the encrypted cookie before the first renderer request can race it.
  await restoreSession()
  ipcMain.handle('desktop:paste-image', async event => {
    const allowed = () => trustedMainFrame(event) && mainWindow.isFocused() && mainWindow.isVisible() && cookies.has('burmalda_session')
    if (!allowed()) return null
    for (const item of await clipboard.read()) {
      if (!item.types.includes('image/png')) continue
      const png = await item.getType('image/png')
      if (png.size > 16 * 1024 * 1024) return { tooLarge: true }
      const bytes = await png.arrayBuffer()
      return allowed() ? { bytes } : null
    }
    return null
  })
  ipcMain.handle('desktop:info', event => {
    const expectedOrigin = DEV_URL || DESKTOP_ORIGIN
    if (!event.senderFrame || event.senderFrame.origin !== expectedOrigin) {
      throw new Error('IPC origin rejected')
    }
    return {
      appVersion: app.getVersion(),
      platform: process.platform,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      packaged: app.isPackaged,
      backendOrigin: DEV_URL ? 'vite-dev-proxy' : BACKEND,
      rendererOrigin: DEV_URL || DESKTOP_ORIGIN,
      voice: {
        available: Boolean(SFU),
        sfuUrl: SFU ? SFU.url : null,
      },
    }
  })
  ipcMain.handle('desktop:mic-authorize', event => {
    if (!trustedMainFrame(event)) throw new Error('Microphone authorization origin rejected')
    return Boolean(voicePolicy?.authorize(event.senderFrame ? event.sender.id : -1))
  })
  ipcMain.handle('desktop:mic-revoke', event => {
    if (!trustedMainFrame(event)) throw new Error('Microphone revocation origin rejected')
    voicePolicy?.revoke()
    return true
  })
  // Session persistence control plane. No method returns or accepts the cookie; the
  // renderer only learns whether a secret is stored and which account it belongs to.
  ipcMain.handle('desktop:session-status', event => {
    if (!event.senderFrame || event.senderFrame.origin !== (DEV_URL || DESKTOP_ORIGIN)) {
      throw new Error('Session status origin rejected')
    }
    return sessionStatus()
  })
  ipcMain.handle('desktop:session-bind', async (event, accountId) => {
    if (!trustedMainFrame(event)) throw new Error('Session binding origin rejected')
    if (typeof accountId !== 'string' || !/^[0-9a-f-]{36}$/i.test(accountId)) {
      return { ...sessionStatus(), ok: false, persisted: false, reason: 'bad-account' }
    }
    const token = cookies.get('burmalda_session')
    if (typeof token !== 'string' || !token) {
      return { ...sessionStatus(), ok: false, persisted: false, reason: 'no-session' }
    }
    sessionAccountId = accountId
    if (!sessionVault) return { ...sessionStatus(), ok: false, persisted: false, reason: 'unavailable' }
    const maxAgeMs = sessionCookieMaxAgeMs
      ? sessionCookieMaxAgeMs - Math.max(0, Date.now() - sessionCookieIssuedAt)
      : undefined
    const result = await sessionVault.save({ token, accountId, maxAgeMs })
    return { ...sessionStatus(), ...result }
  })
  ipcMain.handle('desktop:session-forget', event => {
    if (!trustedMainFrame(event)) throw new Error('Session forget origin rejected')
    // Drops the at-rest copy only; the in-memory cookie stays usable for the explicit
    // logout request, so a network failure can still be retried.
    sessionAccountId = null
    return sessionVault ? sessionVault.clear('forget') : { ok: false, persisted: false }
  })
  ipcMain.handle('desktop:session-clear', event => {
    if (!trustedMainFrame(event)) throw new Error('Session clear origin rejected')
    // Session is gone (401, account switch, expiry): drop the jar and the record.
    cookies.clear()
    sessionCookieMaxAgeMs = null
    sessionAccountId = null
    sessionRestoredAtStart = false
    return sessionVault ? sessionVault.clear('clear') : { ok: false, persisted: false }
  })
  // Screen-share control plane: every method re-checks the trusted visible main frame.
  // Tokens are opaque, one-shot selections; no source title or application label is logged.
  ipcMain.handle('desktop:share-begin', async (event, callId) => {
    if (!trustedMainFrame(event) || !shareRuntime) return false
    return shareRuntime.begin(callId, event.senderFrame)
  })
  ipcMain.handle('desktop:share-sources', async event => {
    if (!trustedMainFrame(event) || !shareRuntime) return { sources: [] }
    return shareRuntime.listSources(event.senderFrame)
  })
  ipcMain.handle('desktop:share-select-source', (event, token) => {
    if (!trustedMainFrame(event) || !shareRuntime) return false
    return shareRuntime.selectSource(token)
  })
  ipcMain.handle('desktop:share-stop', async event => {
    if (!trustedMainFrame(event) || !shareRuntime) return false
    return shareRuntime.stop()
  })
  ipcMain.handle('desktop:share-audio-list', async event => {
    if (!trustedMainFrame(event) || !shareRuntime) return { available: false, streams: [], reason: 'denied' }
    return shareRuntime.listAudio()
  })
  ipcMain.handle('desktop:share-audio-bind', async event => {
    if (!trustedMainFrame(event) || !shareRuntime) return { ok: false, reason: 'denied' }
    return shareRuntime.bindAudio()
  })
  ipcMain.handle('desktop:share-audio-bind-cancel', async event => {
    if (!trustedMainFrame(event) || !shareRuntime) return false
    return shareRuntime.cancelAudioBinding()
  })
  ipcMain.handle('desktop:share-audio-start', async (event, request) => {
    if (!trustedMainFrame(event) || !shareRuntime) return { ok: false, reason: 'denied' }
    const keys = request && typeof request === 'object' ? Object.keys(request) : []
    if (!['single', 'all', 'source'].includes(request?.mode) || !Array.isArray(request?.tokens)
      || request.tokens.length > 64 || keys.some(key => !['mode', 'tokens'].includes(key))
      || request.tokens.some(token => typeof token !== 'string' || token.length < 1 || token.length > 160)) {
      return { ok: false, reason: 'bad-selection' }
    }
    return shareRuntime.startAudio({ mode: request.mode, tokens: request.tokens })
  })
  ipcMain.handle('desktop:share-audio-stop', async event => {
    if (!trustedMainFrame(event) || !shareRuntime) return false
    return shareRuntime.stopAudio()
  })
  createWindow()
  setTimeout(createTestSourceWindow, 600)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', () => {
  if (shareRuntime) shareRuntime.dispose()
  shareRuntime = null
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

process.on('uncaughtException', error => {
  // Do not print request bodies, headers, credentials or key material.
  console.error('[main] uncaught exception:', error instanceof Error ? error.message : 'unknown')
})
