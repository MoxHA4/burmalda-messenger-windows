import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const runtime = require('../electron/runtime-config.cjs')

const BACKEND = 'https://burmalda.uwu.nz:9443'
const SFU = 'wss://burmalda.uwu.nz:9443/burmalda-livekit'

test('packaged Windows locks production backend and SFU, ignoring portable env overrides', () => {
  const config = runtime.resolveRuntimeConfig({
    platform: 'win32',
    packaged: true,
    env: {
      BURMALDA_BACKEND_URL: 'https://evil.example',
      BURMALDA_SFU_URL: 'wss://evil.example/sfu',
      BURMALDA_RENDERER_URL: 'http://127.0.0.1:5173',
      BURMALDA_SHARE_TEST_WINDOW: '1',
      BURMALDA_DIAGNOSTICS_LOG: '/tmp/leak.log',
    },
  })
  assert.equal(config.locked, true)
  assert.equal(config.backend, BACKEND)
  assert.equal(config.sfu.url, SFU)
  assert.equal(config.sfu.origin, 'wss://burmalda.uwu.nz:9443')
  assert.equal(config.sfu.prefix, '/burmalda-livekit')
  assert.equal(config.devUrl, '')
  assert.equal(config.testSourceWindow, false)
  assert.equal(config.diagnostics, '')
})

test('packaged Windows provides the same production defaults with an empty environment', () => {
  const config = runtime.resolveRuntimeConfig({ platform: 'win32', packaged: true, env: {} })
  assert.equal(config.backend, BACKEND)
  assert.equal(config.sfu.url, SFU)
  assert.equal(config.devUrl, '')
})

test('unpackaged Linux keeps the verified launcher-driven defaults and overrides', () => {
  const defaults = runtime.resolveRuntimeConfig({ platform: 'linux', packaged: false, env: {} })
  assert.equal(defaults.locked, false)
  assert.equal(defaults.backend, 'https://burmalda.uwu.nz')
  assert.equal(defaults.sfu, null)
  assert.equal(defaults.devUrl, '')
  assert.equal(defaults.testSourceWindow, false)

  const overridden = runtime.resolveRuntimeConfig({
    platform: 'linux',
    packaged: false,
    env: {
      BURMALDA_BACKEND_URL: BACKEND,
      BURMALDA_SFU_URL: SFU,
      BURMALDA_RENDERER_URL: 'http://127.0.0.1:5173',
      BURMALDA_SHARE_TEST_WINDOW: '1',
    },
  })
  assert.equal(overridden.backend, BACKEND)
  assert.equal(overridden.sfu.url, SFU)
  assert.equal(overridden.devUrl, 'http://127.0.0.1:5173')
  assert.equal(overridden.testSourceWindow, true)
})

test('invalid Linux overrides still fail closed', () => {
  assert.throws(() => runtime.resolveRuntimeConfig({
    platform: 'linux', packaged: false, env: { BURMALDA_BACKEND_URL: 'https://user:pass@example.test' },
  }), /credentials/)
  assert.throws(() => runtime.resolveRuntimeConfig({
    platform: 'linux', packaged: false, env: { BURMALDA_BACKEND_URL: 'https://example.test/path' },
  }), /origin without path/)
  assert.throws(() => runtime.resolveRuntimeConfig({
    platform: 'linux', packaged: false, env: { BURMALDA_SFU_URL: 'ws://example.test' },
  }), /loopback-only/)
  assert.throws(() => runtime.resolveRuntimeConfig({
    platform: 'linux', packaged: false, env: { BURMALDA_SFU_URL: 'wss://example.test/sfu?x=1' },
  }), /query\/hash/)
})

test('packaged Windows preserves the app://burmalda origin allowlist and the single SFU path', () => {
  const config = runtime.resolveRuntimeConfig({ platform: 'win32', packaged: true, env: {} })
  const policy = runtime.createNetworkPolicy({ sfu: config.sfu, devUrl: config.devUrl })

  assert.equal(policy.isAllowedPage('app://burmalda/index.html'), true)
  assert.equal(policy.isAllowedPage('app://burmalda'), true)
  assert.equal(policy.isAllowedPage('https://burmalda.uwu.nz:9443/'), false)
  assert.equal(policy.isAllowedPage('app://burmalda.evil/index.html'), false)
  assert.equal(policy.isAllowedPage('http://127.0.0.1:5173/'), false)

  assert.equal(policy.isAllowedRequest('app://burmalda/assets/index.js'), true)
  assert.equal(policy.isAllowedRequest(SFU + '/rtc'), true)
  assert.equal(policy.isAllowedRequest(SFU + '/rtc/abc'), true)
  assert.equal(policy.isAllowedRequest(SFU), false)
  assert.equal(policy.isAllowedRequest(SFU + '/rtc-evil'), false)
  assert.equal(policy.isAllowedRequest('wss://evil.example/rtc'), false)
  assert.equal(policy.isAllowedRequest('https://burmalda.uwu.nz:9443/api/health'), false)
  assert.equal(policy.isAllowedRequest('http://127.0.0.1:5173/@vite/client'), false)
  assert.equal(policy.isAllowedRequest('ws://127.0.0.1:5173/'), false)

  const headers = policy.securityHeaders('text/html; charset=utf-8')
  assert.match(headers['content-security-policy'], /connect-src 'self' https:\/\/burmalda\.uwu\.nz:9443 wss:\/\/burmalda\.uwu\.nz:9443/)
  assert.equal(headers['x-content-type-options'], 'nosniff')
})

test('unpackaged Linux origin policy still accepts its loopback dev URL and SFU', () => {
  const config = runtime.resolveRuntimeConfig({
    platform: 'linux',
    packaged: false,
    env: {
      BURMALDA_BACKEND_URL: BACKEND,
      BURMALDA_SFU_URL: 'ws://127.0.0.1:7880',
      BURMALDA_RENDERER_URL: 'http://127.0.0.1:5173',
    },
  })
  const policy = runtime.createNetworkPolicy({ sfu: config.sfu, devUrl: config.devUrl })
  assert.equal(policy.isAllowedPage('http://127.0.0.1:5173/index.html'), true)
  assert.equal(policy.isAllowedRequest('http://127.0.0.1:5173/@vite/client'), true)
  assert.equal(policy.isAllowedRequest('ws://127.0.0.1:5173/'), true)
  assert.equal(policy.isAllowedRequest('ws://127.0.0.1:7880/rtc'), true)
  assert.equal(policy.isAllowedRequest('ws://127.0.0.1:7880/other'), false)
  assert.equal(policy.isAllowedRequest('ws://127.0.0.1:7881/rtc'), false)
})
