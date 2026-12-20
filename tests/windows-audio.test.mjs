import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const BACKEND = 'https://burmalda.uwu.nz:9443'
const SFU = 'wss://burmalda.uwu.nz:9443/burmalda-livekit'

function windowStub() {
  const sent = []
  return {
    sent,
    webContents: {
      id: 7,
      send: (channel, payload) => sent.push([channel, payload]),
      isDestroyed: () => false,
    },
    isDestroyed: () => false,
    isVisible: () => true,
  }
}

test('Windows backend fails closed on unsupported host even with environment overrides', async () => {
  const { createPlatformAudio } = require('../electron/platform-audio.cjs')
  assert.notEqual(process.platform, 'win32', 'this test exercises a non-Windows build host')
  process.env.BURMALDA_WINDOWS_AUDIO = '1'
  const backend = createPlatformAudio({ platform: 'win32' })
  assert.equal(backend.platform, 'win32')
  assert.equal(backend.bindable, false)
  assert.equal(backend.available(), false)
  assert.equal(backend.reason(), 'windows-audio-unavailable')
  assert.equal(backend.id, 'windows-process-audio')
  assert.equal(backend.sourceBound, true)
  await assert.rejects(() => backend.resolveWindowOwner('12345'), { code: 'windows-audio-unavailable' })

  const capture = backend.createCapture({ diagnostics: () => {}, ownPids: () => [1] })
  assert.deepEqual(await capture.list(), {
    available: false,
    streams: [],
    reason: 'windows-audio-unavailable',
  })
  await assert.rejects(() => capture.start({ mode: 'all' }), error => {
    assert.equal(error.code, 'windows-audio-unavailable')
    return true
  })
  assert.equal(await capture.stop(), undefined)
})

test('Windows audio selection is replaceable through one explicit adapter interface', () => {
  const { createPlatformAudio } = require('../electron/platform-audio.cjs')
  const fake = Object.freeze({
    platform: 'win32',
    bindable: false,
    available: () => true,
    reason: () => null,
    createCapture: () => { throw new Error('not invoked in this selection test') },
  })
  assert.equal(createPlatformAudio({ platform: 'win32', adapters: { win32: fake } }), fake)
  assert.equal(createPlatformAudio({ platform: 'win32' }).available(), false)
})

test('Linux keeps the PipeWire adapter selection and reason', () => {
  const { createPlatformAudio } = require('../electron/platform-audio.cjs')
  const backend = createPlatformAudio({ platform: 'linux' })
  assert.equal(backend.platform, 'linux')
  assert.equal(backend.bindable, true)
  assert.equal(backend.reason(), 'pipewire-tools-missing')
  assert.equal(typeof backend.available(), 'boolean')
  assert.equal(typeof backend.createCapture, 'function')
})

test('Windows share runtime starts video, refuses audio cleanly and never emits audio chunks', async () => {
  const { createPlatformAudio } = require('../electron/platform-audio.cjs')
  const { createShareRuntime } = require('../electron/share-runtime.cjs')
  const win = windowStub()
  const runtime = createShareRuntime({
    window: win,
    rendererOrigin: 'app://burmalda',
    getCall: async () => ({ state: 'active', self_state: 'joined' }),
    audioBackend: createPlatformAudio({ platform: 'win32' }),
    sourceProvider: async () => [{ id: 'screen:0:0', name: 'Entire screen', thumbnail: null }],
  })
  const frame = { parent: null, url: 'app://burmalda/index.html', origin: 'app://burmalda' }
  assert.equal(await runtime.begin('11111111-1111-4111-8111-111111111111', frame), true)
  const listedSources = await runtime.listSources(frame)
  assert.equal(listedSources.sources.length, 1)
  assert.equal(runtime.selectSource(listedSources.sources[0].token), true)
  const displayed = await runtime.handleDisplayRequest({
    frame, securityOrigin: 'app://burmalda', userGesture: true,
    videoRequested: true, audioRequested: false,
  })
  assert.equal(displayed.id, 'screen:0:0')
  assert.equal(runtime.status().videoStarted, true)
  assert.equal(runtime.status().active, true)

  const listed = await runtime.listAudio()
  assert.deepEqual(listed, {
    available: false,
    streams: [],
    reason: 'windows-audio-unavailable',
  })
  assert.equal('allToken' in listed, false)

  assert.deepEqual(await runtime.bindAudio(), { ok: false, reason: 'windows-audio-unavailable' })
  assert.deepEqual(await runtime.startAudio({ mode: 'all', tokens: ['not-issued'] }), {
    ok: false,
    reason: 'windows-audio-unavailable',
  })
  assert.deepEqual(await runtime.startAudio({ mode: 'single', tokens: ['not-issued'] }), {
    ok: false,
    reason: 'windows-audio-unavailable',
  })
  assert.equal(runtime.status().audioActive, false)
  assert.equal(runtime.status().audioStarting, false)
  assert.equal(runtime.status().videoStarted, true)
  assert.equal(win.sent.some(([channel]) => channel === 'share:audio-chunk'), false)
  await runtime.stop()
  assert.equal(runtime.status().active, false)
})

test('the packaged Windows display callback carries video only, never loopback or system audio', () => {
  const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8')
  const winAudio = readFileSync(new URL('../electron/windows-audio.cjs', import.meta.url), 'utf8')
  assert.ok(main.includes('callback(source ? { video: source } : null)'))
  assert.doesNotMatch(main, /callback\([^)]*audio/i)
  const winAudioCode = winAudio.replace(/^\s*\/\/.*$/gm, '')
  assert.doesNotMatch(winAudioCode, /loopback|system\s*audio|systemMix|setDisplayMediaRequestHandler|getDisplayMedia|getUserMedia/i)
  assert.match(winAudioCode, /'burmalda-audio\.exe'/)
  assert.match(winAudioCode, /shell: false/)
})

test('main is wired to the locked Windows runtime config and production endpoints live in one module', () => {
  const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8')
  assert.ok(main.includes("resolveRuntimeConfig({ platform: process.platform, packaged: app.isPackaged, env: process.env })"))
  assert.ok(main.includes('createNetworkPolicy({ sfu: SFU, devUrl: DEV_URL })'))
  assert.equal(main.includes("https://burmalda.uwu.nz"), false)
  assert.equal(main.includes('sfuConfig()'), false)
})

test('renderer keeps relative API calls and pins the call SFU origin to the main-process value', () => {
  const api = readFileSync(new URL('../src/lib/api.ts', import.meta.url), 'utf8')
  const voice = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
  const settings = readFileSync(new URL('../src/Settings.tsx', import.meta.url), 'utf8')
  assert.ok(api.includes('fetch(`/api${path}`'))
  assert.ok(api.includes("credentials: 'same-origin'"))
  assert.ok(voice.includes('new URL(media.url).origin !== new URL(bridgeInfo.voice.sfuUrl).origin'))
  assert.ok(settings.includes('info.backendOrigin') && settings.includes('info.voice.sfuUrl'))
  assert.equal(api.includes('burmalda.uwu.nz'), false)
})
