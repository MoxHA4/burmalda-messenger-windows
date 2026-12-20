export type DesktopInfo = {
  appVersion: string
  platform: string
  electron: string
  chrome: string
  packaged: boolean
  backendOrigin: string
  rendererOrigin: string
  voice: {
    available: boolean
    sfuUrl: string | null
  }
}

export type ShareSource = {
  token: string
  name: string
  kind: 'screen' | 'window'
  thumbnail: string
}

export type ShareAudioApp = { token: string; label: string }
export type ShareAudioMode = 'single' | 'all'
export type ShareAudioBindingEvent = {
  phase: 'awaiting-pause' | 'awaiting-resume' | 'bound' | 'failed' | 'cancelled'
  expiresAt?: number
  reason?: string
}

export type ShareAudioChunk = {
  seq: number
  sampleRate: number
  channels: number
  pcm: Uint8Array
}

export type SessionState = {
  storage: 'secure' | 'unavailable'
  backend: string | null
  reason: string
  persisted: boolean
  accountId: string | null
  restoredAtStart: boolean
  ok?: boolean
}

declare global {
  interface Window {
    burmaldaDesktop?: {
      pasteImage?: () => Promise<{ bytes?: ArrayBuffer; tooLarge?: boolean } | null>
    info: () => Promise<DesktopInfo>
      authorizeMicrophone: () => Promise<boolean>
      revokeMicrophone: () => Promise<boolean>
      session?: {
        status: () => Promise<SessionState>
        bind: (accountId: string) => Promise<SessionState>
        forget: () => Promise<{ ok: boolean; persisted: boolean }>
        clear: () => Promise<{ ok: boolean; persisted: boolean }>
      }
      share?: {
        begin: (callId: string) => Promise<boolean>
        sources: () => Promise<{ sources: ShareSource[] }>
        selectSource: (token: string) => Promise<boolean>
        listAudio: () => Promise<{ available: boolean; streams: ShareAudioApp[]; allToken?: string; bindable?: boolean; sourceBound?: boolean; reason: string | null }>
        bindAudio: () => Promise<{ ok: boolean; reason?: string; expiresAt?: number }>
        cancelAudioBinding: () => Promise<boolean>
        startAudio: (request: { mode: ShareAudioMode | 'source'; tokens: string[] }) => Promise<{ ok: boolean; reason?: string; sampleRate?: number; channels?: number; frameBytes?: number; sources?: number }>
        stopAudio: () => Promise<boolean>
        stop: () => Promise<boolean>
        onAudioChunk: (callback: (chunk: ShareAudioChunk) => void) => () => void
        onAudioEnded: (callback: (event: { reason: string }) => void) => () => void
        onAudioBinding: (callback: (event: ShareAudioBindingEvent) => void) => () => void
      }
    }
  }
}

export {}
