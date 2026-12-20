#!/usr/bin/env node
'use strict'
// Fail-closed checks for the encrypted session record. No Electron, no keyring: the OS
// store is injected, so every refusal path can be exercised deterministically.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)
const {
  COOKIE_NAME,
  createSessionVault,
  storageState,
} = require('../electron/session-vault.cjs')

const ORIGIN = 'http://127.0.0.1:18111'
const ACCOUNT = '6f2c9a54-3d61-4f6f-9d3e-0a5c3f3f1a01'
const TOKEN = 'A'.repeat(20) + 'b_c-D' + 'E'.repeat(20)

function fakeStore(options = {}) {
  const key = options.key || 'key-one'
  return {
    isEncryptionAvailable: () => options.available !== false,
    getSelectedStorageBackend: () => options.backend || 'gnome_libsecret',
    encryptString: text => {
      if (options.failEncrypt) throw new Error('store offline')
      return Buffer.from(`${key}:${Buffer.from(text, 'utf8').toString('hex')}`, 'utf8')
    },
    decryptString: buffer => {
      const raw = buffer.toString('utf8')
      if (!raw.startsWith(`${key}:`)) throw new Error('wrong key')
      return Buffer.from(raw.slice(key.length + 1), 'hex').toString('utf8')
    },
  }
}

async function stage(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'burmalda-vault-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'session.vault')
  const vault = createSessionVault({
    file,
    backendOrigin: options.origin || ORIGIN,
    safeStorage: options.safeStorage || fakeStore(),
    ttlMs: options.ttlMs,
    now: options.now,
  })
  return { dir, file, vault }
}

const exists = async file => Boolean(await stat(file).catch(() => null))

test('round-trip stores one encrypted cookie with 0600 and no plaintext', async t => {
  const { file, vault } = await stage(t)
  const saved = await vault.save({ token: TOKEN, accountId: ACCOUNT })
  assert.equal(saved.ok, true)
  assert.equal(saved.persisted, true)
  assert.equal(await exists(file), true)

  const mode = (await stat(file)).mode & 0o777
  assert.equal(mode, 0o600)

  const raw = await readFile(file, 'utf8')
  assert.equal(raw.includes(TOKEN), false, 'cookie must not be stored in plaintext')
  assert.equal(raw.includes(COOKIE_NAME), true, 'the cookie name is not a secret')
  const record = JSON.parse(raw)
  assert.equal(record.origin, ORIGIN)
  assert.equal(record.accountId, ACCOUNT)
  assert.equal(typeof record.ciphertext, 'string')

  const loaded = await vault.load()
  assert.deepEqual(loaded && { token: loaded.token, accountId: loaded.accountId }, { token: TOKEN, accountId: ACCOUNT })
  assert.equal(vault.status().persisted, true)
  assert.equal(vault.status().storage, 'secure')
})

test('record is bound to one backend origin and is dropped after a change', async t => {
  const { file, vault } = await stage(t)
  await vault.save({ token: TOKEN, accountId: ACCOUNT })
  const other = createSessionVault({ file, backendOrigin: 'https://burmalda.example', safeStorage: fakeStore() })
  assert.equal(await other.load(), null)
  assert.equal(await exists(file), false, 'foreign-origin record must be deleted')
})

test('TTL expires the record even when the file is intact', async t => {
  let clock = Date.parse('2026-12-14T10:00:00Z')
  const { file, vault } = await stage(t, { now: () => clock, ttlMs: 60 * 60 * 1000 })
  await vault.save({ token: TOKEN, accountId: ACCOUNT })
  clock += 30 * 60 * 1000
  assert.ok(await vault.load(), 'still inside the window')

  const stale = createSessionVault({ file, backendOrigin: ORIGIN, safeStorage: fakeStore(), now: () => clock + 31 * 60 * 1000 })
  assert.equal(await stale.load(), null)
  assert.equal(await exists(file), false, 'expired record must be deleted')
})

test('server Max-Age caps the local lifetime', async t => {
  let clock = Date.parse('2026-12-14T10:00:00Z')
  const { file, vault } = await stage(t, { now: () => clock, ttlMs: 7 * 24 * 60 * 60 * 1000 })
  await vault.save({ token: TOKEN, accountId: ACCOUNT, maxAgeMs: 5 * 60 * 1000 })
  clock += 6 * 60 * 1000
  const later = createSessionVault({ file, backendOrigin: ORIGIN, safeStorage: fakeStore(), now: () => clock })
  assert.equal(await later.load(), null)
})

test('basic_text fallback of a Linux keyring is refused outright', async t => {
  const { file, vault } = await stage(t, { safeStorage: fakeStore({ backend: 'basic_text' }) })
  assert.deepEqual(storageState(fakeStore({ backend: 'basic_text' })), { available: false, backend: 'basic_text', reason: 'basic-text' })
  const saved = await vault.save({ token: TOKEN, accountId: ACCOUNT })
  assert.equal(saved.ok, false)
  assert.equal(saved.persisted, false)
  assert.equal(await exists(file), false, 'nothing may be written without a real key store')

  // An earlier record must not be readable through the weak backend either: the file is
  // left for the real keyring and load() fails closed.
  const good = await stage(t)
  await good.vault.save({ token: TOKEN, accountId: ACCOUNT })
  const weak = createSessionVault({ file: good.file, backendOrigin: ORIGIN, safeStorage: fakeStore({ backend: 'basic_text' }) })
  assert.equal(await weak.load(), null)
  assert.equal(await exists(good.file), true, 'a locked/weak store must not destroy a recoverable record')
})

test('unavailable encryption refuses to save and keeps the previous record', async t => {
  const { file, vault } = await stage(t)
  await vault.save({ token: TOKEN, accountId: ACCOUNT })
  const offline = createSessionVault({ file, backendOrigin: ORIGIN, safeStorage: fakeStore({ available: false }) })
  const saved = await offline.save({ token: TOKEN, accountId: ACCOUNT })
  assert.equal(saved.ok, false)
  assert.equal(saved.reason, 'no-encryption')
  assert.equal(await exists(file), true)
})

test('wrong key, corrupt JSON and tampered metadata fail closed', async t => {
  const { file, vault } = await stage(t)
  await vault.save({ token: TOKEN, accountId: ACCOUNT })

  const other = createSessionVault({ file, backendOrigin: ORIGIN, safeStorage: fakeStore({ key: 'key-two' }) })
  assert.equal(await other.load(), null)
  assert.equal(await exists(file), false, 'undecryptable record must be deleted')

  await vault.save({ token: TOKEN, accountId: ACCOUNT })
  await writeFile(file, '{not json', { mode: 0o600 })
  assert.equal(await vault.load(), null)
  assert.equal(await exists(file), false)

  await vault.save({ token: TOKEN, accountId: ACCOUNT })
  const record = JSON.parse(await readFile(file, 'utf8'))
  record.accountId = '11111111-1111-4111-8111-111111111111'
  await writeFile(file, JSON.stringify(record), { mode: 0o600 })
  assert.equal(await vault.load(), null, 'outer/inner account mismatch is rejected')
  assert.equal(await exists(file), false)
})

test('a group/world readable record is rejected and removed', async t => {
  const { file, vault } = await stage(t)
  await vault.save({ token: TOKEN, accountId: ACCOUNT })
  await chmod(file, 0o644)
  assert.equal(await vault.load(), null)
  assert.equal(await exists(file), false)
})

test('clear removes the record and resets the reported state', async t => {
  const { file, vault } = await stage(t)
  await vault.save({ token: TOKEN, accountId: ACCOUNT })
  await vault.clear('logout')
  assert.equal(await exists(file), false)
  assert.equal(vault.status().persisted, false)
  assert.equal(vault.status().accountId, null)
})

test('invalid token or account is never persisted', async t => {
  const { file, vault } = await stage(t)
  assert.equal((await vault.save({ token: 'short', accountId: ACCOUNT })).ok, false)
  assert.equal((await vault.save({ token: TOKEN, accountId: 'not-a-uuid' })).ok, false)
  assert.equal((await vault.save({ token: `${TOKEN}\n` , accountId: ACCOUNT })).ok, false)
  assert.equal(await exists(file), false)
})

test('concurrent saves serialize to the last account', async t => {
  const { file, vault } = await stage(t)
  const second = '11111111-1111-4111-8111-111111111111'
  await Promise.all([
    vault.save({ token: TOKEN, accountId: ACCOUNT }),
    vault.save({ token: TOKEN, accountId: second }),
  ])
  const loaded = await vault.load()
  assert.equal(loaded?.accountId, second)
  const leftovers = (await readFile(file, 'utf8')).length
  assert.ok(leftovers > 0)
})
