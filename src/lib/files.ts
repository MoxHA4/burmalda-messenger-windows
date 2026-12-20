import { BurmaldaError } from './language'
import { ApiError } from './api'
import { decode, encode } from './crypto'

// Encrypted arbitrary files (up to 50 MiB). The descriptor lives only inside the
// signed encrypted message payload (v2 direct / v4 group), like image descriptors.
// The bytes are encrypted separately with a random AES-GCM key and IV; the AAD
// binds the ciphertext to the conversation, client_id and media type.
export const MAX_FILE = 50 * 1024 * 1024
export const EMPTY_FILE_ERROR = 'Файл пуст'
export const LARGE_FILE_ERROR = 'Файл больше 50 МБ.'
export const DOWNLOAD_FILE_ERROR = 'Не удалось скачать файл'
export const UNSUPPORTED_FILE_ERROR = 'Сервер не поддерживает файлы.'

export type FileDescriptor = {
  v: 1
  type: 'file'
  id: string
  client_id: string
  name: string
  size: number
  key: string
  iv: string
}
export type PreparedFile = { blob: Blob; name: string; size: number }
export type EncryptedFile = { bytes: ArrayBuffer; descriptor: Omit<FileDescriptor, 'id'> }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const FIELDS = 'client_id,id,iv,key,name,size,type,v'
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const utf8 = new TextEncoder()

// A download name never carries paths, control/bidi characters, Windows-reserved
// device names or unbounded length. Shared by preview, descriptor and download.
export function safeFileName(input: string): string {
  let name = String(input).normalize('NFC')
  name = name.split(/[\\/]/).pop() || ''
  name = name.replace(UNSAFE, '').replace(/[<>:"|?*]/g, '_')
  name = name.replace(/^[\s.]+|[\s.]+$/g, '')
  if (!name) return 'файл'
  if (WINDOWS_RESERVED.test(name)) name = `_${name}`
  const chars = Array.from(name)
  if (chars.length > 120) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && Array.from(name.slice(dot)).length <= 16 ? name.slice(dot) : ''
    const base = Array.from(dot > 0 ? name.slice(0, dot) : name)
    name = base.slice(0, Math.max(1, 120 - Array.from(ext).length)).join('') + ext
  }
  return name || 'файл'
}

export function formatFileSize(size: number): string {
  if (size < 1024) return `${size} Б`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0).replace('.', ',')} КБ`
  return `${(size / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`
}

function aad(chat: string, client: string) {
  return utf8.encode(JSON.stringify(['burmalda-file', 1, 'file', chat, client]))
}

export function prepareFile(file: File): PreparedFile {
  if (!file.size) throw new BurmaldaError(EMPTY_FILE_ERROR)
  if (file.size > MAX_FILE) throw new BurmaldaError(LARGE_FILE_ERROR)
  return { blob: file, name: safeFileName(file.name), size: file.size }
}

export async function encryptFile(file: PreparedFile, chat: string, client: string): Promise<EncryptedFile> {
  if (!uuid.test(chat) || !uuid.test(client)) throw new BurmaldaError('Некорректный контекст файла.')
  const data = await file.blob.arrayBuffer()
  if (!data.byteLength) throw new BurmaldaError(EMPTY_FILE_ERROR)
  if (data.byteLength > MAX_FILE) throw new BurmaldaError(LARGE_FILE_ERROR)
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(chat, client) }, key, data)
  return {
    bytes,
    descriptor: {
      v: 1,
      type: 'file',
      client_id: client,
      name: safeFileName(file.name),
      size: data.byteLength,
      key: encode(await crypto.subtle.exportKey('raw', key)),
      iv: encode(iv),
    },
  }
}

export function parseFile(text: string, client: string): FileDescriptor {
  if (!uuid.test(client)) throw new BurmaldaError('Некорректное описание файла.')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new BurmaldaError('Некорректное описание файла.')
  }
  const d = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  if (!d || Object.keys(d).sort().join(',') !== FIELDS
    || d.v !== 1 || d.type !== 'file'
    || typeof d.id !== 'string' || !uuid.test(d.id)
    || typeof d.client_id !== 'string' || !uuid.test(d.client_id) || d.client_id !== client
    || typeof d.name !== 'string' || d.name !== safeFileName(d.name)
    || !Number.isSafeInteger(d.size) || (d.size as number) < 1 || (d.size as number) > MAX_FILE
    || typeof d.key !== 'string' || typeof d.iv !== 'string') {
    throw new BurmaldaError('Некорректное описание файла.')
  }
  decode(d.key, 32, 32)
  decode(d.iv, 12, 12)
  return d as unknown as FileDescriptor
}

// Group/direct payloads are untrusted JSON until this exact typed descriptor
// validates and its client_id matches the signed envelope's client_id.
export function fileDescriptor(text: string, client: string): FileDescriptor | undefined {
  if (!text.startsWith('{')) return undefined
  try {
    return parseFile(text, client)
  } catch {
    return undefined
  }
}

export async function uploadFile(file: EncryptedFile, chat: string, client: string): Promise<FileDescriptor> {
  if (!uuid.test(chat) || !uuid.test(client)) throw new BurmaldaError('Некорректный контекст файла.')
  parseFile(JSON.stringify({ ...file.descriptor, id: '00000000-0000-4000-8000-000000000000' }), client)
  if (file.bytes.byteLength !== file.descriptor.size + 16 || file.bytes.byteLength > MAX_FILE + 16) {
    throw new BurmaldaError('Некорректное описание файла.')
  }
  let response: Response
  try {
    response = await fetch(`/api/conversations/${chat}/files/${client}`, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file.bytes,
      signal: AbortSignal.timeout(300_000),
    })
  } catch {
    throw new ApiError('Нет связи с сервером. Проверьте подключение к сети и повторите.', 0)
  }
  if (response.status === 404 || response.status === 405) throw new BurmaldaError(UNSUPPORTED_FILE_ERROR)
  if (!response.ok) {
    const raw: unknown = await response.json().catch(() => null)
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    throw new ApiError(
      typeof body.error === 'string' ? body.error : 'Сервер не ответил. Повторите попытку.',
      response.status,
      typeof body.code === 'string' ? body.code : undefined,
      body,
    )
  }
  const body = await response.json().catch(() => null) as { id?: unknown } | null
  if (!body || typeof body.id !== 'string' || !uuid.test(body.id)) throw new BurmaldaError('Некорректный ответ сервера.')
  return { ...file.descriptor, id: body.id }
}

export async function loadFile(descriptor: FileDescriptor, chat: string, client: string, signal?: AbortSignal): Promise<Blob> {
  if (!uuid.test(chat) || !uuid.test(client)) throw new BurmaldaError(DOWNLOAD_FILE_ERROR)
  try {
    parseFile(JSON.stringify(descriptor), client)
  } catch {
    throw new BurmaldaError(DOWNLOAD_FILE_ERROR)
  }
  const timeout = AbortSignal.timeout(300_000)
  let response: Response
  try {
    response = await fetch(`/api/conversations/${chat}/files/${descriptor.id}`, {
      credentials: 'same-origin',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch {
    throw new BurmaldaError(DOWNLOAD_FILE_ERROR)
  }
  const expected = descriptor.size + 16
  const declared = response.headers.get('content-length')
  if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream'
    || !response.body || (declared !== null && Number(declared) !== expected)) {
    void response.body?.cancel().catch(() => {})
    throw new BurmaldaError(DOWNLOAD_FILE_ERROR)
  }
  const reader = response.body.getReader()
  const bytes = new Uint8Array(expected)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > expected) throw new Error('size mismatch')
      bytes.set(value, offset)
      offset += value.byteLength
    }
    if (offset !== expected) throw new Error('truncated file')
  } catch {
    void reader.cancel().catch(() => {})
    throw new BurmaldaError(DOWNLOAD_FILE_ERROR)
  } finally {
    reader.releaseLock()
  }
  try {
    const key = await crypto.subtle.importKey('raw', decode(descriptor.key, 32, 32), 'AES-GCM', false, ['decrypt'])
    const raw = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode(descriptor.iv, 12, 12), additionalData: aad(chat, client) },
      key,
      bytes,
    )
    if (raw.byteLength !== descriptor.size) throw new Error('size mismatch')
    return new Blob([raw], { type: 'application/octet-stream' })
  } catch {
    throw new BurmaldaError(DOWNLOAD_FILE_ERROR)
  }
}

// Only an explicit click reaches this; the URL is a local Blob object URL and the
// browser downloads it via <a download>, never navigates or opens it inline.
export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }))
  const link = document.createElement('a')
  link.href = url
  link.download = safeFileName(name)
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
