// Use a local canvas stream without Electron, accounts or capture permissions.
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import CallPanel from '../src/CallPanel'
import '../src/styles/design.css'
import '../src/styles/core.css'

const ME = '00000000-0000-4000-8000-000000000001'
const PEER = '00000000-0000-4000-8000-000000000002'
const PEER_IDENTITY = 'media-peer'

type HarnessState = {
  remoteShare: boolean
  remoteShareAudio: boolean
  remoteShareLevel: number
}

const events: string[] = []
const mockTrack = {
  attach() { events.push('track:attach') },
  detach() { events.push('track:detach') },
  stop() { events.push('track:stop') },
}

function paintStage(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.fillStyle = '#120c1c'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const bg = ctx.createLinearGradient(0, 0, canvas.width, canvas.height)
  bg.addColorStop(0, '#241733')
  bg.addColorStop(0.55, '#120c1c')
  bg.addColorStop(1, '#08060d')
  ctx.fillStyle = bg
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  // Synthetic "shared screen": a calm app window with sidebar and messages.
  ctx.fillStyle = 'rgba(10, 7, 14, 0.92)'
  ctx.strokeStyle = 'rgba(202, 183, 232, 0.22)'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.roundRect(140, 80, 1000, 560, 22)
  ctx.fill()
  ctx.stroke()
  ctx.fillStyle = '#0b0810'
  ctx.beginPath()
  ctx.roundRect(141, 81, 250, 558, [22, 0, 0, 22])
  ctx.fill()
  ctx.fillStyle = 'rgba(202, 183, 232, 0.12)'
  ctx.fillRect(391, 81, 1, 558)
  ctx.fillStyle = '#cab7e8'
  ctx.font = '600 28px Lato, "Segoe UI", sans-serif'
  ctx.fillText('burmalda', 185, 145)
  ctx.fillStyle = '#d2cdd6'
  ctx.font = '500 20px Lato, "Segoe UI", sans-serif'
  const rows = ['Мира Соколова', 'Артём Лебедев', 'Полина Ветрова', 'Даня Орлов']
  rows.forEach((name, index) => {
    const y = 215 + index * 84
    ctx.fillStyle = index === 0 ? 'rgba(202, 183, 232, 0.14)' : 'rgba(255, 255, 255, 0.03)'
    ctx.beginPath()
    ctx.roundRect(165, y - 42, 200, 66, 12)
    ctx.fill()
    ctx.fillStyle = index === 0 ? '#faf9fb' : '#c9c3d1'
    ctx.fillText(name, 182, y - 2)
    ctx.fillStyle = '#87818b'
    ctx.font = '400 15px Lato, "Segoe UI", sans-serif'
    ctx.fillText(index === 0 ? 'Демонстрация экрана' : 'Сообщение', 182, y + 17)
    ctx.font = '500 20px Lato, "Segoe UI", sans-serif'
  })
  ctx.fillStyle = '#faf9fb'
  ctx.font = '600 26px Lato, "Segoe UI", sans-serif'
  ctx.fillText('Мира Соколова', 440, 150)
  const bubbles = [
    [440, 220, 470, 'Смотри, новый макет звонка'],
    [710, 320, 400, 'Панель громкости теперь рядом с видео'],
    [440, 420, 520, 'И полноэкранный режим с кнопкой выхода'],
  ] as const
  for (const [x, y, width, text] of bubbles) {
    ctx.fillStyle = x === 440 ? 'rgba(202, 183, 232, 0.12)' : 'rgba(255, 255, 255, 0.055)'
    ctx.strokeStyle = 'rgba(202, 183, 232, 0.12)'
    ctx.beginPath()
    ctx.roundRect(x, y, width, 68, 18)
    ctx.fill()
    ctx.stroke()
    ctx.fillStyle = '#e9e2f2'
    ctx.font = '500 21px Lato, "Segoe UI", sans-serif'
    ctx.fillText(text, x + 24, y + 43)
  }
  ctx.fillStyle = 'rgba(202, 183, 232, 0.10)'
  ctx.beginPath()
  ctx.roundRect(440, 540, 660, 60, 18)
  ctx.fill()
  ctx.fillStyle = '#9c96a0'
  ctx.font = '400 20px Lato, "Segoe UI", sans-serif'
  ctx.fillText('Сообщение…', 468, 578)
}

function Harness() {
  const [state, setState] = useState<HarnessState>({
    remoteShare: true,
    remoteShareAudio: true,
    remoteShareLevel: 0.65,
  })
  const stateRef = useRef(state)
  stateRef.current = state
  const audioHostRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)

  useEffect(() => {
    window.__sv = {
      events,
      state: () => stateRef.current,
      set: (patch: Partial<HarnessState>) => setState(previous => ({ ...previous, ...patch })),
      video: () => videoRef.current,
      streamTrackStates: () => streamRef.current?.getVideoTracks().map(track => track.readyState) ?? [],
    }
    window.__svReady = true
  }, [])

  useEffect(() => {
    const video = videoRef.current
    if (!state.remoteShare || !video) return
    let cancelled = false
    const attach = async () => {
      await document.fonts.ready.catch(() => undefined)
      if (cancelled) return
      if (!streamRef.current) {
        const canvas = document.createElement('canvas')
        canvas.width = 1280
        canvas.height = 720
        const stream = canvas.captureStream(1)
        streamRef.current = stream
        paintStage(canvas)
        const frameTrack = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined
        frameTrack?.requestFrame?.()
      }
      video.srcObject = streamRef.current
      void video.play().catch(() => undefined)
    }
    void attach()
    return () => {
      cancelled = true
      if (video.srcObject === streamRef.current) video.srcObject = null
    }
  }, [state.remoteShare])

  const calls = {
    user: { id: ME, username: 'me', display_name: 'Я Тестовый' },
    call: {
      id: 'call-fixture',
      conversation_id: 'conversation-fixture',
      kind: 'direct',
      title: 'Мира Соколова',
      state: 'active',
      self_state: 'joined',
      participants: [
        { user: { id: ME, username: 'me', display_name: 'Я Тестовый' }, state: 'joined', identity: 'media-me', self: true },
        { user: { id: PEER, username: 'mira', display_name: 'Мира Соколова' }, state: 'joined', identity: PEER_IDENTITY, self: false },
      ],
      screen_share_owner: PEER,
      can_accept: false,
      can_decline: false,
      can_cancel: false,
      can_end: true,
      can_leave: true,
    },
    phase: 'connected',
    e2ee: 'ready',
    e2eeError: '',
    muted: false,
    error: '',
    notice: '',
    needAudio: false,
    busy: false,
    speaking: [],
    audioHost: audioHostRef,
    sharing: false,
    shareBusy: false,
    sharePickerOpen: false,
    shareSources: [],
    shareApps: [],
    shareAudioAvailable: false,
    shareSourceBound: false,
    shareBindingAvailable: false,
    shareAudioOptIn: false,
    shareAudioMode: 'single',
    shareAudioChoice: '',
    shareFirefoxPhase: 'idle',
    shareFirefoxSeconds: 0,
    shareAudioActive: false,
    shareAudioNote: '',
    shareError: '',
    shareNotice: '',
    shareProfile: { quality: '1080p', fps: 30 },
    applyingProfile: false,
    levels: {},
    remoteShare: state.remoteShare ? { track: mockTrack, identity: PEER_IDENTITY } : null,
    remoteShareAudio: state.remoteShareAudio,
    remoteShareLevel: state.remoteShareLevel,
    remoteVideoRef: videoRef,
    setRemoteShareLevel: (level: number) => {
      events.push(`calls:setRemoteShareLevel:${level}`)
      setState(previous => ({ ...previous, remoteShareLevel: level }))
    },
    toggleRemoteShareMute: () => {
      events.push('calls:toggleRemoteShareMute')
      setState(previous => ({ ...previous, remoteShareLevel: previous.remoteShareLevel > 0 ? 0 : 1 }))
    },
    toggleMute: () => { events.push('calls:toggleMute') },
    setPersonLevel: (id: string, level: number) => { events.push(`calls:setPersonLevel:${id}:${level}`) },
    enableSound: () => { events.push('calls:enableSound') },
    stopShare: () => { events.push('calls:stopShare') },
    openSharePicker: () => { events.push('calls:openSharePicker') },
    dismissBusy: () => {},
    dismissError: () => {},
    leave: () => { events.push('calls:leave') },
    end: () => { events.push('calls:end') },
  }

  return <div className="sv-shell"><CallPanel calls={calls as never} /></div>
}

declare global {
  interface Window {
    __sv: {
      events: string[]
      state: () => HarnessState
      set: (patch: Partial<HarnessState>) => void
      video: () => HTMLVideoElement | null
      streamTrackStates: () => string[]
    }
    __svReady: boolean
  }
}

createRoot(document.getElementById('root')!).render(<Harness />)
