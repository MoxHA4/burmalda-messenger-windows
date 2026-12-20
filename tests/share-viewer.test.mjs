// Regression coverage for the Windows local screen-share viewer:
//  - normal mode keeps the existing local volume control obvious next to the player;
//  - native Fullscreen API on the viewer container, mouse-revealed top-right panel,
//    ~2 s idle hiding unless hovered/focused/adjusted, focus reveal, Esc/button exit;
//  - no duplicated audio controls, audio-only state stays reachable, no track loss side effects;
//  - isolated controlled renderer (real CallPanel + real CSS, synthetic mock controller,
//    synthetic canvas stream, headless Chromium) — not a Windows/Electron native claim.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUT = process.env.SHARE_VIEWER_OUT ? path.resolve(ROOT, process.env.SHARE_VIEWER_OUT) : null
const IDLE_MS = 2000

let server
let baseUrl
let browser
let bundleJs
let bundleCss

const source = name => readFileSync(path.join(ROOT, 'src', name), 'utf8')

before(async () => {
  const fontPlugin = {
    name: 'local-lato',
    setup(buildApi) {
      buildApi.onResolve({ filter: /^\/fonts\// }, args => ({
        path: path.join(ROOT, 'public', args.path.slice(1)),
      }))
    },
  }
  const { outputFiles } = await build({
    entryPoints: [path.join(ROOT, 'tests/share-viewer-harness.tsx')],
    bundle: true,
    write: false,
    jsx: 'automatic',
    target: 'es2022',
    outdir: path.join(ROOT, 'tests/.share-viewer-bundle'),
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [fontPlugin],
    loader: { '.ttf': 'dataurl' },
    logLevel: 'silent',
  })
  bundleJs = outputFiles.find(file => file.path.endsWith('.js'))?.text
  bundleCss = outputFiles.find(file => file.path.endsWith('.css'))?.text
  assert.ok(bundleJs, 'esbuild produced no JS bundle')
  assert.ok(bundleCss, 'esbuild produced no CSS bundle')

  const html = '<!doctype html><html lang="ru"><head><meta charset="utf-8">'
    + '<meta name="color-scheme" content="dark"><title>Share viewer harness</title>'
    + '<link rel="icon" href="data:,">'
    + '<style>.sv-shell{height:100dvh;overflow-y:auto;background:var(--bg);}</style>'
    + '<link rel="stylesheet" href="/app.css"></head><body><div id="root"></div>'
    + '<script type="module" src="/app.js"></script></body></html>'

  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    } else if (url.pathname === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(bundleJs)
    } else if (url.pathname === '/app.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      res.end(bundleCss)
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}/`

  browser = await chromium.launch({
    executablePath: chromium.executablePath(),
    headless: true,
    args: ['--no-sandbox', '--disable-gpu', '--mute-audio', '--force-device-scale-factor=1'],
  })
})

after(async () => {
  await browser?.close()
  await new Promise(resolve => server?.close(resolve))
})

async function openPage({ width = 1280, height = 800 } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
  const errors = []
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })
  await page.goto(baseUrl, { waitUntil: 'load' })
  await page.waitForFunction(() => window.__svReady === true && Boolean(document.querySelector('.voice-call')))
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(180)
  return { page, errors }
}

async function waitPanelVisible(page, timeout = 4000) {
  await page.waitForFunction(() => {
    const stage = document.querySelector('.voice-remote-stage')
    const panel = document.querySelector('.voice-remote-panel')
    return Boolean(stage && panel)
      && stage.getAttribute('data-chrome-idle') === 'false'
      && Number(getComputedStyle(panel).opacity) > 0.9
  }, null, { timeout })
}

async function waitPanelHidden(page, timeout = 4000) {
  await page.waitForFunction(() => {
    const panel = document.querySelector('.voice-remote-panel')
    return Boolean(panel) && Number(getComputedStyle(panel).opacity) < 0.05
  }, null, { timeout })
}

async function enterFullscreen(page) {
  await page.getByRole('button', { name: 'Во весь экран' }).click()
  await page.waitForFunction(
    () => document.fullscreenElement === document.querySelector('.voice-remote-stage'),
    null,
    { timeout: 5000 },
  )
}

async function panelGeometry(page) {
  return page.evaluate(() => {
    const stage = document.querySelector('.voice-remote-stage')
    const panel = document.querySelector('.voice-remote-panel')
    const stageRect = stage.getBoundingClientRect()
    const panelRect = panel.getBoundingClientRect()
    const style = getComputedStyle(panel)
    return {
      stage: { left: stageRect.left, top: stageRect.top, right: stageRect.right, bottom: stageRect.bottom, width: stageRect.width, height: stageRect.height },
      panel: { left: panelRect.left, top: panelRect.top, right: panelRect.right, bottom: panelRect.bottom, width: panelRect.width, height: panelRect.height },
      viewport: { width: innerWidth, height: innerHeight },
      opacity: Number(style.opacity),
      pointerEvents: style.pointerEvents,
      position: style.position,
      background: style.backgroundColor,
      borderRadius: getComputedStyle(stage).borderRadius,
      scrollWidth: document.documentElement.scrollWidth,
    }
  })
}

async function screenshot(page, name) {
  if (!OUT) return null
  mkdirSync(OUT, { recursive: true })
  await page.evaluate(() => document.fonts.ready)
  await page.waitForTimeout(200)
  const file = path.join(OUT, `${name}.png`)
  const bytes = await page.screenshot({ path: file })
  assert.ok(bytes.length > 10_000, `${name}: screenshot is suspiciously small (${bytes.length} bytes)`)
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${name}: not a PNG`)
  return file
}

test('viewer source keeps fullscreen lifecycle local and never stops or detaches the shared track', () => {
  assert.ok(existsSync(path.join(ROOT, 'src/ShareViewer.tsx')), 'ShareViewer component must exist')
  const viewer = source('ShareViewer.tsx')
  const panel = source('CallPanel.tsx')
  const css = readFileSync(path.join(ROOT, 'src/styles/share-viewer.css'), 'utf8')

  for (const marker of ['requestFullscreen', 'exitFullscreen', 'fullscreenchange', 'fullscreenElement', 'clearTimeout', 'removeEventListener']) {
    assert.ok(viewer.includes(marker), `ShareViewer must implement ${marker}`)
  }
  assert.ok(viewer.includes(String(IDLE_MS)), 'idle timeout constant must be 2000 ms')
  assert.doesNotMatch(viewer, /\.(?:stop|detach)\s*\(/, 'viewer must not stop or detach any track')
  assert.doesNotMatch(panel, /track\.(?:stop|detach)\s*\(/, 'CallPanel must not stop or detach the shared track')

  for (const label of ['Во весь экран', 'Выйти из полноэкранного режима', 'Громкость звука демонстрации', 'Заглушить только для вас']) {
    assert.ok(panel.includes(label) || viewer.includes(label), `missing allowed label: ${label}`)
  }
  assert.equal((panel.match(/function RemoteShareAudio/g) || []).length, 1, 'exactly one audio control definition')
  assert.ok(panel.includes('<ShareViewer'), 'CallPanel must render ShareViewer')
  assert.ok(panel.includes('videoRef={calls.remoteVideoRef}')
    || (panel.includes('videoRef=') && panel.includes('calls.remoteVideoRef')), 'viewer keeps the existing video ref')

  assert.ok(css.includes(':fullscreen'), 'viewer CSS must use native :fullscreen')
  assert.ok(css.includes('data-chrome-idle'), 'viewer CSS must hide idle chrome')
  assert.ok(css.includes('pointer-events: none'), 'idle panel must not intercept the video')
  assert.ok(css.includes('#') || css.includes('rgba('), 'viewer CSS must carry the dark/plum styling')
})

test('normal player: obvious single local volume control, independent setter, no audio duplicates, audio-only reachable', async () => {
  const { page, errors } = await openPage()

  // One player, one audio control, one fullscreen action — no duplicates.
  assert.equal(await page.locator('.voice-remote-stage').count(), 1)
  assert.equal(await page.locator('video.voice-remote-video').count(), 1)
  assert.equal(await page.locator('.voice-share-audio').count(), 1)
  assert.equal(await page.locator('.voice-remote-panel').count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Во весь экран' }).count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Выйти из полноэкранного режима' }).count(), 0)
  assert.equal(await page.getByRole('slider', { name: 'Громкость звука демонстрации' }).count(), 1)

  const videoAttrs = await page.locator('video.voice-remote-video').evaluate(video => ({
    muted: video.muted, autoplay: video.autoplay, playsInline: video.playsInline,
    readyState: video.readyState, hasStream: Boolean(video.srcObject),
  }))
  assert.equal(videoAttrs.muted, true)
  assert.equal(videoAttrs.autoplay, true)
  assert.equal(videoAttrs.playsInline, true)
  assert.equal(videoAttrs.hasStream, true)

  await page.locator('.voice-remote-panel').waitFor({ state: 'visible' })
  await waitPanelVisible(page)
  assert.ok((await page.locator('.voice-share-audio-label').textContent()).includes('Громкость звука демонстрации'))
  assert.equal(await page.locator('.voice-share-audio-value').textContent(), '65%')
  const slider = page.getByRole('slider', { name: 'Громкость звука демонстрации' })
  assert.equal(await slider.inputValue(), '65')

  // The panel is adjacent to the player in its upper-right corner and styled.
  const geo = await panelGeometry(page)
  assert.equal(geo.position, 'absolute')
  assert.equal(geo.borderRadius, '12px')
  assert.ok(geo.panel.left > geo.stage.left + geo.stage.width / 2, 'panel sits in the right half of the player')
  assert.ok(geo.stage.right - geo.panel.right <= 24, 'panel sits near the right edge')
  assert.ok(geo.panel.top - geo.stage.top >= 0 && geo.panel.top - geo.stage.top <= 24, 'panel sits near the top edge')
  assert.ok(geo.panel.bottom <= geo.stage.bottom, 'panel is not clipped by the player')
  assert.ok(geo.opacity > 0.9, 'normal-mode panel is always visible')
  assert.match(await page.locator('.voice-share-audio-label').evaluate(el => getComputedStyle(el).fontFamily), /Lato/)
  assert.equal(await page.evaluate(() => document.fonts.check('12px "Lato"')), true)
  assert.ok(geo.scrollWidth <= geo.viewport.width, 'no horizontal overflow')

  // Slider and mute use the local screen-share level only, never mic / voice levels.
  await slider.focus()
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(() => window.__sv.state().remoteShareLevel === 0.6)
  let events = await page.evaluate(() => window.__sv.events.slice())
  assert.ok(events.includes('calls:setRemoteShareLevel:0.6'), `slider setter event: ${events.join(',')}`)
  assert.equal(await page.locator('.voice-share-audio-value').textContent(), '60%')

  const mute = page.locator('.voice-share-audio-mute')
  assert.equal(await mute.getAttribute('aria-label'), 'Заглушить звук демонстрации локально')
  assert.equal(await mute.getAttribute('title'), 'Заглушить только для вас')
  await mute.click()
  await page.waitForFunction(() => window.__sv.state().remoteShareLevel === 0)
  assert.equal(await mute.getAttribute('aria-label'), 'Включить звук демонстрации')
  assert.equal(await page.locator('.voice-share-audio-value').textContent(), '0%')
  await mute.click()
  await page.waitForFunction(() => window.__sv.state().remoteShareLevel === 1)
  assert.equal(await mute.getAttribute('aria-label'), 'Заглушить звук демонстрации локально')

  events = await page.evaluate(() => window.__sv.events.slice())
  assert.ok(events.includes('calls:toggleRemoteShareMute'))
  assert.equal(events.filter(item => item === 'calls:toggleMute').length, 0, 'mic must stay untouched')
  assert.equal(events.filter(item => item.startsWith('calls:setPersonLevel')).length, 0, 'voice levels must stay untouched')
  assert.equal(events.filter(item => item === 'calls:stopShare').length, 0, 'share must stay live')

  // Audio absent: no local volume control, fullscreen action remains.
  await page.evaluate(() => window.__sv.set({ remoteShareAudio: false }))
  await page.waitForFunction(() => document.querySelectorAll('.voice-share-audio').length === 0)
  assert.equal(await page.locator('.voice-remote-stage').count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Во весь экран' }).count(), 1)
  assert.equal(await page.getByRole('slider', { name: 'Громкость звука демонстрации' }).count(), 0)

  // Audio track arrives before video: reachable standalone, still exactly one control.
  await page.evaluate(() => window.__sv.set({ remoteShare: null, remoteShareAudio: true }))
  await page.waitForFunction(() => document.querySelectorAll('.voice-remote-stage').length === 0)
  const standalone = page.locator('.voice-share-audio')
  await standalone.waitFor({ state: 'visible' })
  assert.equal(await standalone.count(), 1)
  assert.equal(await page.locator('.voice-remote-stage .voice-share-audio').count(), 0)
  assert.equal(await page.getByRole('slider', { name: 'Громкость звука демонстрации' }).count(), 1)
  const box = await standalone.boundingBox()
  assert.ok(box && box.width > 1 && box.height > 1 && box.x >= 0 && box.x + box.width <= 1280 + 1)
  const audioOnlySlider = page.getByRole('slider', { name: 'Громкость звука демонстрации' })
  await audioOnlySlider.focus()
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(() => window.__sv.state().remoteShareLevel === 0.95)
  events = await page.evaluate(() => window.__sv.events.slice())
  assert.ok(events.includes('calls:setRemoteShareLevel:0.95'))

  assert.deepEqual(errors, [])
  await page.close()
})

test('real fullscreen: panel appears in upper-right on pointer movement, hides after ~2 s, stays while hovered', async () => {
  const { page, errors } = await openPage()
  const videoHandle = await page.evaluateHandle(() => window.__sv.video())
  await enterFullscreen(page)

  // Entering fullscreen must not leave the clicked button focused: idle hides chrome.
  await waitPanelHidden(page)
  assert.equal(await page.locator('.voice-remote-stage').getAttribute('data-fullscreen'), 'true')
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true)

  const full = await panelGeometry(page)
  assert.ok(Math.abs(full.stage.width - full.viewport.width) <= 1, 'fullscreen stage spans viewport width')
  assert.ok(Math.abs(full.stage.height - full.viewport.height) <= 1, 'fullscreen stage spans viewport height')
  assert.equal(full.borderRadius, '0px')

  // Mouse movement reveals the panel in the upper-right.
  await page.mouse.move(520, 420)
  await waitPanelVisible(page)
  const shownAt = Date.now()
  const revealed = await panelGeometry(page)
  assert.ok(revealed.panel.left > revealed.viewport.width / 2, 'panel is in the upper-right half')
  assert.ok(revealed.viewport.width - revealed.panel.right <= 28, 'panel sits near the upper-right corner')
  assert.ok(revealed.panel.top >= 0 && revealed.panel.top <= 28, 'panel sits at the top')
  assert.ok(revealed.panel.bottom <= revealed.viewport.height, 'panel fits inside fullscreen')
  assert.equal(revealed.pointerEvents, 'auto')
  assert.ok(/rgba?\(/.test(revealed.background) && !/rgba\(0, 0, 0, 0\)/.test(revealed.background), 'panel has visible styled surface')

  // No movement while pointer is over video: hidden after about 2 seconds.
  await page.waitForFunction(
    () => document.querySelector('.voice-remote-stage')?.getAttribute('data-chrome-idle') === 'true',
    null,
    { timeout: IDLE_MS + 1800 },
  )
  const hiddenAfter = Date.now() - shownAt
  assert.ok(hiddenAfter >= IDLE_MS - 200, `idle hiding happened too early: ${hiddenAfter} ms`)
  assert.ok(hiddenAfter <= IDLE_MS + 900, `idle hiding happened too late: ${hiddenAfter} ms`)
  await waitPanelHidden(page)
  assert.equal((await panelGeometry(page)).pointerEvents, 'none')

  // Hovering the revealed panel keeps it open past the idle window.
  const box = await page.locator('.voice-remote-panel').boundingBox()
  assert.ok(box && box.width > 1 && box.height > 1)
  await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 24))
  await waitPanelVisible(page)
  await page.waitForTimeout(IDLE_MS + 450)
  assert.equal(await page.locator('.voice-remote-stage').getAttribute('data-chrome-idle'), 'false', 'hover must hold the panel')
  assert.ok((await panelGeometry(page)).opacity > 0.9)

  // Leaving the panel arms the idle timer again.
  await page.mouse.move(220, 420)
  await waitPanelVisible(page)
  const leaveAt = Date.now()
  await page.waitForFunction(
    () => document.querySelector('.voice-remote-stage')?.getAttribute('data-chrome-idle') === 'true',
    null,
    { timeout: IDLE_MS + 1800 },
  )
  const rehide = Date.now() - leaveAt
  assert.ok(rehide >= IDLE_MS - 200 && rehide <= IDLE_MS + 900, `rehide timing ${rehide} ms`)

  // Same video DOM node throughout; no stream side effects.
  assert.equal(await page.evaluate(el => el === window.__sv.video() && el.isConnected, videoHandle), true)
  assert.equal(await page.locator('video.voice-remote-video').count(), 1)
  assert.deepEqual((await page.evaluate(() => window.__sv.events.slice())).filter(item => item.startsWith('track:')), [])
  assert.deepEqual(await page.evaluate(() => window.__sv.streamTrackStates()), ['live'])
  assert.deepEqual(errors, [])

  await page.close()
})

test('keyboard focus reveals and holds the panel; Esc exits without stopping the stream', async () => {
  const { page, errors } = await openPage()
  const videoHandle = await page.evaluateHandle(() => window.__sv.video())
  await enterFullscreen(page)
  await waitPanelHidden(page)

  // Keyboard focus entering the hidden panel reveals it and keeps it open.
  await page.keyboard.press('Tab')
  await waitPanelVisible(page)
  assert.equal(await page.evaluate(() => document.querySelector('.voice-remote-panel').contains(document.activeElement)), true)
  await page.waitForTimeout(IDLE_MS + 350)
  assert.equal(await page.locator('.voice-remote-stage').getAttribute('data-chrome-idle'), 'false', 'focus must hold the panel')
  assert.ok((await panelGeometry(page)).opacity > 0.9)

  // Escape leaves fullscreen; normal inline mode is restored and controls remain.
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.fullscreenElement === null, null, { timeout: 3000 })
  await page.waitForFunction(() => document.querySelector('.voice-remote-stage')?.getAttribute('data-fullscreen') === 'false')
  assert.equal(await page.getByRole('button', { name: 'Выйти из полноэкранного режима' }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Во весь экран' }).count(), 1)
  await waitPanelVisible(page)
  assert.equal(await page.locator('.voice-remote-stage').getAttribute('data-chrome-idle'), 'false', 'normal mode is always visible')

  const after = await page.evaluate(() => ({
    events: window.__sv.events.slice(),
    trackStates: window.__sv.streamTrackStates(),
    ended: window.__sv.video()?.ended,
    paused: window.__sv.video()?.paused,
  }))
  assert.deepEqual(after.events.filter(item => item.startsWith('track:')), [], 'no track stop/detach on exit')
  assert.deepEqual(after.trackStates, ['live'], 'shared track stays live')
  assert.equal(after.ended, false)
  assert.equal(after.paused, false)
  assert.equal(await page.evaluate(el => el === window.__sv.video() && el.isConnected, videoHandle), true)
  assert.deepEqual(errors, [])

  await page.close()
})

test('explicit exit button leaves fullscreen without stopping the stream', async () => {
  const { page, errors } = await openPage()
  const videoHandle = await page.evaluateHandle(() => window.__sv.video())
  await enterFullscreen(page)
  await waitPanelHidden(page)
  await page.mouse.move(520, 420)
  await waitPanelVisible(page)

  const exit = page.getByRole('button', { name: 'Выйти из полноэкранного режима' })
  assert.equal(await exit.count(), 1)
  assert.equal(await exit.isVisible(), true)
  await exit.click()
  await page.waitForFunction(() => document.fullscreenElement === null, null, { timeout: 3000 })
  await page.waitForFunction(() => document.querySelector('.voice-remote-stage')?.getAttribute('data-fullscreen') === 'false')
  assert.equal(await page.getByRole('button', { name: 'Выйти из полноэкранного режима' }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Во весь экран' }).count(), 1)
  await waitPanelVisible(page)
  assert.equal(await page.evaluate(el => el === window.__sv.video() && el.isConnected, videoHandle), true)
  assert.deepEqual((await page.evaluate(() => window.__sv.events.slice())).filter(item => item.startsWith('track:')), [])
  assert.deepEqual(await page.evaluate(() => window.__sv.streamTrackStates()), ['live'])
  assert.equal(await page.evaluate(() => window.__sv.video().ended), false)
  assert.deepEqual(errors, [])

  await page.close()
})

test('holding the volume control keeps the fullscreen panel open even outside hover/focus; release re-arms idle', async () => {
  const { page, errors } = await openPage()
  await enterFullscreen(page)
  await waitPanelHidden(page)
  await page.mouse.move(520, 420)
  await waitPanelVisible(page)

  const slider = page.getByRole('slider', { name: 'Громкость звука демонстрации' })
  const box = await slider.boundingBox()
  assert.ok(box && box.width > 1 && box.height > 1)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  // Remove focus and leave the panel while the pointer is still held down:
  // only the "being adjusted" guard can keep the panel visible now.
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
  await page.mouse.move(240, 420)
  await page.waitForTimeout(IDLE_MS + 350)
  assert.equal(await page.locator('.voice-remote-stage').getAttribute('data-chrome-idle'), 'false', 'adjustment must hold the panel')
  assert.ok((await panelGeometry(page)).opacity > 0.9)

  await page.mouse.up()
  await page.waitForFunction(
    () => document.querySelector('.voice-remote-stage')?.getAttribute('data-chrome-idle') === 'true',
    null,
    { timeout: IDLE_MS + 1800 },
  )
  await waitPanelHidden(page)
  assert.deepEqual(errors, [])
  await page.close()
})

test('if fullscreen is denied, the inline player stays usable (tested fallback, not a native claim)', async () => {
  const { page, errors } = await openPage()
  await page.evaluate(() => {
    Object.defineProperty(Element.prototype, 'requestFullscreen', {
      configurable: true,
      value: () => Promise.reject(new Error('denied')),
    })
  })
  await page.getByRole('button', { name: 'Во весь экран' }).click()
  await page.waitForTimeout(180)
  assert.equal(await page.evaluate(() => document.fullscreenElement), null)
  assert.equal(await page.locator('.voice-remote-stage').getAttribute('data-fullscreen'), 'false')
  await waitPanelVisible(page)
  assert.equal(await page.getByRole('button', { name: 'Во весь экран' }).count(), 1)
  assert.equal(await page.locator('.voice-remote-panel').count(), 1)
  const slider = page.getByRole('slider', { name: 'Громкость звука демонстрации' })
  assert.equal(await slider.count(), 1)
  await slider.focus()
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(() => window.__sv.state().remoteShareLevel === 0.6)
  assert.ok((await page.evaluate(() => window.__sv.events.slice())).includes('calls:setRemoteShareLevel:0.6'))
  assert.deepEqual(errors, [])
  await page.close()
})

test('losing the video track while fullscreen cleans up fullscreen/timer and leaves audio reachable, not stopped', async () => {
  const { page, errors } = await openPage()
  await enterFullscreen(page)
  await waitPanelHidden(page)
  await page.mouse.move(520, 420)
  await waitPanelVisible(page)
  await page.evaluate(() => window.__sv.set({ remoteShare: null }))
  await page.waitForFunction(() => document.fullscreenElement === null, null, { timeout: 3000 })
  await page.waitForFunction(() => document.querySelectorAll('.voice-remote-stage').length === 0)
  const standalone = page.locator('.voice-share-audio')
  await standalone.waitFor({ state: 'visible' })
  assert.equal(await standalone.count(), 1)
  assert.equal(await page.locator('.voice-remote-stage .voice-share-audio').count(), 0)
  assert.equal(await page.getByRole('slider', { name: 'Громкость звука демонстрации' }).count(), 1)

  const afterLoss = await page.evaluate(() => ({
    events: window.__sv.events.slice(),
    trackStates: window.__sv.streamTrackStates(),
  }))
  assert.deepEqual(afterLoss.events.filter(item => item.startsWith('track:')), [], 'track must not be stopped/detached on loss')
  assert.deepEqual(afterLoss.trackStates, ['live'])

  // Let any stale idle timer fire; cleanup must not produce errors or UI changes.
  await page.waitForTimeout(IDLE_MS + 300)
  assert.deepEqual(errors, [])

  // Re-mounting the viewer moves the single audio control back into the player.
  await page.evaluate(() => window.__sv.set({ remoteShare: true }))
  await page.locator('.voice-remote-stage').waitFor({ state: 'visible' })
  assert.equal(await page.locator('.voice-share-audio').count(), 1)
  assert.equal(await page.locator('.voice-remote-stage .voice-share-audio').count(), 1)
  assert.equal(await page.getByRole('button', { name: 'Во весь экран' }).count(), 1)
  assert.deepEqual(errors, [])

  await page.close()
})

test('styled screenshots at 1280x800 and 900x620 from the isolated controlled renderer', async () => {
  const desktop = await openPage({ width: 1280, height: 800 })
  const page = desktop.page
  await waitPanelVisible(page)
  const normal = await panelGeometry(page)
  assert.ok(normal.panel.bottom <= normal.stage.bottom && normal.panel.left > normal.stage.left + normal.stage.width / 2)
  await screenshot(page, 'share-viewer-normal-1280x800')

  await enterFullscreen(page)
  await waitPanelHidden(page)
  await screenshot(page, 'share-viewer-fullscreen-idle-1280x800')
  await page.mouse.move(520, 420)
  await waitPanelVisible(page)
  const fullscreen = await panelGeometry(page)
  assert.ok(fullscreen.panel.left > fullscreen.viewport.width / 2 && fullscreen.viewport.width - fullscreen.panel.right <= 28)
  await screenshot(page, 'share-viewer-fullscreen-revealed-1280x800')
  assert.deepEqual(desktop.errors, [])
  await page.close()

  const narrow = await openPage({ width: 900, height: 620 })
  await waitPanelVisible(narrow.page)
  const compact = await panelGeometry(narrow.page)
  assert.ok(compact.panel.bottom <= compact.stage.bottom, '900x620: panel is not clipped')
  assert.ok(compact.panel.left >= compact.stage.left && compact.panel.right <= compact.stage.right)
  assert.ok(compact.scrollWidth <= compact.viewport.width, '900x620: no horizontal overflow')
  assert.ok((await narrow.page.locator('.voice-remote-label').boundingBox()).width > 1)
  await screenshot(narrow.page, 'share-viewer-normal-900x620')

  // Audio-only with no video remains visibly reachable at the compact size.
  await narrow.page.evaluate(() => window.__sv.set({ remoteShare: null, remoteShareAudio: true }))
  await narrow.page.waitForFunction(() => document.querySelectorAll('.voice-remote-stage').length === 0)
  await narrow.page.locator('.voice-share-audio').waitFor({ state: 'visible' })
  const box = await narrow.page.locator('.voice-share-audio').boundingBox()
  assert.ok(box && box.x >= 0 && box.x + box.width <= 900 + 1)
  await screenshot(narrow.page, 'share-viewer-audio-only-900x620')
  assert.deepEqual(narrow.errors, [])
  await narrow.page.close()
})
