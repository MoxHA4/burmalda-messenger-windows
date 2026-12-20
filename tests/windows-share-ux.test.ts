import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import SharePanel from '../src/SharePanel'
import type { VoiceCallController } from '../src/lib/voiceCall'

const NOTE = 'Звук приложений недоступен на этом устройстве. Демонстрация продолжится без звука.'
const OWNER_NOTE = 'Не удалось определить источник звука. Демонстрация продолжится без звука приложения.'

function calls(overrides: Record<string, unknown> = {}) {
  return {
    call: { state: 'active', self_state: 'joined' },
    e2ee: 'ready',
    sharing: false,
    shareBusy: false,
    sharePickerOpen: true,
    shareError: '',
    shareNotice: '',
    shareAudioNote: '',
    shareAudioActive: false,
    shareAudioOptIn: false,
    shareAudioAvailable: false,
    shareSourceBound: false,
    shareBindingAvailable: true,
    shareAudioMode: 'single',
    shareAudioChoice: '',
    shareApps: [],
    shareSources: [{ token: 'owned-screen', name: 'Entire screen', kind: 'screen', thumbnail: '' }],
    shareFirefoxPhase: 'idle',
    shareFirefoxSeconds: 0,
    ...overrides,
  } as unknown as VoiceCallController
}

describe('Windows share disabled UX (newer Ubuntu copy)', () => {
  it('defaults to video only and leaves Start available with the existing disabled audio copy', () => {
    const markup = renderToStaticMarkup(React.createElement(SharePanel, { calls: calls() }))
    expect(markup).toContain('Только видео')
    expect(markup).toContain('Микрофон работает отдельно.')
    const start = markup.match(/<button[^>]*aria-label="Начать демонстрацию"[^>]*>/)?.[0]
    expect(start).toBeDefined()
    expect(start).not.toContain('disabled=')
    const toggle = markup.match(/<input[^>]*aria-label="Передавать звук приложения"[^>]*>/)?.[0]
    expect(toggle).toBeDefined()
    expect(toggle).not.toContain('checked=')
  })

  it('shows unavailable audio and still allows video Start after opt-in', () => {
    const markup = renderToStaticMarkup(React.createElement(SharePanel, {
      calls: calls({ shareAudioOptIn: true, shareAudioAvailable: false, shareAudioNote: NOTE }),
    }))
    expect(markup).toContain('Звук демонстрации')
    expect(markup).toContain('Звук недоступен')
    expect(markup).toContain(NOTE)
    expect(markup).toContain('Без звука демонстрации')
    const start = markup.match(/<button[^>]*aria-label="Начать демонстрацию"[^>]*>/)?.[0]
    expect(start).toBeDefined()
    expect(start).not.toContain('disabled=')
  })

  it('keeps the live share labelled silent and displays the same note when audio is unavailable', () => {
    const markup = renderToStaticMarkup(React.createElement(SharePanel, {
      calls: calls({
        sharePickerOpen: false,
        sharing: true,
        shareAudioOptIn: true,
        shareAudioAvailable: false,
        shareAudioNote: NOTE,
      }),
    }))
    expect(markup).toContain('Остановить демонстрацию')
    expect(markup).toContain('Без звука')
    expect(markup).toContain(NOTE)
  })

  it('hides Firefox clip isolation without binding support and updates the caption grammar', () => {
    const props = { shareAudioOptIn: true, shareAudioAvailable: true, shareBindingAvailable: false, shareApps: [{ token: 'app', label: 'Firefox' }] }
    const view = (overrides = {}) => renderToStaticMarkup(React.createElement(SharePanel, { calls: calls({ ...props, ...overrides }) }))
    const single = view()
    expect(single).toContain('В эфир попадут все вкладки, звонки и уведомления приложения.')
    expect(single).not.toContain('Найти ролик')
    expect(single).not.toContain('Выберите приложение или ролик')
    expect(view({ shareBindingAvailable: true })).toContain('Найти ролик')
    expect(view({ shareBindingAvailable: true })).toContain('Выберите приложение или ролик')
    expect(view({ shareAudioMode: 'all' })).toContain('Новые приложения подключатся автоматически.')
  })

  it('renderer requests display video with audio:false and audio opt-in starts false', () => {
    const source = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
    expect(source).toContain('const [shareAudioOptIn, setShareAudioOptIn] = useState(false)')
    expect(source).toContain('audio: false,')
    expect(source).toContain(NOTE)
    expect(source).toContain('listed.sourceBound === true')
    expect(source).toContain("publishShareAudio(room, 'source', [],")
    expect(source).not.toContain('setShareAudioChoice(listed.streams[0]?.token')
  })
})

describe('Windows source-bound presentation audio UX', () => {
  it('selected display explains all third-party apps except Burmalda, with no independent selector', () => {
    const markup = renderToStaticMarkup(React.createElement(SharePanel, {
      calls: calls({
        shareSourceBound: true,
        shareAudioOptIn: true,
        shareAudioAvailable: true,
        shareApps: [],
        shareSources: [{ token: 'screen', name: 'Entire screen', kind: 'screen', thumbnail: '' }],
      }),
    }))
    expect(markup).toContain('Звук всех приложений, кроме Бурмалды')
    expect(markup).not.toContain('Весь компьютер')
    expect(markup).not.toContain('Одно приложение')
    expect(markup).not.toContain('Найти ролик')
    expect(markup).not.toContain('Приложение со звуком')
    const start = markup.match(/<button[^>]*aria-label="Начать демонстрацию"[^>]*>/)?.[0]
    expect(start).toBeDefined()
    expect(start).not.toContain('disabled=')
  })

  it('selected application window explains only that app audio and has no whole-computer override', () => {
    const markup = renderToStaticMarkup(React.createElement(SharePanel, {
      calls: calls({
        shareSourceBound: true,
        shareAudioOptIn: true,
        shareAudioAvailable: true,
        shareApps: [],
        shareSources: [{ token: 'win', name: 'Film', kind: 'window', thumbnail: '' }],
      }),
    }))
    expect(markup).toContain('Только звук выбранного приложения')
    expect(markup).toContain('Звук демонстрации')
    expect(markup).not.toContain('Весь компьютер')
    expect(markup).not.toContain('Одно приложение')
    expect(markup).not.toContain('Звук всех приложений, кроме Бурмалды')
    expect(markup).not.toContain('Приложение со звуком')
    expect(markup).not.toContain('Найти ролик')
  })

  it('owner resolution failure keeps video sharing and shows the parent-authored fallback note', () => {
    const markup = renderToStaticMarkup(React.createElement(SharePanel, {
      calls: calls({
        sharePickerOpen: false,
        sharing: true,
        shareSourceBound: true,
        shareAudioOptIn: true,
        shareAudioAvailable: true,
        shareAudioActive: false,
        shareAudioNote: OWNER_NOTE,
      }),
    }))
    expect(markup).toContain('Остановить демонстрацию')
    expect(markup).toContain('Без звука')
    expect(markup).toContain(OWNER_NOTE)
    const source = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
    expect(source).toContain(OWNER_NOTE)
    expect(source).toContain("reason === 'source-owner-unavailable'")
  })

  it('source-bound UI never renders legacy app-list controls even if streams data is present', () => {
    const markup = renderToStaticMarkup(React.createElement(SharePanel, {
      calls: calls({
        shareSourceBound: true,
        shareAudioOptIn: true,
        shareAudioAvailable: true,
        shareApps: [{ token: 'app', label: 'Firefox' }],
        shareSources: [{ token: 'screen', name: 'Entire screen', kind: 'screen', thumbnail: '' }],
      }),
    }))
    expect(markup).not.toContain('Firefox')
    expect(markup).not.toContain('Одно приложение')
    expect(markup).toContain('Звук всех приложений, кроме Бурмалды')
  })
})
