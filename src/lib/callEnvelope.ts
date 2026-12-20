// Pure call-key control envelope crypto (no SDK imports) so it is unit-testable in Node.
//
// The LiveKit SDK's own FrameCryptor performs media encryption. This module only
// distributes independent per-sender media keys: fresh 32-byte key per media revision,
// wrapped RSA-OAEP to every authorised recipient, with a domain-separated versioned body
// signed RSA-PSS. Signature and context are verified before the key is returned.
//
// Explicit limits: the server serves JS, membership and the public-key directory; this is
// not protection against malicious server code, not forward secrecy, and an old key holder
// can decrypt old in-flight media.
import { BurmaldaError } from './language'
import { decode, encode, fingerprint } from './crypto'
import type { PrivateKeys, PublicKey } from './crypto'
import type { CallParticipantRow, CallSnapshot } from './calls'

const utf8 = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type WireEnvelope = {
  v: 1
  call_id: string
  revision: number
  sender_id: string
  sender_identity: string
  key_index: number
  iv: string
  ciphertext: string
  wrapped_keys: Record<string, string>
}

export type CallKeyBody = {
  v: 1
  call_id: string
  conversation_id: string
  sender_id: string
  sender_identity: string
  revision: number
  key_index: number
  recipients: string[]
  sender_fingerprint: string
  recipient_fingerprints: Record<string, string>
  key_nonce: string
  media_key: string
}

const WIRE_FIELDS = 'call_id,ciphertext,iv,key_index,revision,sender_id,sender_identity,v,wrapped_keys'

function canonicalBody(body: CallKeyBody) {
  return utf8.encode(JSON.stringify([
    'burmalda-call-key', body.v, body.call_id, body.conversation_id, body.sender_id,
    body.sender_identity, body.revision, body.key_index, body.recipients,
    body.sender_fingerprint,
    body.recipients.map(id => [id, body.recipient_fingerprints[id]]),
    body.key_nonce, body.media_key,
  ]))
}

function envelopeAad(callId: string, revision: number, senderId: string, senderIdentity: string, keyIndex: number) {
  return utf8.encode(JSON.stringify(['burmalda-call-key-envelope', 1, callId, revision, senderId, senderIdentity, keyIndex]))
}

async function rsaPublic(key: PublicKey) {
  return crypto.subtle.importKey('jwk', key, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'])
}

/** Raw 32-byte key → the HKDF material the LiveKit worker expects for its keyring. */
export async function importCallKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits', 'deriveKey'])
}

export function callKeyIndex(revision: number) {
  return ((revision % 16) + 16) % 16
}

export type RosterKeys = {
  userId: string
  identity: string
  encryptionKey: PublicKey
  signingKey: PublicKey
  fingerprint: string
}

export async function rosterKeys(rows: CallParticipantRow[]): Promise<RosterKeys[]> {
  return Promise.all(rows.filter(row => row.state === 'joined').map(async row => ({
    userId: row.user.id,
    identity: row.identity,
    encryptionKey: row.user.encryption_key,
    signingKey: row.user.signing_key,
    fingerprint: await fingerprint(row.user.encryption_key, row.user.signing_key),
  })))
}

export async function sealCallKey(
  call: CallSnapshot,
  me: RosterKeys,
  roster: RosterKeys[],
  keys: PrivateKeys,
): Promise<{ envelope: WireEnvelope; raw: Uint8Array<ArrayBuffer> }> {
  const revision = call.media.revision
  const keyIndex = callKeyIndex(revision)
  if (!Number.isInteger(revision) || revision < 0) throw new BurmaldaError('Некорректная версия ключей звонка.')
  const recipients = roster.map(item => item.userId).sort()
  if (!recipients.includes(me.userId) || new Set(recipients).size !== recipients.length) throw new BurmaldaError('Некорректный состав звонка.')
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const nonce = encode(crypto.getRandomValues(new Uint8Array(12)))
  const body: CallKeyBody = {
    v: 1,
    call_id: call.id,
    conversation_id: call.conversation_id,
    sender_id: me.userId,
    sender_identity: me.identity,
    revision,
    key_index: keyIndex,
    recipients,
    sender_fingerprint: me.fingerprint,
    recipient_fingerprints: Object.fromEntries(roster.map(item => [item.userId, item.fingerprint])),
    key_nonce: nonce,
    media_key: encode(raw),
  }
  const signature = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 32 }, keys.signing, canonicalBody(body),
  )
  const wrapping = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const wrappingRaw = await crypto.subtle.exportKey('raw', wrapping)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: envelopeAad(call.id, revision, me.userId, me.identity, keyIndex) },
    wrapping, utf8.encode(JSON.stringify({ body, signature: encode(signature) })),
  )
  const wrapped = await Promise.all(roster.map(async item => {
    const key = await rsaPublic(item.encryptionKey)
    return crypto.subtle.encrypt('RSA-OAEP', key, wrappingRaw)
  }))
  return {
    raw,
    envelope: {
      v: 1,
      call_id: call.id,
      revision,
      sender_id: me.userId,
      sender_identity: me.identity,
      key_index: keyIndex,
      iv: encode(iv),
      ciphertext: encode(ciphertext),
      wrapped_keys: Object.fromEntries(roster.map((item, index) => [item.userId, encode(wrapped[index])])),
    },
  }
}

export type OpenedCallKey = {
  mediaKey: Uint8Array<ArrayBuffer>
  revision: number
  keyIndex: number
  senderId: string
  nonce: string
  recipients: string[]
}

export async function openCallKey(
  wire: unknown,
  expected: {
    callId: string
    conversationId: string
    revision: number
    viewerId: string
    sender: RosterKeys
    roster: RosterKeys[]
  },
  keys: PrivateKeys,
): Promise<OpenedCallKey> {
  const envelope = wire as WireEnvelope
  if (!envelope || typeof envelope !== 'object' || Object.keys(envelope).sort().join(',') !== WIRE_FIELDS) throw new BurmaldaError('Некорректный конверт ключа звонка.')
  if (envelope.v !== 1 || envelope.call_id !== expected.callId || envelope.revision !== expected.revision || envelope.sender_id !== expected.sender.userId || envelope.sender_identity !== expected.sender.identity || envelope.key_index !== callKeyIndex(expected.revision)) throw new BurmaldaError('Конверт ключа не относится к этому звонку.')
  if (!envelope.wrapped_keys || Object.keys(envelope.wrapped_keys).sort().join(',') !== expected.roster.map(item => item.userId).sort().join(',')) throw new BurmaldaError('Некорректный состав получателей ключа.')
  const iv = decode(envelope.iv, 12, 12)
  const ciphertext = decode(envelope.ciphertext, 17, 65_536)
  const wrapped = decode(envelope.wrapped_keys[expected.viewerId] ?? '', 384, 384)
  const wrappingRaw = await crypto.subtle.decrypt('RSA-OAEP', keys.encryption, wrapped)
  const wrapping = await crypto.subtle.importKey('raw', wrappingRaw, 'AES-GCM', false, ['decrypt'])
  let plaintext: ArrayBuffer
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: envelopeAad(envelope.call_id, envelope.revision, envelope.sender_id, envelope.sender_identity, envelope.key_index) },
      wrapping, ciphertext,
    )
  } catch {
    throw new BurmaldaError('Конверт ключа повреждён.')
  }
  let parsed: { body: CallKeyBody; signature: string }
  try {
    parsed = JSON.parse(textDecoder.decode(plaintext))
  } catch {
    throw new BurmaldaError('Конверт ключа повреждён.')
  }
  const body = parsed?.body
  if (!body || body.v !== 1 || typeof parsed.signature !== 'string') throw new BurmaldaError('Некорректный конверт ключа звонка.')
  if (body.call_id !== expected.callId || body.conversation_id !== expected.conversationId || body.revision !== expected.revision || body.sender_id !== expected.sender.userId || body.sender_identity !== expected.sender.identity || body.key_index !== callKeyIndex(expected.revision)) throw new BurmaldaError('Контекст ключа не совпадает.')
  if (!Array.isArray(body.recipients) || body.recipients.length !== expected.roster.length || body.recipients.some(id => !uuid.test(id))) throw new BurmaldaError('Список получателей ключа не совпадает.')
  const rosterIds = expected.roster.map(item => item.userId).sort()
  if (body.recipients.join(',') !== rosterIds.join(',') || !body.recipients.includes(expected.viewerId)) throw new BurmaldaError('Ключ не для текущего состава звонка.')
  if (!body.recipient_fingerprints || Object.keys(body.recipient_fingerprints).sort().join(',') !== rosterIds.join(',')) throw new BurmaldaError('Ключи получателей не совпадают.')
  for (const item of expected.roster) {
    if (body.recipient_fingerprints[item.userId] !== item.fingerprint) throw new BurmaldaError('Не совпадают отпечатки ключей участников.')
  }
  if (body.sender_fingerprint !== expected.sender.fingerprint) throw new BurmaldaError('Не совпадает отпечаток ключа отправителя.')
  const signing = await crypto.subtle.importKey('jwk', expected.sender.signingKey, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify'])
  const signature = decode(parsed.signature, 384, 384)
  if (!await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, signing, signature, canonicalBody(body))) throw new BurmaldaError('Подпись ключа не совпадает.')
  const mediaKey = decode(body.media_key, 32, 32)
  const nonce = decode(body.key_nonce, 12, 12)
  return { mediaKey, revision: body.revision, keyIndex: body.key_index, senderId: body.sender_id, nonce: encode(nonce), recipients: body.recipients }
}
