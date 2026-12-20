// Per-sender call key agreement on top of the installed LiveKit E2EE worker.
//
// LiveKit's own FrameCryptor performs the media encryption; this class only decides
// which verified per-sender key goes into the SDK keyring, and when publishing may
// resume. Pure envelope crypto lives in callEnvelope.ts (unit-testable without the SDK).
import { BaseKeyProvider } from 'livekit-client'
import { BurmaldaError } from './language'
import { ackCallKey, fetchCallKeys, publishCallKey } from './calls'
import type { CallSnapshot } from './calls'
import { callKeyIndex, importCallKey, openCallKey, sealCallKey } from './callEnvelope'
import type { RosterKeys, WireEnvelope } from './callEnvelope'
import type { PrivateKeys } from './crypto'

export { rosterKeys } from './callEnvelope'
export type { RosterKeys, WireEnvelope } from './callEnvelope'

/** Per-identity keyring: the SDK's default non-shared mode (one key ring per sender). */
export class CallKeyProvider extends BaseKeyProvider {
  constructor() {
    super({ sharedKey: false, keySize: 256 })
  }

  install(identity: string, keyIndex: number, key: CryptoKey) {
    this.onSetEncryptionKey(key, identity, keyIndex)
  }
}

export type SyncStatus = 'pending' | 'ready' | 'error'
export type SyncResult = { status: SyncStatus; revision: number; message?: string }

export class CallKeySession {
  readonly provider = new CallKeyProvider()
  private readonly userId: string
  private readonly privateKeys: PrivateKeys
  private identity = ''
  private revision = -1
  private ownEnvelope: WireEnvelope | null = null
  private imported = new Map<string, number>()
  private acked = new Set<string>()
  private seen = new Set<string>()
  private ready = false
  private running: Promise<SyncResult> | null = null

  constructor(userId: string, keys: PrivateKeys) {
    this.userId = userId
    this.privateKeys = keys
  }

  get currentRevision() {
    return this.revision
  }

  get isReady() {
    return this.ready
  }

  setIdentity(identity: string) {
    this.identity = identity
  }

  /** Forget the previous revision's readiness; keys stay in the SDK ring as bounded history. */
  resetForRevision(revision: number) {
    this.revision = revision
    this.ownEnvelope = null
    this.imported.clear()
    this.acked.clear()
    this.ready = false
  }

  /**
   * Drive key agreement for the current media revision. Idempotent and serialized: safe
   * to call from the poll loop and immediately after join. Ready means every joined
   * sender's key is verified+imported and every recipient acknowledged our own key.
   */
  async sync(call: CallSnapshot, roster: RosterKeys[]): Promise<SyncResult> {
    if (this.running) return this.running
    this.running = this.runSync(call, roster).finally(() => {
      this.running = null
    })
    return this.running
  }

  private async runSync(call: CallSnapshot, roster: RosterKeys[]): Promise<SyncResult> {
    const revision = call.media.revision
    try {
      if (revision !== this.revision) this.resetForRevision(revision)
      const me = roster.find(item => item.userId === this.userId)
      if (!me) throw new BurmaldaError('Вы больше не участвуете в звонке.')
      if (me.identity !== this.identity) {
        // Takeover/rotation gave this account a new media identity: republish under it.
        this.identity = me.identity
        this.ownEnvelope = null
      }
      if (!this.ownEnvelope) {
        const sealed = await sealCallKey(call, me, roster, this.privateKeys)
        await publishCallKey(call.id, revision, callKeyIndex(revision), sealed.envelope)
        this.provider.install(this.identity, callKeyIndex(revision), await importCallKey(sealed.raw))
        this.ownEnvelope = sealed.envelope
      }
      const data = await fetchCallKeys(call.id, revision)
      for (const item of data.envelopes) {
        if (item.sender_id === this.userId) continue
        const sender = roster.find(entry => entry.userId === item.sender_id)
        if (!sender || sender.identity !== item.sender_identity) throw new BurmaldaError('Ключ от неизвестного участника звонка.')
        if (this.imported.get(item.sender_id) === revision) continue
        const opened = await openCallKey(item.envelope, {
          callId: call.id,
          conversationId: call.conversation_id,
          revision,
          viewerId: this.userId,
          sender,
          roster,
        }, this.privateKeys)
        const replay = `${opened.senderId}:${revision}:${opened.nonce}`
        if (this.seen.has(replay)) throw new BurmaldaError('Повторный конверт ключа отклонён.')
        this.seen.add(replay)
        this.provider.install(sender.identity, opened.keyIndex, await importCallKey(opened.mediaKey))
        this.imported.set(item.sender_id, revision)
      }
      for (const senderId of this.imported.keys()) {
        if (this.acked.has(senderId)) continue
        await ackCallKey(call.id, senderId, revision)
        this.acked.add(senderId)
      }
      const peers = roster.filter(item => item.userId !== this.userId).map(item => item.userId)
      const acknowledged = new Set(data.acks[this.userId] || [])
      const allAcked = peers.every(id => acknowledged.has(id))
      const allImported = peers.every(id => this.imported.get(id) === revision)
      if (allAcked && allImported) {
        this.ready = true
        return { status: 'ready', revision }
      }
      this.ready = false
      return { status: 'pending', revision }
    } catch (error) {
      this.ready = false
      return {
        status: 'error',
        revision,
        message: error instanceof BurmaldaError ? error.message : 'Не удалось согласовать ключи звонка.',
      }
    }
  }
}
