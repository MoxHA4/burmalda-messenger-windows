import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import SharePanel from '../src/SharePanel'
import type { VoiceCallController } from '../src/lib/voiceCall'

const require = createRequire(import.meta.url)
const { parseStreams } = require('../electron/share-audio.cjs') as {
  parseStreams: (raw: string, ownPids?: Iterable<number>) => Array<{ app: string; media: string }>
}

function node(id: number, app: string, media: string, role: string, pid?: number, clientId?: number) {
  return {
    id,
    type: 'PipeWire:Interface:Node',
    info: {
      state: 'running',
      props: {
        'media.class': 'Stream/Output/Audio',
        'object.serial': id + 100,
        'node.name': `owned-${id}`,
        'application.name': app,
        'media.name': media,
        'media.role': role,
        ...(pid === undefined ? {} : { 'application.process.id': String(pid) }),
        ...(clientId === undefined ? {} : { 'client.id': clientId }),
      },
    },
  }
}

describe('public share-audio triage regressions', () => {
  it('requires an identified owner and includes third-party calls with other playback', () => {
    const listed = parseStreams(JSON.stringify([
      node(1, 'Discord', 'Call', 'Communication', 101),
      node(2, 'Firefox', 'WebRTC/WS', 'Production', 102),
      node(3, 'UnknownCall', 'Call', 'Communication'),
      node(4, 'UnknownPlayer', 'Song', 'Production'),
    ]))
    expect(listed.map(stream => stream.app).sort()).toEqual(['Discord', 'Firefox'])
  })

  it('omits playback owned by this Electron process tree without name-based app bans', () => {
    const listed = parseStreams(JSON.stringify([
      node(1, 'PipeWire ALSA [electron]', 'ALSA Playback', 'Production', undefined, 70),
      node(2, 'PipeWire ALSA [chrome]', 'ALSA Playback', 'Production', undefined, 71),
      node(3, 'Firefox', 'WebRTC/WS', 'Production', 44),
      { id: 70, type: 'PipeWire:Interface:Client', info: { props: { 'application.process.id': '42' } } },
      { id: 71, type: 'PipeWire:Interface:Client', info: { props: { 'application.process.id': '43' } } },
    ]), [42])
    expect(listed.map(stream => stream.app).sort()).toEqual(['Firefox', 'PipeWire ALSA [chrome]'])

    const runtimeSource = readFileSync(new URL('../electron/share-runtime.cjs', import.meta.url), 'utf8')
    expect(runtimeSource).toContain('getAppMetrics')
    expect(runtimeSource).toContain('ownPids')
  })

  it('requires an explicit audio choice instead of silently selecting the first listed stream', () => {
    const controllerSource = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
    expect(controllerSource).not.toContain("setShareAudioChoice(listed.streams[0]?.token || '')")

    const calls = {
      call: { state: 'active', self_state: 'joined' },
      e2ee: 'ready',
      shareSources: [{ token: 'owned-screen', name: 'Owned screen', kind: 'screen', thumbnail: '' }],
      shareAudioMode: 'single',
      sharePickerOpen: true,
      shareAudioOptIn: true,
      shareAudioAvailable: true,
      shareAudioChoice: '',
      shareApps: [{ token: 'owned-firefox', label: 'Firefox — WebRTC/WS' }],
    } as unknown as VoiceCallController
    const markup = renderToStaticMarkup(React.createElement(SharePanel, { calls }))
    const choice = markup.match(/<input[^>]*name="share-app"[^>]*>/)?.[0]
    expect(choice).toBeDefined()
    expect(choice).not.toContain('checked=')
    expect(markup.match(/<button[^>]*aria-label="Начать демонстрацию"[^>]*>/)?.[0]).toContain('disabled=')
  })

  it('allows a video-only start when no safe application audio stream exists', () => {
    const calls = {
      call: { state: 'active', self_state: 'joined' },
      e2ee: 'ready',
      shareSources: [{ token: 'owned-screen', name: 'Owned screen', kind: 'screen', thumbnail: '' }],
      sharePickerOpen: true,
      shareAudioOptIn: true,
      shareAudioAvailable: true,
      shareAudioChoice: '',
      shareApps: [],
    } as unknown as VoiceCallController
    const markup = renderToStaticMarkup(React.createElement(SharePanel, { calls }))
    const start = markup.match(/<button[^>]*aria-label="Начать демонстрацию"[^>]*>/)?.[0]
    expect(start).toBeDefined()
    expect(start).not.toContain('disabled=')
  })

  it('applies mute requested while an earlier microphone enable is still in flight', async () => {
    const source = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
    const marker = '  const setMic = useCallback(async (room: Room) => {'
    const start = source.indexOf(marker)
    expect(start).toBeGreaterThanOrEqual(0)
    const bodyStart = start + marker.length
    const end = source.indexOf('\n  }, [])', bodyStart)
    expect(end).toBeGreaterThan(bodyStart)
    const body = source.slice(bodyStart, end)
    const transpiled = ts.transpileModule(`async function applyMic(room: Room) {${body}\n}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText

    const callRef = { current: { state: 'active', self_state: 'joined' } }
    const answeredRef = { current: true }
    const readyRef = { current: true }
    const mutedRef = { current: false }
    const publishingRef = { current: false }
    const micQueueRef = { current: Promise.resolve() }
    const bridge = () => ({ authorizeMicrophone: async () => true })
    const canPublishVoice = ({ callActive, e2eeReady, muted, roomPresent, micAuthorized }: Record<string, boolean>) =>
      callActive && e2eeReady && !muted && roomPresent && micAuthorized
    let finishEnable: (() => void) | undefined
    let enabled = false
    const calls: boolean[] = []
    const room = {
      localParticipant: {
        setMicrophoneEnabled: vi.fn((next: boolean) => {
          calls.push(next)
          if (!next) {
            enabled = false
            return Promise.resolve()
          }
          return new Promise<void>(resolve => {
            finishEnable = () => { enabled = true; resolve() }
          })
        }),
      },
    }
    const roomRef = { current: room }
    const applyMic = compileFunction(`${transpiled}\nreturn applyMic`, [
      'callRef', 'answeredRef', 'roomRef', 'readyRef', 'mutedRef', 'publishingRef', 'micQueueRef',
      'bridge', 'canPublishVoice', 'setError', 'mediaError', 'setE2ee', 'setE2eeError', 'E2EE_ERROR',
    ])(
      callRef, answeredRef, roomRef, readyRef, mutedRef, publishingRef, micQueueRef,
      bridge, canPublishVoice, vi.fn(), vi.fn(), vi.fn(), vi.fn(), 'e2ee-error',
    )

    const enabling = applyMic(room)
    await vi.waitFor(() => expect(calls).toEqual([true]))
    mutedRef.current = true // toggleMute updates the ref before awaiting the same setMic callback.
    const muting = applyMic(room)
    expect(finishEnable).toBeDefined()
    finishEnable!()
    await Promise.all([enabling, muting])

    expect(calls[calls.length - 1]).toBe(false)
    expect(enabled).toBe(false)
    expect(publishingRef.current).toBe(false)
  })

  it('does not enable a stale room while microphone authorization is in flight', async () => {
    const source = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
    const marker = '  const setMic = useCallback(async (room: Room) => {'
    const start = source.indexOf(marker)
    const bodyStart = start + marker.length
    const end = source.indexOf('\n  }, [])', bodyStart)
    const body = source.slice(bodyStart, end)
    const transpiled = ts.transpileModule(`async function applyMic(room: Room) {${body}\n}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText

    const callRef = { current: { state: 'active', self_state: 'joined' } }
    const answeredRef = { current: true }
    const readyRef = { current: true }
    const mutedRef = { current: false }
    const publishingRef = { current: false }
    const micQueueRef = { current: Promise.resolve() }
    let grantStarted = false
    let finishGrant: (() => void) | undefined
    const bridge = () => ({
      authorizeMicrophone: async () => {
        grantStarted = true
        return new Promise<boolean>(resolve => { finishGrant = () => resolve(true) })
      },
    })
    const canPublishVoice = ({ callActive, e2eeReady, muted, roomPresent, micAuthorized }: Record<string, boolean>) =>
      callActive && e2eeReady && !muted && roomPresent && micAuthorized
    const calls: boolean[] = []
    const room = {
      localParticipant: {
        setMicrophoneEnabled: vi.fn(async (next: boolean) => { calls.push(next) }),
      },
    }
    const roomRef: { current: unknown } = { current: room }
    const applyMic = compileFunction(`${transpiled}\nreturn applyMic`, [
      'callRef', 'answeredRef', 'roomRef', 'readyRef', 'mutedRef', 'publishingRef', 'micQueueRef',
      'bridge', 'canPublishVoice', 'setError', 'mediaError', 'setE2ee', 'setE2eeError', 'E2EE_ERROR',
    ])(
      callRef, answeredRef, roomRef, readyRef, mutedRef, publishingRef, micQueueRef,
      bridge, canPublishVoice, vi.fn(), vi.fn(), vi.fn(), vi.fn(), 'e2ee-error',
    )

    const applying = applyMic(room)
    await vi.waitFor(() => expect(grantStarted).toBe(true))
    roomRef.current = null // teardown changes the authoritative room before permission resolves.
    finishGrant!()
    await applying

    expect(calls).toEqual([])
    expect(publishingRef.current).toBe(false)
  })

  it('disables a late microphone enable after its room becomes stale', async () => {
    const source = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
    const marker = '  const setMic = useCallback(async (room: Room) => {'
    const start = source.indexOf(marker)
    const bodyStart = start + marker.length
    const end = source.indexOf('\n  }, [])', bodyStart)
    const body = source.slice(bodyStart, end)
    const transpiled = ts.transpileModule(`async function applyMic(room: Room) {${body}\n}`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText

    const callRef = { current: { state: 'active', self_state: 'joined' } }
    const answeredRef = { current: true }
    const readyRef = { current: true }
    const mutedRef = { current: false }
    const publishingRef = { current: false }
    const micQueueRef = { current: Promise.resolve() }
    const bridge = () => ({ authorizeMicrophone: async () => true })
    const canPublishVoice = ({ callActive, e2eeReady, muted, roomPresent, micAuthorized }: Record<string, boolean>) =>
      callActive && e2eeReady && !muted && roomPresent && micAuthorized
    let finishEnable: (() => void) | undefined
    let enabled = false
    const calls: boolean[] = []
    const room = {
      localParticipant: {
        setMicrophoneEnabled: vi.fn((next: boolean) => {
          calls.push(next)
          if (!next) {
            enabled = false
            return Promise.resolve()
          }
          return new Promise<void>(resolve => {
            finishEnable = () => { enabled = true; resolve() }
          })
        }),
      },
    }
    const roomRef: { current: unknown } = { current: room }
    const applyMic = compileFunction(`${transpiled}\nreturn applyMic`, [
      'callRef', 'answeredRef', 'roomRef', 'readyRef', 'mutedRef', 'publishingRef', 'micQueueRef',
      'bridge', 'canPublishVoice', 'setError', 'mediaError', 'setE2ee', 'setE2eeError', 'E2EE_ERROR',
    ])(
      callRef, answeredRef, roomRef, readyRef, mutedRef, publishingRef, micQueueRef,
      bridge, canPublishVoice, vi.fn(), vi.fn(), vi.fn(), vi.fn(), 'e2ee-error',
    )

    const applying = applyMic(room)
    await vi.waitFor(() => expect(calls).toEqual([true]))
    roomRef.current = null
    finishEnable!()
    await applying

    expect(calls).toEqual([true, false])
    expect(enabled).toBe(false)
    expect(publishingRef.current).toBe(false)
  })
})
