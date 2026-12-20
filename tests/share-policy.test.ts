import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const { createShareSessionPolicy } = require('../electron/share-policy.cjs') as {
  createShareSessionPolicy: (options: {
    rendererOrigin: string
    devUrl?: string
    trustedWebContentsId?: number
    isWindowVisible?: () => boolean
    now?: () => number
    sessionTtlMs?: number
  }) => {
    begin: (details: {
      webContentsId: number
      isMainFrame: boolean
      requestingUrl: string
      securityOrigin?: string
      callId: string
    }) => boolean
    offerSources: (webContentsId: number, sources: Array<{ id: string; name: string }>) => Array<{ token: string; name: string }>
    selectSource: (webContentsId: number, token: string) => boolean
    authorizeDisplay: (details: {
      webContentsId: number
      isMainFrame: boolean
      requestingUrl: string
      securityOrigin?: string
      userGesture: boolean
      videoRequested: boolean
      audioRequested: boolean
    }) => { sourceId: string; token: string } | null
    authorizeDisplayPermission: (details: {
      webContentsId: number
      isMainFrame: boolean
      requestingUrl: string
      securityOrigin?: string
      mediaTypes?: string[]
    }) => boolean
    markDisplayStarted: (webContentsId: number, token: string) => boolean
    audioAllowed: (webContentsId: number) => boolean
    stop: () => void
    status: () => { active: boolean; videoStarted: boolean; hasSelection: boolean }
  }
}

const ORIGIN = 'app://burmalda'
const ID = 7
const CALL = '11111111-1111-4111-8111-111111111111'

function policy(options: { visible?: boolean; now?: () => number; ttl?: number } = {}) {
  return createShareSessionPolicy({
    rendererOrigin: ORIGIN,
    trustedWebContentsId: ID,
    isWindowVisible: () => options.visible ?? true,
    now: options.now,
    sessionTtlMs: options.ttl,
  })
}

function begin(p: ReturnType<typeof policy>, overrides: Record<string, unknown> = {}) {
  return p.begin({
    webContentsId: ID,
    isMainFrame: true,
    requestingUrl: `${ORIGIN}/index.html`,
    securityOrigin: ORIGIN,
    callId: CALL,
    ...overrides,
  })
}

function display(p: ReturnType<typeof policy>, overrides: Record<string, unknown> = {}) {
  return p.authorizeDisplay({
    webContentsId: ID,
    isMainFrame: true,
    requestingUrl: `${ORIGIN}/index.html`,
    securityOrigin: ORIGIN,
    userGesture: true,
    videoRequested: true,
    audioRequested: false,
    ...overrides,
  })
}

function displayPermission(p: ReturnType<typeof policy>, overrides: Record<string, unknown> = {}) {
  return p.authorizeDisplayPermission({
    webContentsId: ID,
    isMainFrame: true,
    requestingUrl: `${ORIGIN}/index.html`,
    securityOrigin: ORIGIN,
    mediaTypes: ['video'],
    ...overrides,
  })
}

describe('desktop screen-share session boundary', () => {
  it('denies display capture before an explicit share session and selection', () => {
    const p = policy()
    expect(display(p)).toBeNull()
    expect(p.status()).toEqual({ active: false, videoStarted: false, hasSelection: false })
  })

  it('denies a session from a hidden window, a foreign origin or a subframe', () => {
    const hidden = policy({ visible: false })
    expect(begin(hidden)).toBe(false)
    const p = policy()
    expect(begin(p, { securityOrigin: 'https://evil.example' })).toBe(false)
    expect(begin(p, { requestingUrl: 'https://evil.example/' })).toBe(false)
    expect(begin(p, { isMainFrame: false })).toBe(false)
    expect(begin(p, { webContentsId: 99 })).toBe(false)
    expect(p.status().active).toBe(false)
  })

  it('requires a selected source and a real user gesture, and consumes the choice once', () => {
    const p = policy()
    expect(begin(p)).toBe(true)
    const offered = p.offerSources(ID, [
      { id: 'screen:1:0', name: 'Entire screen' },
      { id: 'window:2:0', name: 'Owned window' },
    ])
    expect(offered.map(item => item.name)).toEqual(['Entire screen', 'Owned window'])
    expect(offered[0].token).not.toBe('screen:1:0')
    // No selection yet.
    expect(display(p)).toBeNull()
    expect(p.selectSource(ID, 'not-a-token')).toBe(false)
    expect(p.selectSource(ID, offered[1].token)).toBe(true)
    // Invalid requests are refused and do not consume the pending choice.
    expect(display(p, { userGesture: false })).toBeNull()
    expect(display(p, { audioRequested: true })).toBeNull()
    expect(display(p, { videoRequested: false })).toBeNull()
    expect(display(p, { isMainFrame: false })).toBeNull()
    expect(display(p, { webContentsId: 99 })).toBeNull()
    expect(p.status().hasSelection).toBe(true)
    const grant = display(p)
    expect(grant).toMatchObject({ sourceId: 'window:2:0' })
    expect(p.status()).toMatchObject({ active: true, videoStarted: false })
    expect(p.markDisplayStarted(ID, grant?.token)).toBe(true)
    expect(p.status()).toMatchObject({ active: true, videoStarted: true })
    // One-shot: replay is refused, and the consumed token cannot be selected again.
    expect(display(p)).toBeNull()
    expect(p.markDisplayStarted(ID, grant?.token)).toBe(false)
    expect(p.selectSource(ID, offered[1].token)).toBe(false)
    expect(p.selectSource(ID, offered[0].token)).toBe(false)
  })

  it('grants the separate display-capture permission only once, after selection', () => {
    const p = policy()
    expect(displayPermission(p)).toBe(false)
    expect(begin(p)).toBe(true)
    const offered = p.offerSources(ID, [{ id: 'screen:1:0', name: 'Entire screen' }])
    expect(displayPermission(p)).toBe(false)
    expect(p.selectSource(ID, offered[0].token)).toBe(true)
    // Camera/mic-shaped or empty media type sets never authorize display capture.
    expect(displayPermission(p, { mediaTypes: [] })).toBe(false)
    expect(displayPermission(p, { mediaTypes: ['audio'] })).toBe(false)
    expect(displayPermission(p, { mediaTypes: ['video', 'audio'] })).toBe(false)
    expect(displayPermission(p, { isMainFrame: false })).toBe(false)
    expect(displayPermission(p, { webContentsId: 99 })).toBe(false)
    expect(displayPermission(p, { securityOrigin: 'https://evil.example' })).toBe(false)
    // The first valid display-capture request consumes the arm, but the selected
    // source stays bound until the display handler actually starts the capture.
    expect(displayPermission(p)).toBe(true)
    expect(displayPermission(p)).toBe(false)
    expect(p.status()).toMatchObject({ hasSelection: true, videoStarted: false })
  })

  it('expires the display-capture arm shortly after source selection', () => {
    let now = 1_000
    const p = policy({ now: () => now, ttl: 60_000 })
    expect(begin(p)).toBe(true)
    const offered = p.offerSources(ID, [{ id: 'screen:1:0', name: 'Entire screen' }])
    expect(p.selectSource(ID, offered[0].token)).toBe(true)
    now += 5_001
    expect(displayPermission(p)).toBe(false)
    expect(display(p)).toMatchObject({ sourceId: 'screen:1:0' })
  })

  it('refuses selected-app audio before video starts and after stop', () => {
    const p = policy()
    expect(begin(p)).toBe(true)
    expect(p.audioAllowed(ID)).toBe(false)
    const offered = p.offerSources(ID, [{ id: 'stream:3:0', name: 'Owned stream' }])
    expect(p.selectSource(ID, offered[0].token)).toBe(true)
    expect(p.audioAllowed(ID)).toBe(false)
    const grant = display(p)
    expect(grant).toMatchObject({ sourceId: 'stream:3:0' })
    expect(p.audioAllowed(ID)).toBe(false)
    expect(p.markDisplayStarted(ID, grant?.token)).toBe(true)
    expect(p.audioAllowed(ID)).toBe(true)
    expect(p.audioAllowed(99)).toBe(false)
    p.stop()
    expect(p.status().active).toBe(false)
    expect(p.audioAllowed(ID)).toBe(false)
    expect(display(p)).toBeNull()
  })

  it('expires an unused session and an unused source choice', () => {
    let now = 1_000
    const p = policy({ now: () => now, ttl: 5_000 })
    expect(begin(p)).toBe(true)
    const offered = p.offerSources(ID, [{ id: 'screen:1:0', name: 'Entire screen' }])
    now += 5_001
    expect(p.status().active).toBe(false)
    expect(p.selectSource(ID, offered[0].token)).toBe(false)
    expect(display(p)).toBeNull()
  })
})
