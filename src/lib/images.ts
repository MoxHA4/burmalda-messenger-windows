import { BurmaldaError } from './language'
import { api } from './api'
import { decode, encode } from './crypto'

export type ImageDescriptor = {
  v: 1
  type: 'image'
  id: string
  key: string
  iv: string
  mime: 'image/webp'
  width: number
  height: number
  size: number
}
export type PreparedImage = { blob: Blob; width: number; height: number }
export type EncryptedImage = { bytes: ArrayBuffer; descriptor: Omit<ImageDescriptor, 'id'> }

const MAX = 1024 * 1024
const GROUP_AVATAR_MAX = 65_536
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MIME = ['image/png', 'image/jpeg', 'image/webp']

// Read dimensions before decoding, so a small compressed input cannot allocate a giant bitmap.
function dimensions(bytes: Uint8Array): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a) return [view.getUint32(16), view.getUint32(20)]
  if (bytes.length >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const kind = view.getUint32(12)
    if (kind === 0x56503858) return [1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16), 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16)]
    if (kind === 0x56503820 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) return [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff]
    if (kind === 0x5650384c && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true)
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1]
    }
  }
  if (bytes[0] === 255 && bytes[1] === 216) {
    let i = 2
    while (i + 9 < bytes.length) {
      if (bytes[i++] !== 255) break
      while (bytes[i] === 255) i++
      const marker = bytes[i++], length = view.getUint16(i)
      if (length < 2 || i + length > bytes.length) break
      if ([0xc0, 0xc1, 0xc2].includes(marker)) return [view.getUint16(i + 5), view.getUint16(i + 3)]
      i += length
    }
  }
  throw new BurmaldaError('Нужна корректная картинка PNG, JPEG или WebP.')
}

function boundedDimensions(bytes: Uint8Array, max: number): [number, number] {
  const [w, h] = dimensions(bytes)
  if (!w || !h || w > max || h > max || w * h > 16_000_000) throw new BurmaldaError('Картинка слишком большая: до 16 Мп.')
  return [w, h]
}

export async function compressImage(file: File): Promise<PreparedImage> {
  if (!MIME.includes(file.type) || file.size > 10 * MAX) throw new BurmaldaError('Выберите изображение PNG, JPEG или WebP до 10 МиБ.')
  boundedDimensions(new Uint8Array(await file.arrayBuffer()), 16000)
  const bitmap = await createImageBitmap(file)
  try {
    const ratio = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * ratio))
    canvas.height = Math.max(1, Math.round(bitmap.height * ratio))
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.8, 0.65, 0.5, 0.35]) {
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
        value => value ? resolve(value) : reject(new BurmaldaError('Не удалось сжать картинку.')),
        'image/webp',
        quality,
      ))
      if (blob.type === 'image/webp' && blob.size <= MAX) return { blob, width: canvas.width, height: canvas.height }
    }
    throw new BurmaldaError('Не удалось сжать изображение до 1 МиБ. Выберите изображение меньшего размера.')
  } finally {
    bitmap.close()
  }
}

// Group avatars go through the general request cap (64 KiB), so shrink before
// upload. The server re-encodes to 256×256 WebP afterwards. Input is limited to
// the profile-avatar rules: PNG/JPEG/WebP, 5 MiB, at most 16 MP.
export async function prepareGroupAvatar(file: File): Promise<Blob> {
  if (!MIME.includes(file.type) || file.size > 5 * 1024 * 1024) throw new BurmaldaError('Аватар группы: PNG, JPEG или WebP до 5 МиБ.')
  boundedDimensions(new Uint8Array(await file.arrayBuffer()), 16000)
  const bitmap = await createImageBitmap(file)
  try {
    for (const edge of [512, 448, 384, 320, 256, 192]) {
      const ratio = Math.min(1, edge / Math.max(bitmap.width, bitmap.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(bitmap.width * ratio))
      canvas.height = Math.max(1, Math.round(bitmap.height * ratio))
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      for (const quality of [0.86, 0.76, 0.66, 0.56, 0.46, 0.36]) {
        const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(
          value => value ? resolve(value) : reject(new BurmaldaError('Не удалось подготовить аватар группы.')),
          'image/webp',
          quality,
        ))
        if (blob.type === 'image/webp' && blob.size <= GROUP_AVATAR_MAX) return blob
      }
    }
    throw new BurmaldaError('Не удалось уменьшить аватар группы до 64 КиБ. Выберите другое изображение.')
  } finally {
    bitmap.close()
  }
}

function aad(chat: string, client: string) {
  return new TextEncoder().encode(JSON.stringify(['burmalda-image', 1, chat, client]))
}

export async function encryptImage(image: PreparedImage, chat: string, client: string): Promise<EncryptedImage> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(chat, client) }, key, await image.blob.arrayBuffer())
  return {
    bytes,
    descriptor: {
      v: 1,
      type: 'image',
      key: encode(await crypto.subtle.exportKey('raw', key)),
      iv: encode(iv),
      mime: 'image/webp',
      width: image.width,
      height: image.height,
      size: image.blob.size,
    },
  }
}

export async function uploadImage(image: EncryptedImage, chat: string, client: string): Promise<ImageDescriptor> {
  const { id } = await api<{ id: string }>(`/conversations/${chat}/attachments/${client}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: image.bytes,
  })
  return { ...image.descriptor, id }
}

export function parseImage(text: string): ImageDescriptor {
  const d = JSON.parse(text) as Record<string, unknown>
  if (!d || Object.keys(d).sort().join(',') !== 'height,id,iv,key,mime,size,type,v,width'
    || d.v !== 1 || d.type !== 'image' || d.mime !== 'image/webp'
    || typeof d.id !== 'string' || !uuid.test(d.id)
    || !Number.isInteger(d.size) || (d.size as number) < 1 || (d.size as number) > MAX
    || !Number.isInteger(d.width) || !Number.isInteger(d.height)
    || (d.width as number) <= 0 || (d.height as number) <= 0
    || (d.width as number) > 1600 || (d.height as number) > 1600) {
    throw new BurmaldaError('Некорректное описание картинки.')
  }
  if (typeof d.key !== 'string' || typeof d.iv !== 'string') throw new BurmaldaError('Некорректное описание картинки.')
  decode(d.key, 32, 32)
  decode(d.iv, 12, 12)
  return d as unknown as ImageDescriptor
}

// Group envelopes carry either text or a descriptor in the same field; only a JSON
// object that actually validates as an image becomes a media bubble.
export function imageDescriptor(text: string): ImageDescriptor | undefined {
  if (!text.startsWith('{')) return undefined
  try {
    return parseImage(text)
  } catch {
    return undefined
  }
}

export async function loadImage(descriptor: ImageDescriptor, chat: string, client: string, signal?: AbortSignal): Promise<Blob> {
  // Only identifiers can influence the local authenticated endpoint, never peer URLs.
  if (!uuid.test(chat) || !uuid.test(client)) throw new BurmaldaError('Некорректный контекст картинки.')
  parseImage(JSON.stringify(descriptor))
  const response = await fetch(`/api/conversations/${chat}/attachments/${descriptor.id}`, {
    credentials: 'same-origin',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new BurmaldaError('Не удалось загрузить зашифрованную картинку.')
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength !== descriptor.size + 16 || bytes.byteLength > MAX + 16) throw new BurmaldaError('Размер вложения не совпадает.')
  const key = await crypto.subtle.importKey('raw', decode(descriptor.key, 32, 32), 'AES-GCM', false, ['decrypt'])
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: decode(descriptor.iv, 12, 12), additionalData: aad(chat, client) },
    key,
    bytes,
  )
  const data = new Uint8Array(raw)
  if (data.length < 12 || new DataView(raw).getUint32(8) !== 0x57454250) throw new BurmaldaError('Ожидалась картинка WebP.')
  const [w, h] = boundedDimensions(data, 1600)
  if (w !== descriptor.width || h !== descriptor.height) throw new BurmaldaError('Размеры картинки не совпадают.')
  const blob = new Blob([raw], { type: 'image/webp' })
  const bitmap = await createImageBitmap(blob)
  const valid = bitmap.width === w && bitmap.height === h
  bitmap.close()
  if (!valid) throw new BurmaldaError('Повреждённая картинка.')
  return blob
}
