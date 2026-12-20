import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const { createVoicePermissionPolicy } = require('../electron/permissions.cjs') as {
  createVoicePermissionPolicy: (options: {
    rendererOrigin: string
    devUrl?: string
    trustedWebContentsId?: number
    isWindowVisible?: () => boolean
    now?: () => number
  }) => {
    authorize: (webContentsId: number) => boolean
    revoke: () => void
    decideMediaRequest: (details: {
      requestingUrl: string
      securityOrigin?: string
      isMainFrame: boolean
      mediaTypes?: Array<'audio' | 'video'>
      webContentsId: number
    }) => boolean
    decideMediaCheck: (details: {
      requestingUrl: string
      securityOrigin?: string
      isMainFrame: boolean
      mediaType?: 'audio' | 'video' | 'unknown'
      webContentsId: number
    }) => boolean
    decideDisplayCapture: (details: { requestingUrl: string; isMainFrame: boolean }) => boolean
  }
}

const RENDERER = 'app://burmalda'
const TRUSTED_ID = 7

function policy(options: { now?: () => number; visible?: boolean } = {}) {
  return createVoicePermissionPolicy({
    rendererOrigin: RENDERER,
    trustedWebContentsId: TRUSTED_ID,
    isWindowVisible: () => options.visible ?? true,
    now: options.now,
  })
}

function mic(overrides: Record<string, unknown> = {}) {
  return {
    requestingUrl: `${RENDERER}/index.html`,
    securityOrigin: RENDERER,
    isMainFrame: true,
    mediaTypes: ['audio'] as Array<'audio' | 'video'>,
    webContentsId: TRUSTED_ID,
    ...overrides,
  }
}

describe('desktop microphone permission boundary', () => {
  it('denies microphone capture before an explicit authorization', () => {
    const voice = policy()
    expect(voice.decideMediaRequest(mic())).toBe(false)
    expect(voice.decideMediaCheck({ ...mic(), mediaType: 'audio' })).toBe(false)
  })

  it('grants exactly one microphone request after authorization', () => {
    const voice = policy()
    expect(voice.authorize(TRUSTED_ID)).toBe(true)
    expect(voice.decideMediaCheck({ ...mic(), mediaType: 'audio' })).toBe(true)
    expect(voice.decideMediaRequest(mic())).toBe(true)
    // The grant is consumed: a second background request cannot reuse it.
    expect(voice.decideMediaRequest(mic())).toBe(false)
    expect(voice.decideMediaCheck({ ...mic(), mediaType: 'audio' })).toBe(false)
  })

  it('revokes an unused authorization', () => {
    const voice = policy()
    expect(voice.authorize(TRUSTED_ID)).toBe(true)
    voice.revoke()
    expect(voice.decideMediaRequest(mic())).toBe(false)
  })

  it('expires an old authorization', () => {
    let now = 1_000
    const voice = policy({ now: () => now })
    expect(voice.authorize(TRUSTED_ID)).toBe(true)
    now += 5_000
    expect(voice.decideMediaRequest(mic())).toBe(true)
    expect(voice.authorize(TRUSTED_ID)).toBe(true)
    now += 120_000
    expect(voice.decideMediaRequest(mic())).toBe(false)
  })

  it('denies camera and any audio+video request even with a grant', () => {
    const voice = policy()
    voice.authorize(TRUSTED_ID)
    expect(voice.decideMediaRequest(mic({ mediaTypes: ['video'] }))).toBe(false)
    expect(voice.decideMediaRequest(mic({ mediaTypes: ['audio', 'video'] }))).toBe(false)
    expect(voice.decideMediaCheck({ ...mic(), mediaType: 'video' })).toBe(false)
    // A rejected video request must not consume the microphone grant.
    expect(voice.decideMediaRequest(mic())).toBe(true)
  })

  it('denies unknown origins, untrusted frames, other webContents and hidden windows', () => {
    const voice = policy()
    voice.authorize(TRUSTED_ID)
    expect(voice.decideMediaRequest(mic({ requestingUrl: 'https://evil.example/index.html', securityOrigin: 'https://evil.example' }))).toBe(false)
    expect(voice.decideMediaRequest(mic({ isMainFrame: false }))).toBe(false)
    expect(voice.decideMediaRequest(mic({ webContentsId: 8 }))).toBe(false)
    const hidden = policy({ visible: false })
    hidden.authorize(TRUSTED_ID)
    expect(hidden.decideMediaRequest(mic())).toBe(false)
  })

  it('always denies display capture', () => {
    const voice = policy()
    voice.authorize(TRUSTED_ID)
    expect(voice.decideDisplayCapture({ requestingUrl: `${RENDERER}/index.html`, isMainFrame: true })).toBe(false)
  })
})
