import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const {
  VERSION,
  createSessionVault,
  storageState,
} = require('../electron/session-vault.cjs')

const ORIGIN = 'https://burmalda.uwu.nz:9443'
const ACCOUNT = '6f2c9a54-3d61-4f6f-9d3e-0a5c3f3f1a01'
const TOKEN = 'A'.repeat(20) + 'b_c-D' + 'E'.repeat(20)

function winStore(overrides = {}) {
  return {
    isEncryptionAvailable: () => overrides.available !== false,
    // Windows uses DPAPI behind these two calls. This emulation is deliberately not
    // production cryptography; it verifies the platform branch, not Windows itself.
    encryptString: text => Buffer.from('DPAPI:' + Buffer.from(text, 'utf8').toString('base64')),
    decryptString: buffer => {
      const raw = buffer.toString('utf8')
      if (!raw.startsWith('DPAPI:')) throw new Error('wrong Windows user/key')
      return Buffer.from(raw.slice(6), 'base64').toString('utf8')
    },
    // Emulate the Linux-only method throwing if Electron exposes the wrapper on win32.
    getSelectedStorageBackend: () => { throw new Error('not supported on Windows') },
  }
}

test('Windows DPAPI storage state does not depend on the Linux backend probe', () => {
  assert.deepEqual(storageState(winStore(), 'win32'), {
    available: true,
    backend: 'dpapi',
    reason: 'ok',
  })
  const withoutProbe = winStore()
  delete withoutProbe.getSelectedStorageBackend
  assert.deepEqual(storageState(withoutProbe, 'win32'), {
    available: true,
    backend: 'dpapi',
    reason: 'ok',
  })
  assert.deepEqual(storageState(winStore({ available: false }), 'win32'), {
    available: false,
    backend: null,
    reason: 'no-encryption',
  })
})

test('Windows session vault keeps version 1, TTL and fail-closed round-trip with DPAPI', async t => {
  assert.equal(VERSION, 1)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'burmalda-win-vault-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'session.vault')
  let clock = Date.parse('2026-12-19T00:00:00Z')
  const vault = createSessionVault({
    file,
    backendOrigin: ORIGIN,
    safeStorage: winStore(),
    platform: 'win32',
    now: () => clock,
  })
  const saved = await vault.save({ token: TOKEN, accountId: ACCOUNT })
  assert.equal(saved.ok, true)
  assert.equal(saved.persisted, true)
  assert.equal(vault.status().storage, 'secure')
  assert.equal(vault.status().backend, 'dpapi')

  const raw = await readFile(file, 'utf8')
  assert.equal(raw.includes(TOKEN), false, 'cookie must not be stored in plaintext')
  const record = JSON.parse(raw)
  assert.equal(record.v, 1)
  assert.equal(record.origin, ORIGIN)
  assert.equal(record.expiresAt - record.issuedAt, 7 * 24 * 60 * 60 * 1000)
  assert.equal((await stat(file)).isFile(), true)

  const loaded = await vault.load()
  assert.deepEqual(loaded && { token: loaded.token, accountId: loaded.accountId }, {
    token: TOKEN,
    accountId: ACCOUNT,
  })

  const other = createSessionVault({
    file,
    backendOrigin: ORIGIN,
    safeStorage: winStore(),
    platform: 'win32',
    now: () => clock + 8 * 24 * 60 * 60 * 1000,
  })
  assert.equal(await other.load(), null, 'expired DPAPI record must fail closed')
})

test('Windows without DPAPI refuses to save and leaves no plaintext record', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'burmalda-win-vault-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'session.vault')
  const vault = createSessionVault({
    file,
    backendOrigin: ORIGIN,
    safeStorage: winStore({ available: false }),
    platform: 'win32',
  })
  const saved = await vault.save({ token: TOKEN, accountId: ACCOUNT })
  assert.deepEqual(saved, { ok: false, persisted: false, reason: 'no-encryption' })
  await assert.rejects(() => stat(file), { code: 'ENOENT' })
})

test('Linux storage backend policy is unchanged', () => {
  const linuxStore = backend => ({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => backend,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => '',
  })
  assert.deepEqual(storageState(linuxStore('gnome_libsecret'), 'linux'), {
    available: true,
    backend: 'gnome_libsecret',
    reason: 'ok',
  })
  assert.deepEqual(storageState(linuxStore('basic_text'), 'linux'), {
    available: false,
    backend: 'basic_text',
    reason: 'basic-text',
  })
  assert.deepEqual(storageState(linuxStore('unknown'), 'linux'), {
    available: false,
    backend: 'unknown',
    reason: 'backend-unknown',
  })
})
