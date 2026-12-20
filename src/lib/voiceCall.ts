// LiveKit handles media encryption; Electron grants screen capture and app audio.
import { loadVolumes, saveVolumes, withVolume, volumeFor } from './callVolume'
import { loadShareVolume, saveShareVolume } from './callShareVolume'
import { captureConstraints, encodingFor, loadShareProfile, saveShareProfile, normalizeShareProfile, type ShareProfile } from './screenshareProfile'
import { applyShareProfile } from './screenshareApply'
import { buildDiagnosticText, CallDiagnostics } from './callDiagnostics'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, errorText } from './api'
import type { User } from './api'
import {
  acceptCall,
  callToken,
  cancelCall,
  claimCallShare,
  currentCall,
  declineCall,
  endCall,
  fetchCall,
  heartbeatCallShare,
  leaveCall,
  releaseCallShare,
  startCall,
} from './calls'
import type { BusyInfo, CallSnapshot } from './calls'
import { CallKeySession, rosterKeys } from './callKeys'
import type { PrivateKeys } from './crypto'
import { canPublishVoice } from './voiceGate'
import { AudioPresets, LocalAudioTrack, LocalVideoTrack, Room, RoomEvent, Track } from 'livekit-client'
import type { RemoteParticipant, RemoteTrack, RemoteVideoTrack } from 'livekit-client'

export type VoicePhase = 'idle' | 'ringing' | 'connecting' | 'connected' | 'error'
export type E2eeState = 'off' | 'pending' | 'ready' | 'error'

const INSTANCE_KEY = 'burmalda-call-instance'
const E2EE_ERROR = 'Сквозное шифрование не удалось включить. Микрофон выключен, звук не отправляется. Завершите звонок и попробуйте снова.'

function callInstance(): string {
  const fresh = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(18))
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  }
  try {
    const stored = sessionStorage.getItem(INSTANCE_KEY)
    if (stored && /^[A-Za-z0-9_-]{8,64}$/.test(stored)) return stored
    const created = fresh()
    sessionStorage.setItem(INSTANCE_KEY, created)
    return created
  } catch {
    return fresh()
  }
}

function mediaError(error: unknown) {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error && /Permission|NotAllowed/i.test(`${error.name} ${error.message}`)) {
    return 'Система не предоставила доступ к микрофону. Разрешите микрофон и повторите.'
  }
  return 'Не удалось подключить микрофон. Проверьте устройство и сеть, затем повторите.'
}

function bridge() {
  return window.burmaldaDesktop
}

export type ShareSource = {
  token: string
  name: string
  kind: 'screen' | 'window'
  thumbnail: string
}
export type ShareAudioApp = { token: string; label: string }
export type ShareAudioMode = 'single' | 'all'
export type FirefoxBindingPhase = 'idle' | 'awaiting-pause' | 'awaiting-resume' | 'bound' | 'failed' | 'expired' | 'cancelled'

export function useVoiceCall({ user, keys, onExpired }: { user: User; keys: PrivateKeys; onExpired: () => void }) {
  const [call, setCall] = useState<CallSnapshot | null>(null)
  const [phase, setPhase] = useState<VoicePhase>('idle')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<BusyInfo | null>(null)
  const [muted, setMuted] = useState(false)
  const [e2ee, setE2ee] = useState<E2eeState>('off')
  const [e2eeError, setE2eeError] = useState('')
  const [needAudio, setNeedAudio] = useState(false)
  const [speaking, setSpeaking] = useState<string[]>([])
  const [sharing, setSharing] = useState(false)
  const [shareBusy, setShareBusy] = useState(false)
  const [sharePickerOpen, setSharePickerOpen] = useState(false)
  const [shareSources, setShareSources] = useState<ShareSource[]>([])
  const [shareApps, setShareApps] = useState<ShareAudioApp[]>([])
  const [shareAudioAvailable, setShareAudioAvailable] = useState(false)
  const [shareSourceBound, setShareSourceBound] = useState(false)
  const [shareBindingAvailable, setShareBindingAvailable] = useState(false)
  const [shareAudioOptIn, setShareAudioOptIn] = useState(false)
  const [shareAudioMode, setShareAudioMode] = useState<ShareAudioMode>('single')
  const [shareAudioChoice, setShareAudioChoice] = useState('')
  const [shareFirefoxPhase, setShareFirefoxPhase] = useState<FirefoxBindingPhase>('idle')
  const [shareFirefoxExpiresAt, setShareFirefoxExpiresAt] = useState(0)
  const [shareFirefoxSeconds, setShareFirefoxSeconds] = useState(0)
  const [shareAudioActive, setShareAudioActive] = useState(false)
  const [shareAudioNote, setShareAudioNote] = useState('')
  const [shareError, setShareError] = useState('')
  const [shareNotice, setShareNotice] = useState('')
  // Incoming share viewer state. Screen audio has its own level, independent of voice.
  const [remoteShare, setRemoteShare] = useState<{ track: RemoteVideoTrack; identity: string } | null>(null)
  const [remoteShareAudio, setRemoteShareAudio] = useState(false)
  const [levels, setLevels] = useState(() => loadVolumes(user.id))
  const levelsRef = useRef(levels)
  const [shareProfile, setProfile] = useState(() => loadShareProfile(user.id))
  const profileRef = useRef(shareProfile)
  const [applyingProfile, setApplyingProfile] = useState(false)
  const applying = useRef(false)
  const [diagnostics] = useState(() => new CallDiagnostics())
  const [remoteShareLevel, setRemoteShareLevelState] = useState(() => loadShareVolume(user.id))
  const remoteShareLevelRef = useRef(remoteShareLevel)
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null)
  const callRef = useRef<CallSnapshot | null>(null)
  callRef.current = call
  const roomRef = useRef<Room | null>(null)
  const keySession = useRef<CallKeySession | null>(null)
  const identityRef = useRef('')
  const readyRef = useRef(false)
  const answeredRef = useRef(false)
  const publishingRef = useRef(false)
  const micQueueRef = useRef<Promise<void>>(Promise.resolve())
  const mutedRef = useRef(false)
  const closingRef = useRef(false)
  const tearingDownRef = useRef(false)
  const failedRef = useRef(false)
  const joiningRef = useRef(false)
  const alive = useRef(true)
  const host = useRef<HTMLDivElement | null>(null)
  const instance = useRef(callInstance())
  const sharingRef = useRef(false)
  const requestingShareRef = useRef(false)
  const shareClaimRef = useRef<{ callId: string; claim: string } | null>(null)
  const shareHeartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const shareEpoch = useRef(0)
  const videoTrackRef = useRef<LocalVideoTrack | null>(null)
  const shareAudioTrackRef = useRef<LocalAudioTrack | null>(null)
  const shareAudioContextRef = useRef<AudioContext | null>(null)
  const shareAudioNodeRef = useRef<AudioWorkletNode | null>(null)
  const shareAudioOffRef = useRef<(() => void) | null>(null)
  const shareAudioEndedOffRef = useRef<(() => void) | null>(null)
  const shareAudioOptInRef = useRef(false)
  shareAudioOptInRef.current = shareAudioOptIn
  const shareSourceBoundRef = useRef(false)
  shareSourceBoundRef.current = shareSourceBound
  const shareAudioModeRef = useRef<ShareAudioMode>('single')
  shareAudioModeRef.current = shareAudioMode
  const shareAllToken = useRef('')
  const shareFirefoxPhaseRef = useRef<FirefoxBindingPhase>('idle')
  shareFirefoxPhaseRef.current = shareFirefoxPhase
  const shareFirefoxExpiresAtRef = useRef(0)
  shareFirefoxExpiresAtRef.current = shareFirefoxExpiresAt
  const shareFirefoxOperation = useRef(0)
  const shareAudioListOperation = useRef(0)

  const audioHost = useCallback((element: HTMLDivElement | null) => {
    host.current = element
  }, [])

  const applyPerson = useCallback((participant: RemoteParticipant) => {
    const peer = callRef.current?.participants.find(row => !row.self && row.identity === participant.identity)
    // Не проигрываем голос с чужими настройками, пока не пришёл состав звонка.
    participant.setVolume(peer ? volumeFor(levelsRef.current, peer.user.id) : 0, Track.Source.Microphone)
  }, [])
  const refreshLevels = useCallback(() => {
    roomRef.current?.remoteParticipants.forEach(participant => applyPerson(participant))
  }, [applyPerson])
  const setPersonLevel = useCallback((id: string, value: number) => {
    const next = withVolume(levelsRef.current, id, value)
    levelsRef.current = next
    setLevels(next)
    saveVolumes(user.id, next)
    refreshLevels()
  }, [refreshLevels, user.id])
  useEffect(refreshLevels, [call, refreshLevels])

  const changeProfile = useCallback(async (patch: Partial<ShareProfile>) => {
    if (applying.current || shareBusy) return
    const previous = profileRef.current
    const profile = normalizeShareProfile({ ...previous, ...patch })
    const track = videoTrackRef.current
    const epoch = shareEpoch.current
    if (sharingRef.current) {
      if (!track || !readyRef.current) return
      const active = () => alive.current && epoch === shareEpoch.current && sharingRef.current &&
        readyRef.current && track === videoTrackRef.current && track.mediaStreamTrack.readyState === 'live'
      applying.current = true
      setApplyingProfile(true)
      setShareError('')
      try {
        await applyShareProfile({ previous, profile, active, track: track.mediaStreamTrack, sender: track.sender })
        if (!active()) return
      } catch {
        if (active()) setShareError('Не удалось изменить качество. Проверьте настройки или перезапустите демонстрацию.')
        return
      } finally {
        applying.current = false
        if (alive.current) setApplyingProfile(false)
      }
    }
    profileRef.current = profile
    setProfile(profile)
    saveShareProfile(user.id, profile)
  }, [shareBusy, user.id])

  const getDiagnostics = useCallback(async () => {
    const room = roomRef.current
    if (room) await diagnostics.capture(room, 'manual')
    return buildDiagnosticText(diagnostics.report())
  }, [diagnostics])
  useEffect(() => {
    if (phase !== 'connected') return
    const timer = setInterval(() => {
      if (roomRef.current) void diagnostics.capture(roomRef.current, 'periodic')
    }, 5000)
    return () => clearInterval(timer)
  }, [phase, diagnostics])
  useEffect(() => {
    if (call) diagnostics.setE2ee(e2ee, call.media.revision)
  }, [e2ee, call?.media.revision, diagnostics])
  useEffect(() => () => diagnostics.reset(), [diagnostics])

  /** Screen-share audio gets its own local level; voice output is left untouched. */
  const applyRemoteShareVolume = useCallback((level = remoteShareLevelRef.current) => {
    const room = roomRef.current
    if (!room) return
    for (const participant of room.remoteParticipants.values()) {
      participant.setVolume(level, Track.Source.ScreenShareAudio)
    }
  }, [])

  const setRemoteShareLevel = useCallback((level: number) => {
    const clean = Math.max(0, Math.min(1, level))
    remoteShareLevelRef.current = clean
    setRemoteShareLevelState(clean)
    saveShareVolume(user.id, clean)
    applyRemoteShareVolume(clean)
  }, [applyRemoteShareVolume, user.id])

  const toggleRemoteShareMute = useCallback(() => {
    setRemoteShareLevel(remoteShareLevelRef.current > 0 ? 0 : 1)
  }, [setRemoteShareLevel])

  useEffect(() => {
    if (!remoteShare) return
    const element = remoteVideoRef.current
    if (!element) return
    remoteShare.track.attach(element)
    void element.play().catch(() => undefined)
    return () => {
      remoteShare.track.detach(element)
    }
  }, [remoteShare])

  const clearSinks = useCallback(() => {
    host.current?.querySelectorAll('audio').forEach(element => {
      const sink = element as HTMLAudioElement
      sink.srcObject = null
      sink.remove()
    })
  }, [])

  const resetFirefoxBinding = useCallback(() => {
    shareFirefoxOperation.current += 1
    shareAudioListOperation.current += 1
    setShareFirefoxPhase('idle')
    setShareFirefoxExpiresAt(0)
    setShareFirefoxSeconds(0)
    void bridge()?.share?.cancelAudioBinding().catch(() => undefined)
  }, [])

  const bindFirefoxAudio = useCallback(async () => {
    const share = bridge()?.share
    if (!share) return
    const operation = ++shareFirefoxOperation.current
    if (shareAudioModeRef.current === 'single') setShareAudioChoice('')
    setShareFirefoxPhase('awaiting-pause')
    setShareFirefoxExpiresAt(0)
    setShareFirefoxSeconds(0)
    try {
      const result = await share.bindAudio()
      if (operation !== shareFirefoxOperation.current || result.ok) return
      const expired = ['no-transition', 'resume-timeout', 'binding-expired'].includes(result.reason || '')
      setShareFirefoxPhase(expired ? 'expired' : result.reason === 'cancelled' ? 'idle' : 'failed')
    } catch {
      if (operation === shareFirefoxOperation.current) setShareFirefoxPhase('failed')
    }
  }, [])

  useEffect(() => {
    const off = bridge()?.share?.onAudioBinding(event => {
      if (event.phase === 'awaiting-pause' || event.phase === 'awaiting-resume') {
        setShareFirefoxPhase(event.phase)
      } else if (event.phase === 'bound') {
        const expiresAt = Number(event.expiresAt || 0)
        setShareFirefoxExpiresAt(expiresAt)
        setShareFirefoxSeconds(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)))
        setShareFirefoxPhase('bound')
      } else if (event.phase === 'cancelled') {
        setShareFirefoxPhase('idle')
        setShareFirefoxExpiresAt(0)
        setShareFirefoxSeconds(0)
      } else if (event.phase === 'failed') {
        const expired = ['no-transition', 'resume-timeout', 'binding-expired'].includes(event.reason || '')
        setShareFirefoxPhase(expired ? 'expired' : 'failed')
      }
    })
    return () => { off?.() }
  }, [])

  useEffect(() => {
    if (shareFirefoxPhase !== 'bound') return
    const update = () => {
      const remaining = Math.max(0, Math.ceil((shareFirefoxExpiresAtRef.current - Date.now()) / 1000))
      setShareFirefoxSeconds(remaining)
      if (remaining === 0) {
        shareFirefoxOperation.current += 1
        setShareFirefoxPhase('expired')
        void bridge()?.share?.cancelAudioBinding().catch(() => undefined)
      }
    }
    update()
    const timer = setInterval(update, 200)
    return () => clearInterval(timer)
  }, [shareFirefoxPhase, shareFirefoxExpiresAt])

  /** Tear down only the renderer-side screen-audio publication. Voice is untouched. */
  const stopShareAudioOnly = useCallback(async (note = '') => {
    shareAudioOffRef.current?.()
    shareAudioOffRef.current = null
    shareAudioEndedOffRef.current?.()
    shareAudioEndedOffRef.current = null
    const room = roomRef.current
    const track = shareAudioTrackRef.current
    shareAudioTrackRef.current = null
    if (room && track) {
      const publication = room.localParticipant.getTrackPublication(Track.Source.ScreenShareAudio)
      if (publication?.track) {
        try {
          await room.localParticipant.unpublishTrack(publication.track, true)
        } catch {
          /* already unpublished */
        }
      }
      try {
        track.stop()
      } catch {
        /* already stopped */
      }
    }
    shareAudioNodeRef.current = null
    const context = shareAudioContextRef.current
    shareAudioContextRef.current = null
    if (context) {
      try {
        await context.close()
      } catch {
        /* already closed */
      }
    }
    setShareAudioActive(false)
    if (note) setShareAudioNote(note)
  }, [])

  /** Stop screen video + selected-app audio and give the server lease back. */
  const stopShare = useCallback(async (message = '') => {
    if (!sharingRef.current && !shareClaimRef.current && !shareAudioTrackRef.current) return
    sharingRef.current = false
    shareEpoch.current += 1
    shareFirefoxOperation.current += 1
    shareAudioListOperation.current += 1
    shareAllToken.current = ''
    setShareFirefoxPhase('idle')
    setShareFirefoxExpiresAt(0)
    setShareFirefoxSeconds(0)
    requestingShareRef.current = false
    if (shareHeartbeatRef.current) {
      clearInterval(shareHeartbeatRef.current)
      shareHeartbeatRef.current = null
    }
    await stopShareAudioOnly()
    const room = roomRef.current
    const track = videoTrackRef.current
    videoTrackRef.current = null
    if (room && track) {
      const publication = room.localParticipant.getTrackPublication(Track.Source.ScreenShare)
      if (publication?.track) {
        try {
          await room.localParticipant.unpublishTrack(publication.track, true)
        } catch {
          /* already unpublished */
        }
      }
      try {
        track.stop()
      } catch {
        /* already stopped */
      }
    }
    try {
      await bridge()?.share?.stop?.()
    } catch {
      /* main process already reset */
    }
    const held = shareClaimRef.current
    shareClaimRef.current = null
    if (held) {
      try {
        await releaseCallShare(held.callId, held.claim)
      } catch {
        /* the lease expires on its own */
      }
    }
    setSharing(false)
    setSharePickerOpen(false)
    setShareSources([])
    setShareApps([])
    setShareAudioAvailable(false)
    setShareSourceBound(false)
    shareSourceBoundRef.current = false
    setShareBindingAvailable(false)
    setShareAudioOptIn(false)
    setShareAudioChoice('')
    setShareAudioActive(false)
    setShareAudioNote('')
    if (message) setShareNotice(message)
  }, [stopShareAudioOnly])

  const teardown = useCallback(async (message?: string) => {
    tearingDownRef.current = true
    await stopShare()
    const room = roomRef.current
    if (room) void diagnostics.capture(room, 'teardown')
    roomRef.current = null
    if (room) {
      // Stop capture before/independently of the network teardown: no background mic.
      for (const publication of room.localParticipant.trackPublications.values()) publication.track?.stop()
      try {
        await room.disconnect()
      } catch {
        /* already closed */
      }
    }
    keySession.current = null
    identityRef.current = ''
    readyRef.current = false
    answeredRef.current = false
    publishingRef.current = false
    setE2ee('off')
    setE2eeError('')
    setNeedAudio(false)
    setSpeaking([])
    setRemoteShare(null)
    setRemoteShareAudio(false)
    clearSinks()
    void bridge()?.revokeMicrophone?.().catch(() => undefined)
    setPhase('idle')
    if (message) setNotice(message)
  }, [clearSinks, stopShare])

  /** Publish only when the call is answered, keys are verified and the user has not muted; fail closed otherwise. */
  const setMic = useCallback(async (room: Room) => {
    // Serialize desired-state changes so an older enable cannot overtake a newer mute.
    const previous = micQueueRef.current
    let release: () => void = () => {}
    micQueueRef.current = new Promise<void>(resolve => { release = resolve })
    await previous.catch(() => undefined)
    try {
      const current = callRef.current
      // Do not open the microphone while the callee is still ringing: an explicit
      // «Позвонить» authorizes the call, but capture starts only after it is answered.
      const active = answeredRef.current && Boolean(current && current.state !== 'ended' && current.self_state === 'joined')
      const roomPresent = roomRef.current === room
      const wantsPublish = active && readyRef.current && !mutedRef.current && roomPresent
      let authorized = !wantsPublish
      if (wantsPublish && !publishingRef.current) {
        const grant = bridge()?.authorizeMicrophone
        if (grant) {
          try {
            authorized = await grant()
          } catch {
            authorized = false
          }
        } else {
          // Renderer-only dev mode has no Electron permission bridge; the browser prompt
          // remains the consent boundary there. The built app always has the bridge.
          authorized = true
        }
      }
      // Authorization may resolve after mute or teardown. Re-read all latest intent
      // instead of using the pre-permission call/room snapshot.
      const latest = callRef.current
      const latestActive = answeredRef.current && Boolean(latest && latest.state !== 'ended' && latest.self_state === 'joined')
      const shouldPublish = canPublishVoice({
        callActive: latestActive,
        e2eeReady: readyRef.current,
        muted: mutedRef.current,
        roomPresent: roomRef.current === room,
        micAuthorized: authorized,
      })
      if (shouldPublish === publishingRef.current) {
        if (!authorized) {
          setError('Микрофон не разрешён. Звонок продолжится без вашего звука.')
        }
        return
      }
      try {
        await room.localParticipant.setMicrophoneEnabled(shouldPublish)
        publishingRef.current = shouldPublish
        if (shouldPublish) {
          // The SDK enable can itself resolve late. Reconcile immediately with the
          // latest mute/room state instead of allowing that older enable to win.
          const settled = callRef.current
          const settledActive = answeredRef.current && Boolean(settled && settled.state !== 'ended' && settled.self_state === 'joined')
          const stillPublishing = canPublishVoice({
            callActive: settledActive,
            e2eeReady: readyRef.current,
            muted: mutedRef.current,
            roomPresent: roomRef.current === room,
            micAuthorized: authorized,
          })
          if (!stillPublishing) {
            await room.localParticipant.setMicrophoneEnabled(false)
            publishingRef.current = false
          } else {
            setError('')
          }
        }
      } catch (incoming) {
        publishingRef.current = false
        readyRef.current = false
        diagnostics.fail(incoming)
      setError(mediaError(incoming))
        setE2ee('error')
        setE2eeError(E2EE_ERROR)
      }
    } finally {
      release()
    }
  }, [])

  const syncKeys = useCallback(async (target: CallSnapshot) => {
    const room = roomRef.current
    const session = keySession.current
    if (!room || !session) return
    answeredRef.current = target.state === 'active' && target.self_state === 'joined'
    if (session.currentRevision !== target.media.revision) {
      // Rotation point: publication is paused before a fresh key exists.
      readyRef.current = false
      setE2ee('pending')
      if (sharingRef.current || shareClaimRef.current) {
        await stopShare('Состав звонка изменился: демонстрация экрана остановлена. Включите её заново после обновления ключей.')
      }
      await setMic(room)
    }
    const roster = await rosterKeys(target.participants)
    const result = await session.sync(target, roster)
    if (!alive.current || roomRef.current !== room) return
    if (result.status === 'ready') {
      readyRef.current = true
      setE2ee('ready')
      setE2eeError('')
    } else if (result.status === 'error') {
      readyRef.current = false
      setE2ee('error')
      setE2eeError(result.message || E2EE_ERROR)
    } else {
      readyRef.current = false
      setE2ee('pending')
    }
    await setMic(room)
  }, [setMic, stopShare])

  const loadShareAudio = useCallback(async () => {
    const share = bridge()?.share
    if (!share) return
    const operation = ++shareAudioListOperation.current
    setShareAudioAvailable(false)
    setShareSourceBound(false)
    shareSourceBoundRef.current = false
    setShareBindingAvailable(false)
    shareAllToken.current = ''
    setShareApps([])
    setShareAudioChoice('')
    setShareAudioNote('')
    try {
      const listed = await share.listAudio()
      if (operation !== shareAudioListOperation.current) return
      shareAllToken.current = listed.allToken || ''
      shareSourceBoundRef.current = listed.sourceBound === true
      setShareSourceBound(listed.sourceBound === true)
      setShareBindingAvailable(listed.bindable === true)
      setShareAudioAvailable(listed.available)
      setShareApps(listed.streams)
      setShareAudioChoice('')
      if (!listed.available) {
        setShareAudioNote(listed.reason === 'windows-audio-unavailable'
          ? 'Не удалось определить источник звука. Демонстрация продолжится без звука приложения.'
          : 'Звук приложений недоступен на этом устройстве. Демонстрация продолжится без звука.')
      }
    } catch {
      if (operation !== shareAudioListOperation.current) return
      setShareAudioAvailable(false)
      setShareSourceBound(false)
      shareSourceBoundRef.current = false
      setShareAudioNote('Не удалось получить список приложений. Демонстрация продолжится без звука.')
    }
  }, [])

  const setShareAudioEnabled = useCallback((enabled: boolean) => {
    setShareAudioOptIn(enabled)
    shareAudioOptInRef.current = enabled
    resetFirefoxBinding()
    if (!enabled) {
      shareAllToken.current = ''
      setShareAudioAvailable(false)
      setShareSourceBound(false)
      shareSourceBoundRef.current = false
      setShareBindingAvailable(false)
      setShareApps([])
      setShareAudioChoice('')
      setShareAudioNote('')
      return
    }
    void loadShareAudio()
  }, [loadShareAudio, resetFirefoxBinding])

  const changeShareAudioMode = useCallback((mode: ShareAudioMode) => {
    if (shareAudioModeRef.current === mode) return
    shareAudioModeRef.current = mode
    setShareAudioMode(mode)
    setShareAudioChoice('')
    resetFirefoxBinding()
  }, [resetFirefoxBinding])

  const chooseShareAudio = useCallback((token: string) => {
    setShareAudioChoice(token)
    if (token) resetFirefoxBinding()
  }, [resetFirefoxBinding])

  const publishShareAudio = useCallback(async (room: Room, mode: ShareAudioMode | 'source', tokens: string[], sourceKind?: 'screen' | 'window') => {
    const share = bridge()?.share
    if (!share) throw new Error('share-audio-unavailable')
    if (mode === 'all' && tokens.length !== 1) throw new Error('share-audio-bad-selection')
    if (mode === 'source' && tokens.length !== 0) throw new Error('share-audio-bad-selection')
    const epoch = shareEpoch.current
    const assertCurrent = () => {
      if (epoch !== shareEpoch.current || roomRef.current !== room || !sharingRef.current) {
        throw new Error('share-audio-cancelled')
      }
    }
    const started = await share.startAudio({ mode, tokens })
    if (!started.ok) throw new Error(started.reason || 'share-audio-start-failed')
    assertCurrent()
    const context = new AudioContext({ sampleRate: started.sampleRate || 48_000 })
    let off: (() => void) | null = null
    let endedOff: (() => void) | null = null
    let pendingTrack: LocalAudioTrack | null = null
    try {
      await context.resume()
      assertCurrent()
      const moduleUrl = new URL('share-pcm-worklet.js', document.baseURI).toString()
      await context.audioWorklet.addModule(moduleUrl)
      assertCurrent()
      const node = new AudioWorkletNode(context, 'burmalda-share-pcm', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      })
      const destination = context.createMediaStreamDestination()
      const silent = context.createGain()
      silent.gain.value = 0
      node.connect(destination)
      node.connect(silent)
      silent.connect(context.destination)
      off = share.onAudioChunk(chunk => {
        if (!chunk || chunk.channels !== 2) return
        const bytes = chunk.pcm
        const view = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2))
        const floats = new Float32Array(view.length)
        for (let index = 0; index < view.length; index += 1) floats[index] = view[index] / 32768
        node.port.postMessage(floats, [floats.buffer])
      })
      endedOff = share.onAudioEnded(() => {
        void stopShareAudioOnly('Звук приложения остановился. Демонстрация экрана продолжается.')
      })
      const native = destination.stream.getAudioTracks()[0]
      if (!native) throw new Error('share-audio-track-missing')
      native.addEventListener('ended', () => {
        void stopShareAudioOnly('Звук приложения остановился. Демонстрация экрана продолжается.')
      })
      pendingTrack = new LocalAudioTrack(native, undefined, false)
      pendingTrack.source = Track.Source.ScreenShareAudio
      await room.localParticipant.publishTrack(pendingTrack, {
        audioPreset: AudioPresets.musicHighQualityStereo,
        forceStereo: true,
        dtx: false,
        red: false,
      })
      assertCurrent()
      shareAudioTrackRef.current = pendingTrack
      shareAudioContextRef.current = context
      shareAudioNodeRef.current = node
      shareAudioOffRef.current = off
      shareAudioEndedOffRef.current = endedOff
      pendingTrack = null
      setShareAudioActive(true)
      setShareAudioNote(mode === 'source'
        ? (sourceKind === 'screen' ? 'Звук всех приложений, кроме Бурмалды' : 'Только звук выбранного приложения')
        : mode === 'all'
          ? 'Новые приложения подключаются автоматически.'
          : 'Звук приложения передаётся.')
    } catch (error) {
      off?.()
      endedOff?.()
      if (pendingTrack) {
        try { await room.localParticipant.unpublishTrack(pendingTrack, true) } catch { /* not published */ }
        try { pendingTrack.stop() } catch { /* already stopped */ }
        pendingTrack = null
      }
      try {
        await context.close()
      } catch {
        /* already closed */
      }
      // A newer share may already own native audio; never stop it from an old catch.
      if (epoch === shareEpoch.current) {
        try { await share.stopAudio() } catch { /* already stopped */ }
      }
      throw error
    }
  }, [stopShareAudioOnly])

  /** Explicit start: claim the lease, verify the active call, then list real sources. */
  const openSharePicker = useCallback(async () => {
    const room = roomRef.current
    const target = callRef.current
    const share = bridge()?.share
    if (!room || !target || !share) {
      setShareError('Демонстрация экрана сейчас недоступна.')
      return
    }
    if (target.state !== 'active' || target.self_state !== 'joined') {
      setShareError('Демонстрировать экран можно только в принятом звонке.')
      return
    }
    if (!readyRef.current) {
      setShareError('Дождитесь готовности шифрования и повторите.')
      return
    }
    if (requestingShareRef.current || sharingRef.current) return
    const owner = target.screen_share_owner
    const selfId = target.participants.find(item => item.self)?.user.id
    if (owner && owner !== selfId) {
      const name = target.participants.find(item => item.user.id === owner)?.user.display_name
      setShareError(name ? `Демонстрацию экрана уже ведёт ${name}.` : 'Демонстрацию экрана уже ведёт другой участник.')
      return
    }
    requestingShareRef.current = true
    setShareBusy(true)
    setShareError('')
    setShareNotice('')
    try {
      const lease = await claimCallShare(target.id)
      shareClaimRef.current = { callId: target.id, claim: lease.claim }
      const begun = await share.begin(target.id)
      if (!begun) throw new Error('Сервер не подтвердил активный звонок для демонстрации.')
      const { sources } = await share.sources()
      if (!sources.length) throw new Error('Нет доступных источников экрана. Проверьте системное разрешение.')
      setShareSources(sources)
      setSharePickerOpen(true)
    } catch (incoming) {
      const held = shareClaimRef.current
      shareClaimRef.current = null
      if (held) void releaseCallShare(held.callId, held.claim).catch(() => undefined)
      try {
        await share.stop()
      } catch {
        /* nothing active */
      }
      if (incoming instanceof ApiError) {
        setShareError(incoming.code === 'share_busy'
          ? 'Демонстрацию экрана уже ведёт другой участник.'
          : incoming.message)
      } else {
        setShareError(incoming instanceof Error ? incoming.message : 'Не удалось начать демонстрацию экрана.')
      }
    } finally {
      requestingShareRef.current = false
      setShareBusy(false)
    }
  }, [])

  const confirmShare = useCallback(async (sourceToken: string) => {
    const room = roomRef.current
    const share = bridge()?.share
    if (!room || !share || !sourceToken) return
    const epoch = shareEpoch.current
    setSharePickerOpen(false)
    setShareBusy(true)
    setShareError('')
    setShareNotice('')
    let stream: MediaStream | null = null
    try {
      const selected = await share.selectSource(sourceToken)
      if (!selected) throw new Error('Выбор источника устарел. Откройте демонстрацию заново.')
      const profile = profileRef.current
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: captureConstraints(profile),
        audio: false,
      })
      const nativeVideo = stream.getVideoTracks()[0]
      if (!nativeVideo) throw new Error('Источник не передал видео.')
      if (shareEpoch.current !== epoch || roomRef.current !== room || !alive.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      const videoTrack = new LocalVideoTrack(nativeVideo, undefined, false)
      videoTrack.source = Track.Source.ScreenShare
      nativeVideo.addEventListener('ended', () => {
        if (sharingRef.current) void stopShare('Демонстрация остановлена. Звонок продолжается.')
      })
      await room.localParticipant.publishTrack(videoTrack, {
        videoEncoding: encodingFor(profile),
        screenShareEncoding: encodingFor(profile),
        simulcast: false,
        dtx: false,
        red: false,
      })
      if (shareEpoch.current !== epoch || roomRef.current !== room || !alive.current || !readyRef.current || nativeVideo.readyState !== 'live') {
        videoTrack.stop()
        await room.localParticipant.unpublishTrack(videoTrack).catch(() => undefined)
        if (shareEpoch.current === epoch) await stopShare()
        return
      }
      videoTrackRef.current = videoTrack
      sharingRef.current = true
      setSharing(true)
      if (shareHeartbeatRef.current) clearInterval(shareHeartbeatRef.current)
      shareHeartbeatRef.current = setInterval(() => {
        const held = shareClaimRef.current
        if (!held) return
        heartbeatCallShare(held.callId, held.claim).catch(() => {
          void stopShare('Право демонстрации экрана потеряно. Демонстрация остановлена, звонок продолжается.')
        })
      }, 10_000)
      if (shareAudioOptInRef.current) {
        if (shareSourceBoundRef.current) {
          try {
            await publishShareAudio(room, 'source', [], shareSources.find(source => source.token === sourceToken)?.kind)
          } catch (incoming) {
            const reason = incoming instanceof Error ? incoming.message : ''
            if (reason === 'source-owner-unavailable' || reason === 'source-bound-unavailable' || reason === 'windows-audio-unavailable') {
              setShareAudioNote('Не удалось определить источник звука. Демонстрация продолжится без звука приложения.')
            } else {
              setShareAudioNote('Не удалось отправить звук приложений. Демонстрация видео продолжается без звука.')
            }
          }
        } else {
          const mode = shareAudioModeRef.current
          const allToken = shareAllToken.current
          const firefoxBound = mode === 'single' && shareFirefoxPhaseRef.current === 'bound' && shareFirefoxExpiresAtRef.current > Date.now()
          const tokens = mode === 'all'
            ? (allToken ? [allToken] : [])
            : firefoxBound ? [] : (shareAudioChoice ? [shareAudioChoice] : [])
          if (firefoxBound || tokens.length) {
            try {
              await publishShareAudio(room, mode, tokens)
            } catch (incoming) {
              const reason = incoming instanceof Error ? incoming.message : ''
              if (/binding-expired/.test(reason)) {
                setShareFirefoxPhase('expired')
                setShareAudioNote('Время вышло. Найдите ролик заново.')
              } else {
                setShareAudioNote('Не удалось отправить звук приложений. Демонстрация видео продолжается без звука.')
              }
            }
          } else {
            setShareAudioNote('Приложения со звуком не выбраны. Демонстрация идёт без звука.')
          }
        }
      }
    } catch (incoming) {
      if (stream) stream.getTracks().forEach(track => track.stop())
      await stopShare()
      const denied = incoming instanceof Error && /Permission|NotAllowed|Abort/i.test(`${incoming.name} ${incoming.message}`)
      setShareError(denied
        ? 'Выбор источника отменён. Звонок продолжается.'
        : incoming instanceof Error ? incoming.message : 'Не удалось показать экран.')
    } finally {
      setShareBusy(false)
    }
  }, [publishShareAudio, shareAudioChoice, shareSources, stopShare])

  const attach = useCallback((track: RemoteTrack, participant: RemoteParticipant) => {
    if (track.kind === Track.Kind.Video) {
      if (track.source === Track.Source.ScreenShare) {
        setRemoteShare({ track: track as RemoteVideoTrack, identity: participant.identity })
      }
      return
    }
    if (track.kind !== Track.Kind.Audio) return
    // A sink that lost its stream must not linger across a transport rebuild.
    host.current?.querySelectorAll('audio').forEach(candidate => {
      if (!(candidate as HTMLAudioElement).srcObject) candidate.remove()
    })
    const element = document.createElement('audio')
    element.autoplay = true
    element.dataset.callAudio = 'true'
    element.dataset.callIdentity = participant.identity
    element.dataset.callSource = track.source || ''
    host.current?.appendChild(element)
    if (track.source === Track.Source.Microphone) applyPerson(participant)
    track.attach(element)
    if (!element.srcObject) {
      element.remove()
      return
    }
    void element.play().catch(() => setNeedAudio(true))
    if (track.source === Track.Source.ScreenShareAudio) {
      setRemoteShareAudio(true)
      applyRemoteShareVolume()
    }
  }, [applyRemoteShareVolume, applyPerson])

  const join = useCallback(async (target: CallSnapshot) => {
    if (roomRef.current || joiningRef.current || failedRef.current) return Boolean(roomRef.current)
    joiningRef.current = true
    closingRef.current = false
    setPhase('connecting')
    setError('')
    try {
      const media = await callToken(target.id, instance.current)
      if (!media.url) throw new Error('Медиасервер не сообщил адрес.')
      const bridgeInfo = await bridge()?.info().catch(() => null)
      if (bridgeInfo) {
        if (!bridgeInfo.voice?.available || !bridgeInfo.voice.sfuUrl) {
          throw new Error('Голосовые звонки сейчас недоступны.')
        }
        if (new URL(media.url).origin !== new URL(bridgeInfo.voice.sfuUrl).origin) {
          throw new Error('Медиасервер не совпадает с разрешённым адресом.')
        }
      }
      const session = new CallKeySession(user.id, keys)
      session.setIdentity(media.identity)
      keySession.current = session
      clearSinks()
      const worker = new Worker(new URL('livekit-client/e2ee-worker', import.meta.url), { type: 'module' })
      const room = new Room({
        adaptiveStream: false,
        dynacast: false,
        publishDefaults: { dtx: true, red: true },
        audioCaptureDefaults: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        encryption: { keyProvider: session.provider, worker },
      })
      if (!diagnostics.started) diagnostics.beginCall()
      diagnostics.beginJoin()
      roomRef.current = room
      await room.setE2EEEnabled(true)
      setE2ee('pending')
      room
        .on(RoomEvent.LocalTrackPublished, publication => {
          if (publication.source === Track.Source.Microphone) diagnostics.setPublication(true)
        })
        .on(RoomEvent.LocalTrackUnpublished, publication => {
          if (publication.source === Track.Source.Microphone) diagnostics.setPublication(false)
        })
        .on(RoomEvent.Reconnected, () => {
          if (roomRef.current !== room) return
          refreshLevels()
          applyRemoteShareVolume()
          diagnostics.connected()
        })
        .on(RoomEvent.TrackSubscribed, (track, _publication, participant) => attach(track, participant))
        .on(RoomEvent.TrackUnsubscribed, track => {
          track.detach().forEach(element => element.remove())
          if (track.kind === Track.Kind.Video) {
            setRemoteShare(current => (current?.track === track ? null : current))
          }
          if (track.kind === Track.Kind.Audio && track.source === Track.Source.ScreenShareAudio) {
            setRemoteShareAudio(
              (host.current?.querySelectorAll('audio[data-call-source="screen_share_audio"]').length ?? 0) > 0,
            )
          }
        })
        .on(RoomEvent.ActiveSpeakersChanged, speakers => {
          setSpeaking(speakers.map(speaker => speaker.identity))
        })
        .on(RoomEvent.AudioPlaybackStatusChanged, () => {
          setNeedAudio(room.canPlaybackAudio === false)
        })
        .on(RoomEvent.Disconnected, () => {
          if (roomRef.current === room) void diagnostics.capture(room, 'disconnected')
          if (closingRef.current || tearingDownRef.current || !alive.current) return
          failedRef.current = true
          if (sharingRef.current || shareClaimRef.current) {
            void stopShare('Связь потеряна: демонстрация экрана остановлена. Завершите звонок и позвоните снова.')
          }
          for (const publication of room.localParticipant.trackPublications.values()) publication.track?.stop()
          publishingRef.current = false
          readyRef.current = false
          setE2ee('pending')
          setPhase('error')
          setError('Связь с медиасервером потеряна. Завершите звонок и позвоните снова.')
          setRemoteShare(null)
          setRemoteShareAudio(false)
          clearSinks()
        })
      await room.connect(media.url, media.token, { autoSubscribe: true })
      identityRef.current = media.identity
      if (!alive.current) {
        await teardown()
        return false
      }
      mutedRef.current = false
      setMuted(false)
      diagnostics.connected()
      refreshLevels()
      setPhase('connected')
      // A join rotates/updates the media revision; sync against a fresh snapshot rather
      // than the stale one that triggered this join.
      let latest = target
      try {
        const { call: fresh } = await fetchCall(target.id)
        if (fresh.state === 'ended') {
          await teardown('Звонок завершён.')
          setCall(null)
          return false
        }
        latest = fresh
        setCall(fresh)
        answeredRef.current = fresh.state === 'active' && fresh.self_state === 'joined'
      } catch {
        /* the poll loop retries key sync with a fresh snapshot */
      }
      await syncKeys(latest)
      return true
    } catch (incoming) {
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      await teardown()
      diagnostics.fail(incoming)
      setError(incoming instanceof Error ? incoming.message : 'Не удалось подключиться к звонку.')
      setPhase('error')
      return false
    } finally {
      joiningRef.current = false
    }
  }, [attach, clearSinks, keys, onExpired, stopShare, syncKeys, teardown, user.id])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      void teardown()
    }
  }, [teardown])

  // Poll authenticated call state. Ringing is visible without any capture; joining is a
  // separate, explicit accept/join action.
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const { call: next } = await currentCall()
        if (stopped) return
        setCall(next)
        answeredRef.current = Boolean(next && next.state === 'active' && next.self_state === 'joined')
        if (!next) {
          if (roomRef.current) await teardown('Звонок завершён.')
          setPhase('idle')
          return
        }
        if (next.self_state === 'invited') {
          setPhase('ringing')
          return
        }
        if (next.self_state === 'joined') {
          if (next.state === 'ended') {
            await teardown('Звонок завершён.')
            setCall(null)
            return
          }
          if (failedRef.current || closingRef.current) return
          const selfIdentity = next.participants.find(item => item.self)?.identity
          if (identityRef.current && selfIdentity && selfIdentity !== identityRef.current) {
            await teardown('Звонок открыт в другом окне. Микрофон здесь выключен.')
            setCall(null)
            return
          }
          if (!roomRef.current && !joiningRef.current) {
            void join(next)
            return
          }
          if (roomRef.current && (!readyRef.current || keySession.current?.currentRevision !== next.media.revision)) {
            void syncKeys(next)
          }
          return
        }
        // left/declined/missed/removed: not part of the live media session.
        if (roomRef.current) await teardown('Звонок завершён.')
      } catch (incoming) {
        if (stopped) return
        if (incoming instanceof ApiError && incoming.status === 401) onExpired()
        else setError(errorText(incoming))
      } finally {
        if (!stopped) timer = setTimeout(poll, 1500)
      }
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [join, onExpired, syncKeys, teardown])

  const begin = useCallback(async (conversationId: string) => {
    setError('')
    setNotice('')
    setBusy(null)
    failedRef.current = false
    closingRef.current = false
    tearingDownRef.current = false
    try {
      diagnostics.beginCall()
      const { call: created } = await startCall(conversationId)
      setCall(created)
      setPhase('connecting')
      if (created.self_state === 'joined' && !(await join(created))) {
        await (created.kind === 'group' ? leaveCall(created.id) : cancelCall(created.id)).catch(() => undefined)
        setCall(null)
      }
    } catch (incoming) {
      if (incoming instanceof ApiError && incoming.status === 409 && incoming.code === 'call_busy') {
        const info = (incoming.data?.busy || null) as BusyInfo | null
        setBusy(info || { call_id: null, conversation_id: null, kind: null, state: null })
        return
      }
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      setError(errorText(incoming))
      setPhase('idle')
    }
  }, [join, onExpired])

  const accept = useCallback(async () => {
    const target = callRef.current
    if (!target) return
    setError('')
    setNotice('')
    failedRef.current = false
    closingRef.current = false
    tearingDownRef.current = false
    try {
      diagnostics.beginCall()
      const { call: accepted } = await acceptCall(target.id)
      setCall(accepted)
      setPhase('connecting')
      const joined = await join(accepted)
      if (!joined) {
        await (accepted.kind === 'group' ? leaveCall(accepted.id) : endCall(accepted.id)).catch(() => undefined)
        setCall(null)
        setPhase('idle')
      }
    } catch (incoming) {
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      setError(errorText(incoming))
      setPhase('idle')
    }
  }, [join, onExpired])

  const finish = useCallback(async (action: 'decline' | 'cancel' | 'end' | 'leave') => {
    const target = callRef.current
    if (!target) return
    closingRef.current = true
    setError('')
    try {
      if (action === 'decline') await declineCall(target.id)
      else if (action === 'cancel') await cancelCall(target.id)
      else if (action === 'end') await endCall(target.id)
      else await leaveCall(target.id)
    } catch (incoming) {
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      else setError(errorText(incoming))
    } finally {
      setCall(null)
      setPhase('idle')
      await teardown(action === 'leave' ? 'Вы вышли из звонка.' : 'Звонок завершён.')
    }
  }, [onExpired, teardown])

  const toggleMute = useCallback(async () => {
    const room = roomRef.current
    const next = !mutedRef.current
    mutedRef.current = next
    setMuted(next)
    if (!room) return
    await setMic(room)
  }, [setMic])

  const enableSound = useCallback(async () => {
    const room = roomRef.current
    try {
      await room?.startAudio()
      setNeedAudio(room ? !room.canPlaybackAudio : false)
      host.current?.querySelectorAll<HTMLAudioElement>('audio').forEach(element => {
        void element.play().catch(() => undefined)
      })
    } catch {
      setNeedAudio(true)
    }
  }, [])

  return {
    user,
    call,
    phase,
    error,
    notice,
    busy,
    muted,
    e2ee,
    e2eeError,
    needAudio,
    speaking,
    audioHost,
    sharing,
    shareBusy,
    sharePickerOpen,
    shareSources,
    shareApps,
    shareAudioAvailable,
    shareSourceBound,
    shareBindingAvailable,
    shareAudioOptIn,
    shareAudioMode,
    shareAudioChoice,
    shareFirefoxPhase,
    shareFirefoxExpiresAt,
    shareFirefoxSeconds,
    shareAudioActive,
    shareAudioNote,
    shareError,
    shareNotice,
    remoteShare,
    remoteShareAudio,
    remoteShareLevel,
    shareProfile, changeProfile, applyingProfile, levels, setPersonLevel, getDiagnostics,
    setRemoteShareLevel,
    toggleRemoteShareMute,
    remoteVideoRef,
    openSharePicker,
    confirmShare,
    cancelSharePicker: () => stopShare(),
    stopShare,
    setShareAudioEnabled,
    setShareAudioMode: changeShareAudioMode,
    setShareAudioChoice: chooseShareAudio,
    bindFirefoxAudio,
    resetFirefoxBinding,
    dismissShareError: () => setShareError(''),
    dismissShareNotice: () => setShareNotice(''),
    begin,
    accept,
    decline: () => finish('decline'),
    cancel: () => finish('cancel'),
    end: () => finish('end'),
    leave: () => finish('leave'),
    toggleMute,
    enableSound,
    clearNotice: () => setNotice(''),
    dismissBusy: () => setBusy(null),
    dismissError: () => setError(''),
  }
}

export type VoiceCallController = ReturnType<typeof useVoiceCall>
