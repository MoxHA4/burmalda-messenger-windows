import { BurmaldaError } from './language'
// Experimental protocol v1. Changing these encodings requires a new version.
export type PublicKey = { kty: 'RSA'; n: string; e: string }
export type KeyBundle = { v: 1; iterations: number; salt: string; iv: string; ciphertext: string }
export type PrivateKeys = { encryption: CryptoKey; signing: CryptoKey }
export type Metadata = { conversation_id: string; sender_id: string; recipient_id: string; client_id: string }
export type Envelope = Metadata & { v: 1 | 2 | 3; iv: string; ciphertext: string; wrapped_keys: Record<string, string>; signature: string }
const utf8 = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })
const ITERATIONS = 600_000
const rsa = { modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }

export function encode(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
export function decode(value: string, min = 0, max = 24_000): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > max * 2) throw new BurmaldaError('Некорректная кодировка.')
  const raw = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0))
  if (bytes.length < min || bytes.length > max || encode(bytes) !== value) throw new BurmaldaError('Некорректная длина данных.')
  return bytes
}
function publicPart(key: JsonWebKey): PublicKey {
  if (key.kty !== 'RSA' || key.e !== 'AQAB' || !key.n) throw new BurmaldaError('Ожидается ключ RSA 3072.')
  const modulus = decode(key.n, 384, 384)
  if (modulus[0] < 128 || !(modulus[383] & 1)) throw new BurmaldaError('Ожидается ключ RSA 3072.')
  return { kty: 'RSA', n: key.n, e: key.e }
}
function sameKey(a: JsonWebKey, b: PublicKey) {
  return JSON.stringify(publicPart(a)) === JSON.stringify(publicPart(b))
}
async function passwordKey(password: string, salt: string, iterations: number) {
  const material = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: decode(salt, 16, 16), iterations }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}
function bundleAAD(bundle: Pick<KeyBundle, 'v' | 'iterations' | 'salt'>) {
  return utf8.encode(JSON.stringify(['burmalda-key-bundle', bundle.v, bundle.iterations, bundle.salt]))
}

export async function createIdentity(password: string) {
  if (password.length < 1 || password.length > 256) throw new BurmaldaError('Пароль должен содержать от 1 до 256 символов.')
  const [enc, sign] = await Promise.all([
    crypto.subtle.generateKey({ name: 'RSA-OAEP', ...rsa }, true, ['encrypt', 'decrypt']),
    crypto.subtle.generateKey({ name: 'RSA-PSS', ...rsa }, true, ['sign', 'verify']),
  ])
  const [encryptionPrivate, signingPrivate, encryptionPublic, signingPublic] = await Promise.all([
    crypto.subtle.exportKey('jwk', enc.privateKey), crypto.subtle.exportKey('jwk', sign.privateKey),
    crypto.subtle.exportKey('jwk', enc.publicKey), crypto.subtle.exportKey('jwk', sign.publicKey),
  ])
  const encryption_key = publicPart(encryptionPublic), signing_key = publicPart(signingPublic)
  const salt = encode(crypto.getRandomValues(new Uint8Array(16)))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const base = { v: 1 as const, iterations: ITERATIONS, salt }
  const key = await passwordKey(password, salt, ITERATIONS)
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: bundleAAD(base) }, key, utf8.encode(JSON.stringify({ v: 1, encryption: encryptionPrivate, signing: signingPrivate })))
  const key_bundle: KeyBundle = { ...base, iv: encode(iv), ciphertext: encode(ciphertext) }
  const keys = await importPrivate(encryptionPrivate, signingPrivate)
  return { encryption_key, signing_key, key_bundle, keys }
}

async function importPrivate(encryption: JsonWebKey, signing: JsonWebKey): Promise<PrivateKeys> {
  const [e, s] = await Promise.all([
    crypto.subtle.importKey('jwk', encryption, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['decrypt']),
    crypto.subtle.importKey('jwk', signing, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']),
  ])
  return { encryption: e, signing: s }
}

export async function unlockIdentity(bundle: KeyBundle, password: string, encryption: PublicKey, signing: PublicKey): Promise<PrivateKeys> {
  try {
    if (bundle.v !== 1 || !Number.isInteger(bundle.iterations) || bundle.iterations < ITERATIONS || bundle.iterations > 2_000_000) throw new BurmaldaError('Неверная версия ключей.')
    const key = await passwordKey(password, bundle.salt, bundle.iterations)
    const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(bundle.iv, 12, 12), additionalData: bundleAAD(bundle) }, key, decode(bundle.ciphertext, 512, 18000))
    const parsed = JSON.parse(textDecoder.decode(raw))
    if (parsed.v !== 1 || !sameKey(parsed.encryption, encryption) || !sameKey(parsed.signing, signing)) throw new BurmaldaError('Ключи не совпадают.')
    return await importPrivate(parsed.encryption, parsed.signing)
  } catch {
    throw new BurmaldaError('Не удалось открыть ключи: неверный пароль или повреждённые данные. Новые ключи не создавались.')
  }
}

function metadataArray(e: Metadata & { v: number }) {
  return [e.v, e.conversation_id, e.sender_id, e.recipient_id, e.client_id]
}
function aad(e: Metadata & { v: number }) { return utf8.encode(JSON.stringify(metadataArray(e))) }
function canonical(e: Omit<Envelope, 'signature'>) {
  return utf8.encode(JSON.stringify([...metadataArray(e), e.iv, e.ciphertext, Object.keys(e.wrapped_keys).sort().map(id => [id, e.wrapped_keys[id]])]))
}
async function importEncryption(key: PublicKey) {
  return crypto.subtle.importKey('jwk', publicPart(key), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'])
}

export async function encryptMessage(text: string, metadata: Metadata, keys: PrivateKeys, ownPublic: PublicKey, peerPublic: PublicKey, version: 1 | 2 | 3 = 1): Promise<Envelope> {
  if (!text.trim() || (version !== 3 && [...text].length > 3000) || utf8.encode(text).length > 12000) throw new BurmaldaError('Сообщение должно содержать от 1 до 3000 символов.')
  const base = { v: version, ...metadata }
  const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const raw = await crypto.subtle.exportKey('raw', aes)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const [senderKey, recipientKey] = await Promise.all([importEncryption(ownPublic), importEncryption(peerPublic)])
  const [ciphertext, own, peer] = await Promise.all([
    crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(base) }, aes, utf8.encode(text)),
    crypto.subtle.encrypt('RSA-OAEP', senderKey, raw), crypto.subtle.encrypt('RSA-OAEP', recipientKey, raw),
  ])
  const unsigned = { ...base, iv: encode(iv), ciphertext: encode(ciphertext), wrapped_keys: { [metadata.sender_id]: encode(own), [metadata.recipient_id]: encode(peer) } }
  const signature = await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, keys.signing, canonical(unsigned))
  return { ...unsigned, signature: encode(signature) }
}

export async function decryptMessage(envelope: Envelope, keys: PrivateKeys, viewerId: string, senderSigning: PublicKey, expected: Pick<Metadata, 'conversation_id' | 'sender_id' | 'recipient_id'>): Promise<string> {
  try {
    const e = envelope
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    if (Object.keys(e).sort().join(',') !== 'ciphertext,client_id,conversation_id,iv,recipient_id,sender_id,signature,v,wrapped_keys' || ![1, 2, 3].includes(e.v) || ![e.client_id, e.conversation_id, e.sender_id, e.recipient_id].every(id => uuid.test(id))) throw new BurmaldaError('Неверный формат.')
    if (e.conversation_id !== expected.conversation_id || e.sender_id !== expected.sender_id || e.recipient_id !== expected.recipient_id || e.sender_id === e.recipient_id) throw new BurmaldaError('Контекст сообщения не совпадает.')
    if (viewerId !== e.sender_id && viewerId !== e.recipient_id) throw new BurmaldaError('Ключ получателя не найден.')
    if (Object.keys(e.wrapped_keys).sort().join(',') !== [e.sender_id, e.recipient_id].sort().join(',')) throw new BurmaldaError('Список получателей не совпадает.')
    for (const wrapped of Object.values(e.wrapped_keys)) decode(wrapped, 384, 384)
    const iv = decode(e.iv, 12, 12), ciphertext = decode(e.ciphertext, 17, 12016)
    const signing = await crypto.subtle.importKey('jwk', publicPart(senderSigning), { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify'])
    if (!await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, signing, decode(e.signature, 384, 384), canonical(e))) throw new BurmaldaError('Подпись не совпадает.')
    // Never decrypt or render unverified ciphertext.
    const raw = await crypto.subtle.decrypt('RSA-OAEP', keys.encryption, decode(e.wrapped_keys[viewerId], 384, 384))
    const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt'])
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(e) }, aes, ciphertext)
    return textDecoder.decode(plaintext)
  } catch {
    throw new BurmaldaError('Не удалось проверить подлинность сообщения. Содержимое скрыто.')
  }
}

export async function fingerprint(encryption: PublicKey, signing: PublicKey): Promise<string> {
  const canonicalKeys = JSON.stringify([1, publicPart(encryption), publicPart(signing)])
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(canonicalKeys)))
  return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('').toUpperCase().match(/.{4}/g)!.join(' ')
}

// Protocol v4: group envelope. The signed recipient list replaces recipient_id and
// the membership epoch is authenticated too, so a server cannot silently add a
// member or downgrade the composition after signing. v1/v2/v3 above stay untouched.
export type GroupMetadata = { conversation_id: string; sender_id: string; client_id: string; epoch: number; recipients: string[] }
export type GroupEnvelope = GroupMetadata & { v: 4; iv: string; ciphertext: string; wrapped_keys: Record<string, string>; signature: string }
const GROUP_FIELDS = 'ciphertext,client_id,conversation_id,epoch,iv,recipients,sender_id,signature,v,wrapped_keys'
function groupArray(e: GroupMetadata) {
  return ['burmalda', 4, e.conversation_id, e.sender_id, e.client_id, e.epoch, e.recipients]
}
function groupAad(e: GroupMetadata) { return utf8.encode(JSON.stringify(groupArray(e))) }
function groupCanonical(e: Omit<GroupEnvelope, 'signature'>) {
  return utf8.encode(JSON.stringify([...groupArray(e), e.iv, e.ciphertext, [...e.recipients].sort().map(id => [id, e.wrapped_keys[id]])]))
}

export async function encryptGroupMessage(text: string, metadata: GroupMetadata, keys: PrivateKeys, publics: Record<string, PublicKey>): Promise<GroupEnvelope> {
  if (!text.trim() || [...text].length > 3000 || utf8.encode(text).length > 12000) throw new BurmaldaError('Сообщение должно содержать от 1 до 3000 символов.')
  const recipients = [...metadata.recipients].sort()
  if (!recipients.length || new Set(recipients).size !== recipients.length || !recipients.includes(metadata.sender_id)) throw new BurmaldaError('Некорректный состав группы.')
  if (recipients.some(id => !publics[id])) throw new BurmaldaError('Не хватает публичных ключей участников.')
  const base: GroupMetadata = { ...metadata, recipients }
  const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const raw = await crypto.subtle.exportKey('raw', aes)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const imported = await Promise.all(recipients.map(id => importEncryption(publics[id])))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: groupAad(base) }, aes, utf8.encode(text))
  const wrapped = await Promise.all(imported.map(key => crypto.subtle.encrypt('RSA-OAEP', key, raw)))
  const unsigned = {
    v: 4 as const, ...base, iv: encode(iv), ciphertext: encode(ciphertext),
    wrapped_keys: Object.fromEntries(recipients.map((id, index) => [id, encode(wrapped[index])])),
  }
  const signature = await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, keys.signing, groupCanonical(unsigned))
  return { ...unsigned, signature: encode(signature) }
}

export async function decryptGroupMessage(envelope: GroupEnvelope, keys: PrivateKeys, viewerId: string, senderSigning: PublicKey, expected: { conversation_id: string; sender_id: string }): Promise<string> {
  try {
    const e = envelope
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    if (Object.keys(e).sort().join(',') !== GROUP_FIELDS || e.v !== 4) throw new BurmaldaError('Неверный формат.')
    if (![e.client_id, e.conversation_id, e.sender_id].every(id => uuid.test(id))) throw new BurmaldaError('Неверный формат.')
    if (!Number.isInteger(e.epoch) || e.epoch < 0) throw new BurmaldaError('Неверный формат.')
    if (e.conversation_id !== expected.conversation_id || e.sender_id !== expected.sender_id) throw new BurmaldaError('Контекст сообщения не совпадает.')
    if (!Array.isArray(e.recipients) || !e.recipients.length || e.recipients.some(id => !uuid.test(id))) throw new BurmaldaError('Список получателей не совпадает.')
    if (new Set(e.recipients).size !== e.recipients.length || !e.recipients.includes(viewerId)) throw new BurmaldaError('Ключ получателя не найден.')
    if (Object.keys(e.wrapped_keys).sort().join(',') !== [...e.recipients].sort().join(',')) throw new BurmaldaError('Список получателей не совпадает.')
    for (const wrapped of Object.values(e.wrapped_keys)) decode(wrapped, 384, 384)
    const iv = decode(e.iv, 12, 12), ciphertext = decode(e.ciphertext, 17, 12016)
    const signing = await crypto.subtle.importKey('jwk', publicPart(senderSigning), { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['verify'])
    if (!await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, signing, decode(e.signature, 384, 384), groupCanonical(e))) throw new BurmaldaError('Подпись не совпадает.')
    // Never decrypt or render unverified ciphertext.
    const raw = await crypto.subtle.decrypt('RSA-OAEP', keys.encryption, decode(e.wrapped_keys[viewerId], 384, 384))
    const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt'])
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: groupAad(e) }, aes, ciphertext)
    return textDecoder.decode(plaintext)
  } catch {
    throw new BurmaldaError('Не удалось проверить подлинность сообщения. Содержимое скрыто.')
  }
}
