import type { Envelope, KeyBundle, PublicKey } from './crypto'
import { BurmaldaError } from './language'

export type PublicUser = { id: string; username: string; display_name: string; avatar_url: string | null; encryption_key: PublicKey; signing_key: PublicKey }
export type User = PublicUser & { email: string; verification_status: 'verified' | 'legacy_unverified'; key_bundle: KeyBundle }
export type Conversation = { id: string; kind?: 'direct'; peer: PublicUser; updated_at: string; has_messages: boolean; is_contact: boolean; is_blocked: boolean; unread_count: number }
export type Message = { id: number; envelope: Envelope; created_at: string; delivered_at: string | null }
export type GroupMember = PublicUser & { role: 'owner' | 'member' }
export type Group = {
  id: string; kind: 'group'; title: string; epoch: number; owner_id: string; peer: null
  updated_at: string; has_messages: boolean; member_count: number; unread_count: number
  is_contact: boolean; is_blocked: boolean; members: GroupMember[]
  avatar_url: string | null; state: 'active' | 'archive'; can_send: boolean
  archived_at: string | null
}
export type GroupMessage = { id: number; envelope: Envelope; sender: PublicUser; created_at: string; delivered_at: string | null }
export type GroupHistory = { messages: GroupMessage[]; has_more: boolean }
export type GroupReceipt = { message_id: number; user_id: string; delivered_at: string }
export type GroupInvitation = { id: string; group: { id: string; title: string; epoch: number }; inviter: PublicUser; created_at: string }
export type History = { messages: Message[]; has_more: boolean }

// One normalized row for the sidebar/chat pane; direct chats keep peer, groups keep members.
export type ChatRow = {
  id: string; kind: 'direct' | 'group'; title: string; peer: PublicUser | null
  updated_at: string; has_messages: boolean; unread_count: number
  is_contact: boolean; is_blocked: boolean; epoch: number; owner_id: string | null; members: GroupMember[]
  avatar_url: string | null; state: 'active' | 'archive'; can_send: boolean
}
export function directRow(chat: Conversation): ChatRow {
  return {
    id: chat.id, kind: 'direct', title: chat.peer.display_name, peer: chat.peer,
    updated_at: chat.updated_at, has_messages: chat.has_messages, unread_count: chat.unread_count,
    is_contact: chat.is_contact, is_blocked: chat.is_blocked, epoch: 0, owner_id: null, members: [],
    avatar_url: chat.peer.avatar_url, state: 'active', can_send: true,
  }
}
export function groupRow(group: Group): ChatRow {
  return {
    id: group.id, kind: 'group', title: group.title, peer: null,
    updated_at: group.updated_at, has_messages: group.has_messages, unread_count: group.unread_count,
    is_contact: false, is_blocked: false, epoch: group.epoch, owner_id: group.owner_id, members: group.members,
    avatar_url: group.avatar_url, state: group.state, can_send: group.can_send,
  }
}

export class ApiError extends BurmaldaError {
  status: number
  code?: string
  data?: Record<string, unknown>
  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) { super(message); this.status = status; this.code = code; this.data = data }
}
export async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const timeout = AbortSignal.timeout(15_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      ...options, credentials: 'same-origin', signal,
      headers: { ...(options.body && typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new ApiError('Нет связи с сервером. Проверьте подключение к сети и повторите.', 0)
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new ApiError(typeof body.error === 'string' ? body.error : 'Сервер не ответил. Повторите попытку.', response.status, typeof body.code === 'string' ? body.code : undefined, body && typeof body === 'object' ? body : undefined)
  }
  return response.status === 204 ? undefined as T : response.json()
}
export function errorText(error: unknown) {
  return error instanceof BurmaldaError ? error.message : 'Произошла ошибка. Повторите попытку.'
}
