// Cache only non-extractable keys, scoped by user ID and public fingerprint.
import { BurmaldaError } from './language'
import type { User } from './api'
import { decryptMessage, encryptMessage, fingerprint, type PrivateKeys } from './crypto'

// Epoch and keys share one transaction so a slow unlock cannot undo a logout.
async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('burmalda-keys', 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore('keys')
      request.result.createObjectStore('meta')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new BurmaldaError('Хранилище ключей занято другой вкладкой.'))
  })
}
async function transaction<T>(mode: IDBTransactionMode, action: (tx: IDBTransaction, result: (value: T) => void) => void): Promise<T> {
  const db = await database()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['keys', 'meta'], mode)
      let result: T
      tx.oncomplete = () => resolve(result)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error || new BurmaldaError('Хранилище ключей недоступно.'))
      action(tx, value => { result = value })
    })
  } finally { db.close() }
}
export function cacheEpoch() {
  return transaction<number>('readonly', (tx, done) => {
    const r = tx.objectStore('meta').get('epoch')
    r.onsuccess = () => done(r.result || 0)
  })
}
function valid(keys: PrivateKeys): boolean {
  return Boolean(keys && keys.encryption instanceof CryptoKey && keys.signing instanceof CryptoKey
    && !keys.encryption.extractable && !keys.signing.extractable
    && keys.encryption.type === 'private' && keys.signing.type === 'private'
    && keys.encryption.algorithm.name === 'RSA-OAEP' && keys.signing.algorithm.name === 'RSA-PSS'
    && keys.encryption.usages.join() === 'decrypt' && keys.signing.usages.join() === 'sign')
}
async function cacheId(user: User) { return `${user.id}:${await fingerprint(user.encryption_key, user.signing_key)}` }
export async function loadKeys(user: User, epoch: number) {
  const id = await cacheId(user)
  const keys = await transaction<PrivateKeys | null>('readwrite', (tx, done) => {
    const meta = tx.objectStore('meta').get('epoch')
    meta.onsuccess = () => {
      if ((meta.result || 0) !== epoch) { done(null); return }
      const store = tx.objectStore('keys'), r = store.get(id)
      r.onsuccess = () => {
        if (r.result && valid(r.result.keys)) done(r.result.keys)
        else { store.delete(id); done(null) }
      }
    }
  })
  if (!keys) return null
  try {
    // Challenge both private keys against the public identity; shape checks alone
    // cannot detect a corrupted record containing another valid CryptoKey pair.
    const text = crypto.randomUUID()
    const metadata = { conversation_id: crypto.randomUUID(), client_id: crypto.randomUUID(), sender_id: user.id, recipient_id: crypto.randomUUID() }
    const envelope = await encryptMessage(text, metadata, keys, user.encryption_key, user.encryption_key)
    if (await decryptMessage(envelope, keys, user.id, user.signing_key, metadata) !== text) return null
    return await cacheEpoch() === epoch ? keys : null
  } catch {
    await transaction<void>('readwrite', (tx, done) => { tx.objectStore('keys').delete(id); done(undefined) })
    return null
  }
}
export async function saveKeys(user: User, keys: PrivateKeys, epoch: number) {
  if (!valid(keys)) throw new BurmaldaError('Ключи не подходят для сохранения на устройстве.')
  const id = await cacheId(user)
  return transaction<boolean>('readwrite', (tx, done) => {
    const r = tx.objectStore('meta').get('epoch')
    r.onsuccess = () => {
      if ((r.result || 0) !== epoch) { done(false); return }
      tx.objectStore('keys').clear()
      tx.objectStore('keys').put({ keys }, id)
      done(true)
    }
  })
}
export function clearKeys() {
  return transaction<void>('readwrite', (tx, done) => {
    const r = tx.objectStore('meta').get('epoch')
    r.onsuccess = () => {
      tx.objectStore('meta').put((r.result || 0) + 1, 'epoch')
      tx.objectStore('keys').clear()
      done(undefined)
    }
  })
}
