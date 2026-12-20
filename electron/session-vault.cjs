'use strict'

// Persistent session secret for Burmalda Desktop.
//
// The backend session cookie is the only credential this process ever holds. The cookie
// jar is intentionally memory-only, so a full app close used to drop the session: the
// next /auth/me answered 401 and the renderer wiped its non-extractable key cache. This
// module keeps exactly one opaque cookie across restarts, encrypted by the operating
// system secret store through Electron safeStorage, bound to one backend origin and one
// account id, with a hard TTL.
//
// Rules:
//   * the account password is never stored or derived here;
//   * the cookie is never written in plaintext, never logged and never exposed to IPC;
//   * Linux without a real Secret Service/Wallet (`basic_text`) is refused, so a weak
//     hard-coded Chromium key can never protect the session;
//   * Windows relies on Electron safeStorage's DPAPI protection; its Linux-only
//     selected-backend probe is never consulted there;
//   * any unreadable, foreign, expired or insecure record fails closed and is removed;
//   * writes are serialized and atomic (0600, tmp + fsync + rename).

const fsp = require('node:fs/promises')
const path = require('node:path')

const COOKIE_NAME = 'burmalda_session'
const VERSION = 1
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000
const MIN_TTL_MS = 60 * 1000
const MAX_FILE_BYTES = 8 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// secrets.token_urlsafe(32) is 43 characters; allow a bounded range, never free text.
const TOKEN = /^[A-Za-z0-9_-]{40,86}$/

function clampTtl(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_TTL_MS
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.round(number)))
}

// Current OS keystore capability. Re-evaluated on every call because a Linux Secret
// Service may appear late (keyring unlock) or disappear.
function storageState(safeStorage, platform = process.platform) {
  try {
    if (!safeStorage
      || typeof safeStorage.encryptString !== 'function'
      || typeof safeStorage.decryptString !== 'function'
      || typeof safeStorage.isEncryptionAvailable !== 'function') {
      return { available: false, backend: null, reason: 'unsupported' }
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return { available: false, backend: null, reason: 'no-encryption' }
    }
    // Windows protection is DPAPI inside Electron safeStorage. The backend selector is
    // documented as Linux-only, so probing it on Windows would misclassify a healthy
    // store; the record format and TTL checks remain identical on both platforms.
    if (platform === 'win32') return { available: true, backend: 'dpapi', reason: 'ok' }
    let backend = null
    if (typeof safeStorage.getSelectedStorageBackend === 'function') {
      try {
        backend = safeStorage.getSelectedStorageBackend()
      } catch {
        backend = 'unknown'
      }
    }
    if (backend === 'basic_text') return { available: false, backend, reason: 'basic-text' }
    if (backend === 'unknown') return { available: false, backend, reason: 'backend-unknown' }
    return { available: true, backend, reason: 'ok' }
  } catch {
    return { available: false, backend: null, reason: 'error' }
  }
}

function integer(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max
}

function createSessionVault(options) {
  const settings = options || {}
  const file = settings.file
  const safeStorage = settings.safeStorage
  const platform = settings.platform || process.platform
  const now = typeof settings.now === 'function' ? settings.now : () => Date.now()
  const diagnostics = typeof settings.diagnostics === 'function' ? settings.diagnostics : () => {}
  const ttlMs = clampTtl(settings.ttlMs)

  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new Error('Session vault needs an absolute file path')
  }
  let origin
  try {
    const parsed = new URL(settings.backendOrigin)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('protocol')
    origin = parsed.origin
  } catch {
    throw new Error('Session vault needs a valid backend origin')
  }

  let persisted = false
  let accountId = null
  let expiresAt = null
  let queue = Promise.resolve()

  function serialize(task) {
    const run = queue.then(task, task)
    queue = run.then(() => {}, () => {})
    return run
  }

  function report(action, result, reason) {
    diagnostics({ kind: 'session-secret', action, result, ...(reason ? { reason } : {}) })
  }

  async function remove(reason) {
    persisted = false
    accountId = null
    expiresAt = null
    try {
      await fsp.unlink(file)
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        report('delete', 'error')
        return false
      }
    }
    if (reason) report('delete', 'ok', reason)
    return true
  }

  async function writeAtomic(body) {
    const directory = path.dirname(file)
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
    let handle = null
    try {
      handle = await fsp.open(temporary, 'wx', 0o600)
      await handle.writeFile(body, 'utf8')
      await handle.sync()
    } finally {
      if (handle) await handle.close().catch(() => {})
    }
    try {
      await fsp.rename(temporary, file)
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {})
      throw error
    }
    // umask can widen nothing here, but an inherited mode must still be exact.
    await fsp.chmod(file, 0o600).catch(() => {})
  }

  function validRecord(record) {
    return Boolean(record && typeof record === 'object' && !Array.isArray(record)
      && record.v === VERSION
      && record.cookie === COOKIE_NAME
      && record.origin === origin
      && typeof record.accountId === 'string' && UUID.test(record.accountId)
      && integer(record.issuedAt, 0, 8.64e15)
      && integer(record.expiresAt, 0, 8.64e15)
      && typeof record.ciphertext === 'string' && record.ciphertext.length > 0 && record.ciphertext.length <= MAX_FILE_BYTES)
  }

  function validPayload(payload, outer) {
    return Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)
      && payload.v === VERSION
      && payload.cookie === outer.cookie
      && payload.origin === outer.origin
      && payload.accountId === outer.accountId
      && payload.issuedAt === outer.issuedAt
      && payload.expiresAt === outer.expiresAt
      && typeof payload.token === 'string' && TOKEN.test(payload.token))
  }

  async function load() {
    const state = storageState(safeStorage, platform)
    if (!state.available) {
      // Never touch a record we cannot protect or read; a locked keyring must not
      // destroy a session it could restore after unlocking.
      report('load', 'skipped', state.reason)
      return null
    }
    let raw
    try {
      raw = await fsp.readFile(file)
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        report('load', 'error', 'read')
        return null
      }
      return null
    }
    let record = null
    try {
      if (raw.length > MAX_FILE_BYTES) throw new Error('oversized')
      record = JSON.parse(raw.toString('utf8'))
    } catch {
      await remove('corrupt')
      return null
    }
    if (!validRecord(record)) {
      await remove('invalid')
      return null
    }
    let stat = null
    try {
      stat = await fsp.stat(file)
    } catch {
      stat = null
    }
    if (!stat || !stat.isFile() || (platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      await remove('insecure-file')
      return null
    }
    let payload = null
    try {
      payload = JSON.parse(safeStorage.decryptString(Buffer.from(record.ciphertext, 'base64')))
    } catch {
      // A different user, a reset keyring or a copied profile: drop it, never retry.
      await remove('decrypt-failed')
      return null
    }
    if (!validPayload(payload, record)) {
      await remove('mismatch')
      return null
    }
    const stamp = now()
    if (payload.expiresAt <= stamp) {
      await remove('expired')
      return null
    }
    if (payload.issuedAt > stamp + 5 * 60_000) {
      await remove('clock-skew')
      return null
    }
    if (payload.accountId !== record.accountId) {
      await remove('mismatch')
      return null
    }
    persisted = true
    accountId = payload.accountId
    expiresAt = payload.expiresAt
    report('load', 'ok')
    return { token: payload.token, accountId: payload.accountId, expiresAt: payload.expiresAt }
  }

  function save(request) {
    const token = request && request.token
    const bound = request && request.accountId
    return serialize(async () => {
      const state = storageState(safeStorage, platform)
      if (!state.available) {
        persisted = false
        report('save', 'refused', state.reason)
        return { ok: false, persisted: false, reason: state.reason }
      }
      if (typeof token !== 'string' || !TOKEN.test(token)) {
        persisted = false
        report('save', 'refused', 'bad-token')
        return { ok: false, persisted: false, reason: 'bad-token' }
      }
      if (typeof bound !== 'string' || !UUID.test(bound)) {
        persisted = false
        report('save', 'refused', 'bad-account')
        return { ok: false, persisted: false, reason: 'bad-account' }
      }
      const issuedAt = now()
      const requestedMaxAge = request && request.maxAgeMs
      const lifetime = clampTtl(Number.isFinite(Number(requestedMaxAge)) && Number(requestedMaxAge) > 0
        ? Number(requestedMaxAge)
        : ttlMs)
      const expires = issuedAt + lifetime
      const payload = { v: VERSION, cookie: COOKIE_NAME, origin, accountId: bound, issuedAt, expiresAt: expires, token }
      try {
        const ciphertext = safeStorage.encryptString(JSON.stringify(payload))
        if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0) throw new Error('empty')
        const record = {
          v: VERSION,
          cookie: COOKIE_NAME,
          origin,
          accountId: bound,
          issuedAt,
          expiresAt: expires,
          ciphertext: ciphertext.toString('base64'),
        }
        const body = JSON.stringify(record)
        if (Buffer.byteLength(body) > MAX_FILE_BYTES) throw new Error('oversized')
        await writeAtomic(body)
        persisted = true
        accountId = bound
        expiresAt = expires
        report('save', 'ok')
        return { ok: true, persisted: true, expiresAt: expires }
      } catch {
        persisted = false
        accountId = null
        expiresAt = null
        report('save', 'error')
        return { ok: false, persisted: false, reason: 'write-failed' }
      }
    })
  }

  function clear(reason) {
    return serialize(async () => {
      const removed = await remove(reason)
      return { ok: removed, persisted: false }
    })
  }

  function status() {
    const state = storageState(safeStorage, platform)
    return {
      storage: state.available ? 'secure' : 'unavailable',
      backend: state.backend,
      reason: state.reason,
      persisted,
      accountId,
      expiresAt,
    }
  }

  return { load, save, clear, status }
}

module.exports = {
  COOKIE_NAME,
  DEFAULT_TTL_MS,
  MAX_TTL_MS,
  VERSION,
  createSessionVault,
  storageState,
}
