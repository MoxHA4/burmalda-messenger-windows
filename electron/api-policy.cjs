'use strict'

// Сопоставляем и путь, и метод. Служебные вызовы LiveKit сюда не входят.
const id = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
const chat = `(?:groups|conversations)/${id}`
const call = `calls/${id}`
const group = `groups/${id}`
const attachment = `conversations/${id}/attachments/${id}`
const file = `conversations/${id}/files/${id}`
const maxFile = 50 * 1024 * 1024 + 16
const peers = `(?:contacts|blocks)/${id}`
const uploads = `(?:profile|${group})/avatar`
const methods = {
  GET: ['health', 'auth/me', 'users', `users/${id}/avatar`, 'blocks', 'inbox', 'conversations',
    'groups', 'groups/invitations', `${group}/avatar`, `${chat}/(?:messages|receipts)`, attachment, file,
    'calls/current', call, `${call}/keys`],
  POST: ['auth/(?:login|register|logout)', 'conversations', 'groups', `${chat}/(?:messages|read)`,
    `(?:${group}/)?messages/[1-9][0-9]{0,18}/receipt`, `${group}/(?:invitations|leave|transfer)`,
    `groups/invitations/${id}/(?:accept|decline)`, 'calls',
    `${call}/(?:accept|decline|cancel|end|leave|token|keys|keys/${id}/ack|share/(?:claim|heartbeat|release))`],
  PUT: [uploads, peers, attachment, file],
  PATCH: ['profile', group],
  DELETE: [uploads, peers, `${group}/members/${id}`],
}
const routes = new Map(Object.entries(methods).map(([method, patterns]) =>
  [method, new RegExp(`^/api/(?:${patterns.join('|')})$`)]))
function apiAllowed(method, pathname) {
  return routes.get(method)?.test(pathname) ?? false
}

// Проверяем фактический объём по мере чтения, даже если длина не указана.
async function apiUpload(request, pathname) {
  if (!apiAllowed(request.method, pathname)) return { status: 405 }
  let limit = 0
  let type
  if (request.method === 'POST' || request.method === 'PATCH') {
    limit = 65536
    type = 'application/json'
  } else if (request.method === 'PUT' && pathname.endsWith('/avatar')) {
    limit = 5 * 1024 * 1024
    type = request.headers.get('content-type')?.toLowerCase()
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) return { status: 415 }
  } else if (request.method === 'PUT' && (pathname.includes('/attachments/') || pathname.includes('/files/'))) {
    limit = pathname.includes('/files/') ? maxFile : 1024 * 1024 + 16
    type = 'application/octet-stream'
    if (request.headers.get('content-type') !== type) return { status: 415 }
  }
  const body = await readBounded(request, limit)
  if (body === null) return { status: 413 }
  return { type, body }
}

async function fileResponse(response) {
  const binary = response.ok && response.headers.get('content-type') === 'application/octet-stream'
  if (response.ok && !binary) {
    await response.body?.cancel()
    throw new Error('Unexpected file content type')
  }
  const body = await readBounded(response, binary ? maxFile : 65536)
  if (body === null || (binary && (!body || body.length < 17))) throw new Error('Invalid file size')
  return body
}

async function readBounded(request, limit) {
  const length = Number(request.headers.get('content-length') ?? 0)
  if (!Number.isSafeInteger(length) || length < 0 || length > limit) {
    void request.body?.cancel().catch(() => {})
    return null
  }
  if (!request.body) return undefined
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        void reader.cancel().catch(() => {})
        return null
      }
      if (value.byteLength) chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return total ? Buffer.concat(chunks, total) : undefined
}

module.exports = { apiAllowed, apiUpload, fileResponse }
