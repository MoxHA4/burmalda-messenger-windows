// Signaling types match the web client and backend.
import { api } from './api'
import type { PublicUser } from './api'

export type CallParticipantRow = {
  user: PublicUser
  state: 'invited' | 'joined'
  role: 'caller' | 'callee'
  identity: string
  self: boolean
}

export type CallSnapshot = {
  id: string
  conversation_id: string
  kind: 'direct' | 'group'
  title: string
  state: 'ringing' | 'active' | 'ended'
  end_reason: 'cancelled' | 'declined' | 'ended' | 'timeout' | 'removed' | null
  created_by: string
  created_at: string
  expires_at: string
  answered_at: string | null
  ended_at: string | null
  self_state: 'invited' | 'joined' | 'left' | 'declined' | 'missed' | 'removed' | null
  participants: CallParticipantRow[]
  ring_timeout: number
  media: {
    server: 'livekit'; e2ee: true; audio_only: boolean; screen_share?: boolean
    url: string | null; revision: number
  }
  screen_share_owner: string | null
  can_accept: boolean
  can_decline: boolean
  can_cancel: boolean
  can_end: boolean
  can_leave: boolean
}

export type CallToken = { url: string; token: string; identity: string; expires_in: number; revision: number }
export type CallKeyWire = {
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
export type CallKeyFeed = {
  revision: number
  envelopes: { sender_id: string; sender_identity: string; revision: number; key_index: number; envelope: CallKeyWire }[]
  acks: Record<string, string[]>
}
export type BusyInfo = {
  call_id: string | null
  conversation_id: string | null
  kind: 'direct' | 'group' | null
  state: string | null
}

export const currentCall = () => api<{ call: CallSnapshot | null }>('/calls/current')
export const startCall = (conversationId: string) =>
  api<{ call: CallSnapshot }>('/calls', {
    method: 'POST',
    body: JSON.stringify({ conversation_id: conversationId }),
  })
export const fetchCall = (id: string) => api<{ call: CallSnapshot }>(`/calls/${id}`)
export const acceptCall = (id: string) =>
  api<{ call: CallSnapshot }>(`/calls/${id}/accept`, { method: 'POST' })
export const declineCall = (id: string) => api<void>(`/calls/${id}/decline`, { method: 'POST' })
export const cancelCall = (id: string) =>
  api<{ call: CallSnapshot }>(`/calls/${id}/cancel`, { method: 'POST' })
export const endCall = (id: string) =>
  api<{ call: CallSnapshot }>(`/calls/${id}/end`, { method: 'POST' })
export const leaveCall = (id: string) =>
  api<{ call: CallSnapshot }>(`/calls/${id}/leave`, { method: 'POST' })
export const callToken = (id: string, clientInstance: string) => api<CallToken>(`/calls/${id}/token`, {
  method: 'POST',
  body: JSON.stringify({ client_instance: clientInstance }),
})
export type ShareLease = { claim: string; expires_at: string; ttl: number }
export const claimCallShare = (id: string) =>
  api<ShareLease>(`/calls/${id}/share/claim`, { method: 'POST' })
export const heartbeatCallShare = (id: string, claim: string) =>
  api<{ expires_at: string; ttl: number }>(`/calls/${id}/share/heartbeat`, {
    method: 'POST',
    body: JSON.stringify({ claim }),
  })
export const releaseCallShare = (id: string, claim: string) =>
  api<{ released: boolean }>(`/calls/${id}/share/release`, {
    method: 'POST',
    body: JSON.stringify({ claim }),
  })
export const publishCallKey = (id: string, revision: number, keyIndex: number, envelope: CallKeyWire) =>
  api<{ revision: number; key_index: number }>(`/calls/${id}/keys`, {
    method: 'POST',
    body: JSON.stringify({ revision, key_index: keyIndex, envelope }),
  })
export const fetchCallKeys = (id: string, revision: number) =>
  api<CallKeyFeed>(`/calls/${id}/keys?revision=${encodeURIComponent(String(revision))}`)
export const ackCallKey = (id: string, senderId: string, revision: number) =>
  api<void>(`/calls/${id}/keys/${senderId}/ack`, {
    method: 'POST',
    body: JSON.stringify({ revision }),
  })
