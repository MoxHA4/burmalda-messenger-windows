// Bounded, in-memory diagnostics for a voice call.
//
// Design rules:
// - The report is built only from fixed enums, booleans and non-negative numbers.
//   Free-form strings (URLs, errors, identities, SDP, ICE credentials, device labels)
//   are never copied into it.
// - Nothing is persisted: no localStorage, no server telemetry, no console dump.
// - `getStats()` can fail or hang; every read is optional and bounded. A failure is
//   recorded as `stats_unavailable` and never breaks the call or teardown.
// - The SDK is pinned (livekit-client 2.23.0). Candidate pair/ICE state has no public
//   getter, so `readLiveKitRoom` is the single, isolated adapter for `room.engine`.

export type DiagnosticCategory =
  | 'none'
  | 'media_permission'
  | 'media_device'
  | 'signaling'
  | 'ice'
  | 'e2ee_key'
  | 'not_publishing'
  | 'auth'
  | 'unknown'

export type E2eeDiagnosticState = 'off' | 'pending' | 'ready' | 'error' | 'unavailable'

type CandidateType = 'host' | 'srflx' | 'prflx' | 'relay'
type CandidateProtocol = 'udp' | 'tcp'
type PairState = 'waiting' | 'in-progress' | 'succeeded' | 'failed' | 'frozen'
type IceState = 'new' | 'checking' | 'connected' | 'completed' | 'disconnected' | 'failed' | 'closed'
type RoomState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'signalReconnecting'

export type CandidateEnd = {
  type: CandidateType | null
  protocol: CandidateProtocol | null
  port: number | null
}

export type CandidateSummary = {
  pairState: PairState | null
  iceState: IceState | null
  local: CandidateEnd
  remote: CandidateEnd
}

export type AudioSnapshot = {
  available: boolean
  source: 'sdk_track' | 'pc' | 'mixed' | 'unavailable'
  outboundBytes: number | null
  outboundPackets: number | null
  inboundBytes: number | null
  inboundPackets: number | null
}

export type MicSnapshot = {
  publication: 'present' | 'absent' | 'unknown'
  enabled: boolean | null
  muted: boolean | null
  readyState: 'live' | 'ended' | null
}

export type RemoteAudioSnapshot = {
  publications: number
  subscribed: number
  tracks: number
}

export type CallStatsSnapshot = {
  at: number
  audio: AudioSnapshot
  mic: MicSnapshot
  remoteAudio: RemoteAudioSnapshot
  publisher: CandidateSummary | null
  subscriber: CandidateSummary | null
  roomState: RoomState | null
  trackStats: boolean
}

/**
 * One captured statistics reading, stamped with its call generation. A final snapshot taken
 * while the transport is already closing is kept, but it must never replace a usable earlier
 * reading without saying so: `current` is only true for the newest usable capture.
 */
export type StatsCapture = {
  at: number
  generation: number
  trigger: 'periodic' | 'teardown' | 'disconnected' | 'manual'
  snapshot: CallStatsSnapshot
}

export type StatsSnapshotInfo = {
  available: boolean
  current: boolean
  ageMs: number | null
  generation: number | null
  trigger: StatsCapture['trigger'] | null
  history: Array<{ trigger: StatsCapture['trigger']; generation: number; ageMs: number; available: boolean }>
}

export type DiagnosticEventKind =
  | 'call_begin'
  | 'join_attempt'
  | 'reconnect_generation'
  | 'signal_connected'
  | 'signal_reconnecting'
  | 'media_reconnecting'
  | 'transport_resumed'
  | 'connected'
  | 'disconnected'
  | 'room_state'
  | 'remote_audio'
  | 'publication'
  | 'e2ee'
  | 'publish'
  | 'error'
  | 'stats_captured'
  | 'stats_unavailable'

export type DiagnosticEvent = {
  seq: number
  at: number
  elapsedMs: number
  generation: number
  kind: DiagnosticEventKind
  trigger: 'periodic' | 'teardown' | 'disconnected' | 'manual' | null
  state: RoomState | null
  category: DiagnosticCategory | null
  revision: number | null
  confirmed: boolean | null
}

export type DiagnosticReport = {
  schema: 1
  kind: 'burmalda-call-diagnostics'
  at: number
  durationMs: number
  connectedMs: number | null
  generation: number
  category: DiagnosticCategory
  roomState: RoomState | null
  e2ee: { state: E2eeDiagnosticState; revision: number | null }
  publication: { own: 'confirmed' | 'not_confirmed' | 'unknown'; confirmedAt: number | null }
  mic: MicSnapshot
  remoteAudio: RemoteAudioSnapshot
  audio: AudioSnapshot
  ice: { publisher: CandidateSummary | null; subscriber: CandidateSummary | null }
  snapshot: StatsSnapshotInfo
  sources: { publisherPc: boolean; subscriberPc: boolean; trackStats: boolean }
  events: DiagnosticEvent[]
  limitations: string[]
}

const MAX_EVENTS = 40
const MAX_CAPTURES = 3
const STATS_TIMEOUT_MS = 700

const candidateTypes: CandidateType[] = ['host', 'srflx', 'prflx', 'relay']
const candidateProtocols: CandidateProtocol[] = ['udp', 'tcp']
const pairStates: PairState[] = ['waiting', 'in-progress', 'succeeded', 'failed', 'frozen']
const iceStates: IceState[] = ['new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed']
const roomStates: RoomState[] = ['disconnected', 'connecting', 'connected', 'reconnecting', 'signalReconnecting']
const trackStates: Array<'live' | 'ended'> = ['live', 'ended']

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function pick<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

type StatsLike = { forEach(callback: (value: unknown, key: string) => void): void }

function asStatsLike(value: unknown): StatsLike | null {
  const record = asRecord(value)
  if (!record || typeof record.forEach !== 'function') return null
  return value as StatsLike
}

type PC = { getStats?: () => Promise<unknown> | undefined }
type SDKTrack = { mediaStreamTrack?: unknown; getRTCStatsReport?: () => Promise<unknown> | undefined }
type SDKPublication = {
  isMuted?: unknown
  isSubscribed?: unknown
  kind?: unknown
  source?: unknown
  track?: SDKTrack
}

// The only place that touches pinned-SDK internals. Candidate pair and ICE state are
// not exposed publicly; everything else uses public participant/track getters.
export function readLiveKitRoom(room: unknown): {
  publisher: PC | null
  subscriber: PC | null
  mic: SDKPublication | null
  remoteAudio: SDKPublication[]
  roomState: RoomState | null
  hasLocal: boolean
} {
  const root = asRecord(room)
  const local = asRecord(root?.localParticipant)
  const engine = asRecord(root?.engine)
  const manager = asRecord(engine?.pcManager)
  const asPc = (value: unknown): PC | null => {
    const record = asRecord(value)
    if (!record || typeof record.getStats !== 'function') return null
    return { getStats: () => (record.getStats as () => Promise<unknown>).call(value) }
  }
  const micGetter = local?.getTrackPublication
  let mic: SDKPublication | null = null
  if (typeof micGetter === 'function') {
    const publication = (micGetter as (source: string) => unknown).call(root?.localParticipant, 'microphone')
    mic = asRecord(publication) ? (publication as SDKPublication) : null
  }
  const remoteAudio: SDKPublication[] = []
  const participants = root?.remoteParticipants
  if (participants instanceof Map) {
    for (const participant of participants.values()) {
      const view = asRecord(participant)
      const getter = view?.getTrackPublications
      if (typeof getter !== 'function') continue
      const publications = (getter as () => unknown).call(participant)
      if (!Array.isArray(publications)) continue
      for (const raw of publications) {
        const publication = asRecord(raw)
        if (!publication) continue
        if (publication.kind === 'audio' || publication.source === 'microphone') {
          remoteAudio.push(raw as SDKPublication)
        }
      }
    }
  }
  return {
    publisher: asPc(manager?.publisher),
    subscriber: asPc(manager?.subscriber),
    mic,
    remoteAudio,
    roomState: pick(root?.state, roomStates),
    hasLocal: local !== null,
  }
}

async function safeReport(pc: PC | null): Promise<StatsLike | null> {
  if (!pc?.getStats) return null
  try {
    const started = Promise.resolve(pc.getStats())
    const result = await withTimeout(started, STATS_TIMEOUT_MS)
    return asStatsLike(result)
  } catch {
    return null
  }
}

async function safeTrackReport(track: SDKTrack | undefined): Promise<StatsLike | null> {
  if (!track || typeof track.getRTCStatsReport !== 'function') return null
  try {
    const result = await withTimeout(Promise.resolve(track.getRTCStatsReport()), STATS_TIMEOUT_MS)
    return asStatsLike(result)
  } catch {
    return null
  }
}

function readAudio(report: StatsLike | null, direction: 'out' | 'in'): { bytes: number; packets: number } | null {
  if (!report) return null
  let bytes = 0
  let packets = 0
  let found = false
  report.forEach(value => {
    const stat = asRecord(value)
    if (!stat) return
    const type = direction === 'out' ? 'outbound-rtp' : 'inbound-rtp'
    if (stat.type !== type) return
    if (stat.kind !== 'audio' && stat.mediaType !== 'audio') return
    if (stat.isRemote === true) return
    found = true
    bytes += count(stat.bytesSent ?? stat.bytesReceived) ?? 0
    packets += count(stat.packetsSent ?? stat.packetsReceived) ?? 0
  })
  return found ? { bytes, packets } : null
}

function findTransportIceState(report: StatsLike | null): IceState | null {
  if (!report) return null
  let state: IceState | null = null
  report.forEach(value => {
    const stat = asRecord(value)
    if (!stat || stat.type !== 'transport') return
    state = state ?? pick(stat.iceState, iceStates)
  })
  return state
}

export function readCandidateSummary(report: StatsLike | null): CandidateSummary | null {
  if (!report) return null
  const byId = new Map<string, Record<string, unknown>>()
  const pairs: Array<Record<string, unknown>> = []
  report.forEach((value, key) => {
    const stat = asRecord(value)
    if (!stat) return
    byId.set(key, stat)
    if (stat.type === 'candidate-pair') pairs.push(stat)
  })
  const pair =
    pairs.find(item => item.selected === true) ??
    pairs.find(item => item.nominated === true && item.state === 'succeeded') ??
    pairs.find(item => item.state === 'succeeded') ??
    null
  if (!pair) return findTransportIceState(report) ? { pairState: null, iceState: findTransportIceState(report), local: { type: null, protocol: null, port: null }, remote: { type: null, protocol: null, port: null } } : null
  const end = (id: unknown): CandidateEnd => {
    const candidate = typeof id === 'string' ? byId.get(id) : undefined
    return {
      type: pick(candidate?.candidateType, candidateTypes),
      protocol: pick(candidate?.protocol, candidateProtocols),
      port: count(candidate?.port),
    }
  }
  return {
    pairState: pick(pair.state, pairStates),
    iceState: findTransportIceState(report),
    local: end(pair.localCandidateId),
    remote: end(pair.remoteCandidateId),
  }
}

export type CollectInput = {
  room: unknown
  now?: number
}

export async function collectCallStats(input: CollectInput): Promise<CallStatsSnapshot> {
  const at = input.now ?? Date.now()
  const internals = readLiveKitRoom(input.room)
  const micTrack = internals.mic?.track
  const remoteTracks = internals.remoteAudio.map(publication => publication.track)
  const [publisherReport, subscriberReport, localTrackReport, ...remoteReports] = await Promise.all([
    safeReport(internals.publisher),
    safeReport(internals.subscriber),
    safeTrackReport(micTrack),
    ...remoteTracks.map(track => safeTrackReport(track)),
  ])

  let outbound = readAudio(localTrackReport, 'out')
  let inbound: { bytes: number; packets: number } | null = null
  let trackStats = outbound !== null
  for (const report of remoteReports) {
    const part = readAudio(report, 'in')
    if (!part) continue
    trackStats = true
    inbound = inbound
      ? { bytes: inbound.bytes + part.bytes, packets: inbound.packets + part.packets }
      : part
  }
  const pcOutbound = readAudio(publisherReport, 'out')
  const pcInbound = readAudio(subscriberReport, 'in')
  const usedPc = (!outbound && pcOutbound) || (!inbound && pcInbound)
  outbound = outbound ?? pcOutbound
  inbound = inbound ?? pcInbound

  const mediaStreamTrack = asRecord(micTrack?.mediaStreamTrack)
  const mic: MicSnapshot = {
    publication: internals.mic ? 'present' : internals.hasLocal ? 'absent' : 'unknown',
    enabled: bool(mediaStreamTrack?.enabled),
    muted: bool(internals.mic?.isMuted),
    readyState: pick(mediaStreamTrack?.readyState, trackStates),
  }
  const remoteAudio: RemoteAudioSnapshot = {
    publications: internals.remoteAudio.length,
    subscribed: internals.remoteAudio.filter(publication => publication.isSubscribed === true).length,
    tracks: internals.remoteAudio.filter(publication => publication.track !== undefined).length,
  }
  return {
    at,
    audio: {
      available: outbound !== null || inbound !== null,
      source: trackStats && usedPc ? 'mixed' : trackStats ? 'sdk_track' : inbound !== null || outbound !== null ? 'pc' : 'unavailable',
      outboundBytes: outbound?.bytes ?? null,
      outboundPackets: outbound?.packets ?? null,
      inboundBytes: inbound?.bytes ?? null,
      inboundPackets: inbound?.packets ?? null,
    },
    mic,
    remoteAudio,
    publisher: readCandidateSummary(publisherReport),
    subscriber: readCandidateSummary(subscriberReport),
    roomState: internals.roomState,
    trackStats,
  }
}

export function classifyFailure(error: unknown): DiagnosticCategory {
  const record = asRecord(error)
  const name = typeof record?.name === 'string' ? record.name : ''
  const reasonName = typeof record?.reasonName === 'string' ? record.reasonName : ''
  const status = count(record?.status)
  if (status === 401 || status === 403) return 'auth'
  if (/NotAllowed|Permission|Security/i.test(name)) return 'media_permission'
  if (/NotFound|NotReadable|Overconstrained|Devices/i.test(name)) return 'media_device'
  if (name === 'ConnectionError' || name === 'SignalRequestError') {
    if (reasonName === 'WebSocket' || reasonName === 'ServerUnreachable' || reasonName === 'Timeout') return 'signaling'
    return 'signaling'
  }
  return 'unknown'
}

export function diagnosticErrorMessage(category: DiagnosticCategory): string {
  if (category === 'media_permission') return 'Браузер не дал доступ к микрофону. Разрешите микрофон в настройках страницы и повторите; диагностика покажет, дошло ли дело до публикации.'
  if (category === 'signaling') return 'Связь с сервером звонка прервалась (WebSocket). Микрофон выключен. Это не обязательно проблема провайдера: скопируйте диагностику кнопкой ниже и повторите звонок.'
  if (category === 'ice') return 'Не удалось установить аудиоканал (ICE/NAT). Сеть могла заблокировать соединение, но это не доказывает вину провайдера. Скопируйте диагностику кнопкой ниже.'
  if (category === 'e2ee_key') return E2EE_HINT
  if (category === 'not_publishing') return 'Микрофон не был опубликован на медиасервере, поэтому собеседник вас не слышит. Скопируйте диагностику кнопкой ниже.'
  if (category === 'media_device') return 'Микрофон не найден или занят другим приложением. Выберите устройство и повторите; диагностика поможет отличить проблему устройства от проблемы сети.'
  if (category === 'auth') return 'Сессия звонка истекла. Войдите снова; диагностика сохранена в этой вкладке.'
  return 'Не удалось подключить звук. Проверьте микрофон и сеть, затем повторите. Диагностика поможет сузить причину.'
}

const E2EE_HINT = 'Сквозное шифрование не удалось включить. Микрофон выключен, звук не отправляется. Скопируйте диагностику кнопкой ниже и обновите страницу.'

export class CallDiagnostics {
  private events: DiagnosticEvent[] = []
  private captures: StatsCapture[] = []
  private generation = 0
  private seq = 0
  private startedAt = 0
  private connectedAt: number | null = null
  private publicationAt: number | null = null
  private publicationConfirmed = false
  private e2eeState: E2eeDiagnosticState = 'unavailable'
  private e2eeRevision: number | null = null
  private category: DiagnosticCategory = 'none'
  private roomState: RoomState | null = null

  get started(): boolean {
    return this.startedAt !== 0
  }

  reset() {
    this.events = []
    this.captures = []
    this.generation = 0
    this.seq = 0
    this.startedAt = 0
    this.connectedAt = null
    this.publicationAt = null
    this.publicationConfirmed = false
    this.e2eeState = 'unavailable'
    this.e2eeRevision = null
    this.category = 'none'
    this.roomState = null
  }

  beginCall(now = Date.now()) {
    this.reset()
    this.startedAt = now
    this.generation = 1
    this.note('call_begin', now)
  }

  beginJoin(now = Date.now()) {
    if (!this.startedAt) this.beginCall(now)
    else {
      this.generation += 1
      this.connectedAt = null
      this.note('reconnect_generation', now)
    }
  }

  connected(now = Date.now()) {
    this.connectedAt = now
    this.note('connected', now)
  }

  setRoomState(state: string, now = Date.now()) {
    this.roomState = pick(state, roomStates)
    this.note('room_state', now)
  }

  setE2ee(state: E2eeDiagnosticState, revision: number | null, now = Date.now()) {
    this.e2eeState = state
    this.e2eeRevision = revision
    this.note('e2ee', now, { revision, confirmed: state === 'ready' })
  }

  setPublication(confirmed: boolean, now = Date.now()) {
    this.publicationConfirmed = confirmed
    this.publicationAt = confirmed ? now : null
    this.note('publication', now, { confirmed })
  }

  note(
    kind: DiagnosticEventKind,
    now = Date.now(),
    detail?: {
      category?: DiagnosticCategory
      revision?: number | null
      confirmed?: boolean | null
      trigger?: DiagnosticEvent['trigger']
    },
  ) {
    this.events.push({
      seq: ++this.seq,
      at: now,
      elapsedMs: this.startedAt ? now - this.startedAt : 0,
      generation: this.generation,
      kind,
      trigger: detail?.trigger ?? null,
      state: this.roomState,
      category: detail?.category ?? null,
      revision: detail?.revision ?? null,
      confirmed: detail?.confirmed ?? null,
    })
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS)
  }

  fail(error: unknown, now = Date.now()): DiagnosticCategory {
    const category = classifyFailure(error)
    this.category = category
    this.note('error', now, { category })
    return category
  }

  setCategory(category: DiagnosticCategory, now = Date.now()) {
    this.category = category
    this.note('error', now, { category })
  }

  /** Capture before teardown; never throws and never delays the call by more than the bound. */
  async capture(
    room: unknown,
    reason: 'periodic' | 'teardown' | 'disconnected' | 'manual' = 'periodic',
    now = Date.now(),
  ): Promise<void> {
    try {
      const snapshot = await collectCallStats({ room, now })
      this.remember(snapshot, reason)
      if (snapshot.roomState) this.roomState = snapshot.roomState
      // Periodic refreshes only update the last stats; lifecycle events stay in the
      // bounded buffer instead of being pushed out by a stats tick every 4 seconds.
      if (reason !== 'periodic') {
        this.note('stats_captured', Date.now(), { trigger: reason })
        if (!snapshot.audio.available) this.note('stats_unavailable', Date.now(), { trigger: reason })
      }
    } catch {
      // Deliberately no error details: a stats read must never affect the call.
      this.note('stats_unavailable', Date.now(), { trigger: reason })
    }
  }

  /** Bounded history: a closing transport must not silently erase the last usable reading. */
  private remember(snapshot: CallStatsSnapshot, reason: StatsCapture['trigger']) {
    this.captures.push({ at: snapshot.at, generation: this.generation, trigger: reason, snapshot })
    if (this.captures.length > MAX_CAPTURES) this.captures.splice(0, this.captures.length - MAX_CAPTURES)
  }

  report(now = Date.now()): DiagnosticReport {
    const connectedMs = this.connectedAt ? now - this.connectedAt : null
    // Prefer the newest capture that actually measured audio; fall back to the newest one.
    const newest = this.captures.at(-1) ?? null
    const usable = [...this.captures].reverse().find(entry => entry.snapshot.audio.available) ?? newest
    const stats = usable?.snapshot ?? null
    const current = Boolean(usable && newest === usable && usable.snapshot.audio.available)
    const ageMs = usable ? Math.max(0, now - usable.at) : null
    const limitations: string[] = []
    if (!stats) limitations.push('Статистика WebRTC недоступна: транспорт уже закрыт или SDK не отдал её.')
    else {
      if (!stats.publisher) limitations.push('Publisher PC недоступен: ICE/кандидаты исходящего транспорта не прочитаны.')
      if (!stats.subscriber) limitations.push('Subscriber PC недоступен: ICE/кандидаты входящего транспорта не прочитаны.')
      if (!stats.audio.available) limitations.push('Счётчики аудио недоступны: байты не измерены.')
      if (usable && newest !== usable) {
        limitations.push(
          `Показан предыдущий пригодный снимок (возраст ${ageMs ?? 0} мс, поколение ${usable?.generation ?? 0}): это не текущее состояние, последний снимок статистики уже недоступен.`,
        )
      }
    }
    const own = this.publicationConfirmed
      ? 'confirmed'
      : this.connectedAt
        ? 'not_confirmed'
        : 'unknown'
    return {
      schema: 1,
      kind: 'burmalda-call-diagnostics',
      at: now,
      durationMs: this.startedAt ? now - this.startedAt : 0,
      connectedMs,
      generation: this.generation,
      category: this.category,
      roomState: this.roomState,
      e2ee: { state: this.e2eeState, revision: this.e2eeRevision },
      publication: { own, confirmedAt: this.publicationAt },
      mic: stats?.mic ?? { publication: 'unknown', enabled: null, muted: null, readyState: null },
      remoteAudio: stats?.remoteAudio ?? { publications: 0, subscribed: 0, tracks: 0 },
      audio: stats?.audio ?? {
        available: false,
        source: 'unavailable',
        outboundBytes: null,
        outboundPackets: null,
        inboundBytes: null,
        inboundPackets: null,
      },
      ice: { publisher: stats?.publisher ?? null, subscriber: stats?.subscriber ?? null },
      snapshot: {
        available: Boolean(stats?.audio.available),
        current,
        ageMs,
        generation: usable?.generation ?? null,
        trigger: usable?.trigger ?? null,
        history: this.captures.map(entry => ({
          trigger: entry.trigger,
          generation: entry.generation,
          ageMs: Math.max(0, now - entry.at),
          available: entry.snapshot.audio.available,
        })),
      },
      sources: {
        publisherPc: Boolean(stats?.publisher),
        subscriberPc: Boolean(stats?.subscriber),
        trackStats: stats?.trackStats ?? false,
      },
      events: this.events.slice(),
      limitations,
    }
  }
}

export function oneWaySuspect(report: DiagnosticReport): boolean {
  const { audio, publication, remoteAudio, connectedMs } = report
  if (!audio.available || audio.outboundBytes === null || audio.inboundBytes === null) return false
  if (publication.own !== 'confirmed') return false
  if (remoteAudio.publications === 0) return false
  return audio.outboundBytes > 0 && audio.inboundBytes === 0 && (connectedMs ?? 0) > 12_000
}

export function buildDiagnosticText(report: DiagnosticReport): string {
  return JSON.stringify(report, null, 2)
}

export function diagnosticsFilename(now = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return `burmalda-call-diagnostics-${stamp}.json`
}

export async function deliverDiagnostics(text: string, now = Date.now()): Promise<'copied' | 'downloaded'> {
  try {
    await navigator.clipboard.writeText(text)
    return 'copied'
  } catch {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = diagnosticsFilename(now)
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return 'downloaded'
  }
}
