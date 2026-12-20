import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError, directRow, errorText, groupRow } from './lib/api'
import type { ChatRow, Conversation, Group, GroupInvitation, GroupMessage, History, Message, PublicUser, User } from './lib/api'
import type { Envelope, GroupEnvelope, PrivateKeys, PublicKey } from './lib/crypto'
import { decryptGroupMessage, decryptMessage, encryptGroupMessage, encryptMessage } from './lib/crypto'
import { Avatar, Icon, Mark, Spinner } from './components'
import CallPanel from './CallPanel'
import { useVoiceCall } from './lib/voiceCall'
import Settings from './Settings'
import { NewChat, PeerProfile } from './Dialogs'
import { GroupInfo, Invitations, NewGroup } from './Groups'
import { ChatImage } from './ChatImage'
import { ChatFile } from './ChatFile'
import { clipboardImages } from './lib/clipboard'
import { compressImage, encryptImage, imageDescriptor, uploadImage } from './lib/images'
import type { EncryptedImage, ImageDescriptor, PreparedImage } from './lib/images'
import { encryptFile, fileDescriptor, formatFileSize, parseFile, prepareFile, uploadFile } from './lib/files'
import type { EncryptedFile, FileDescriptor, PreparedFile } from './lib/files'
import { parseGroupPayload, parseTranslation } from './lib/payloads'
import { memberCount } from './lib/text'
import { BurmaldaError } from './lib/language'
import './styles/chat.css'

type ReadMessage = Message & {
  text: string
  invalid: boolean
  translated?: boolean
  image?: ImageDescriptor
  file?: FileDescriptor
  pendingFile?: PreparedFile
  fileStage?: 'encrypting' | 'uploading'
  status?: 'pending' | 'failed'
  error?: string
  sender?: PublicUser
}

type Outgoing = {
  chat: ChatRow
  text: string
  clientId: string
  createdAt: string
  prepared?: PreparedImage
  encrypted?: EncryptedImage
  image?: ImageDescriptor
  preparedFile?: PreparedFile
  encryptedFile?: EncryptedFile
  file?: FileDescriptor
  fileStage?: 'encrypting' | 'uploading'
  envelope?: Envelope | GroupEnvelope
  status: 'pending' | 'failed'
  error?: string
}

type Attachment = { chat: string; image: PreparedImage; url: string; name: string; id: string }
type FileAttachment = { chat: string; file: PreparedFile; id: string }
type View = 'chat' | 'settings'

const HIDDEN = 'Не удалось проверить подлинность сообщения. Содержимое скрыто.'
const MAX_TEXT = 3000
const MAX_BYTES = 12_000

function publicKeyPart(key: { n: string }): PublicKey {
  return { kty: 'RSA', n: key.n, e: 'AQAB' }
}

function sameDay(left: Date, right: Date) {
  return left.getFullYear() === right.getFullYear() && left.getMonth() === right.getMonth() && left.getDate() === right.getDate()
}

function dayLabel(value: string) {
  const date = new Date(value)
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (sameDay(date, today)) return 'Сегодня'
  if (sameDay(date, yesterday)) return 'Вчера'
  return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })
}

function timeLabel(value: string) {
  return new Date(value).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
}

function listTime(value: string) {
  const date = new Date(value)
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (sameDay(date, today)) return timeLabel(value)
  if (sameDay(date, yesterday)) return 'Вчера'
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })
}

function newId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function mergeMessages(current: ReadMessage[], incoming: ReadMessage[]) {
  const map = new Map<string, ReadMessage>()
  for (const message of current) map.set(message.envelope.client_id, message)
  for (const message of incoming) {
    const key = message.envelope.client_id
    const previous = map.get(key)
    if (!previous || previous.id <= message.id) {
      map.set(key, { ...message, delivered_at: message.delivered_at || previous?.delivered_at || null })
    }
  }
  return [...map.values()].sort((left, right) => left.id - right.id)
}

async function decodeDirectRow(row: Message, chatId: string, me: User, peer: PublicUser, keys: PrivateKeys): Promise<ReadMessage> {
  const own = row.envelope.sender_id === me.id
  const sender = own ? me.id : peer.id
  const recipient = own ? peer.id : me.id
  const signing = publicKeyPart(own ? me.signing_key : peer.signing_key)
  try {
    const payload = await decryptMessage(row.envelope, keys, me.id, signing, {
      conversation_id: chatId,
      sender_id: sender,
      recipient_id: recipient,
    })
    if (!own && row.envelope.recipient_id !== me.id) throw new BurmaldaError('recipient mismatch')
    if (row.envelope.v === 2) {
      const image = imageDescriptor(payload)
      if (image) return { ...row, text: '', image, invalid: false }
      return { ...row, text: '', file: parseFile(payload, row.envelope.client_id), invalid: false }
    }
    if (row.envelope.v === 3) {
      return { ...row, text: parseTranslation(payload), translated: true, invalid: false }
    }
    if (row.envelope.v !== 1) throw new BurmaldaError('unsupported version')
    return { ...row, text: payload, invalid: false }
  } catch {
    return { ...row, text: HIDDEN, invalid: true }
  }
}

async function decodeGroupRow(row: GroupMessage, chatId: string, me: User, keys: PrivateKeys): Promise<ReadMessage> {
  try {
    const envelope = row.envelope as unknown as GroupEnvelope
    if (envelope.v !== 4) throw new BurmaldaError('unsupported group version')
    const payload = await decryptGroupMessage(envelope, keys, me.id, row.sender.signing_key, {
      conversation_id: chatId,
      sender_id: row.envelope.sender_id,
    })
    const decoded = parseGroupPayload(payload)
    if (decoded.kind === 'translation') {
      return { ...row, text: decoded.text, translated: true, sender: row.sender, invalid: false }
    }
    const image = imageDescriptor(decoded.text)
    if (image) return { ...row, text: '', image, sender: row.sender, invalid: false }
    const file = fileDescriptor(decoded.text, envelope.client_id)
    return { ...row, text: file ? '' : decoded.text, file, sender: row.sender, invalid: false }
  } catch {
    return { ...row, text: HIDDEN, sender: row.sender, invalid: true }
  }
}

export default function Messenger({
  user,
  keys,
  onExpired,
  onLogout,
  onUser,
}: {
  user: User
  keys: PrivateKeys
  onExpired: () => void
  onLogout: () => void
  onUser?: (user: User) => void
}) {
  const [profile, setProfile] = useState(user)
  useEffect(() => { setProfile(user) }, [user])
  const updateProfile = useCallback((next: User) => {
    setProfile(next)
    onUser?.(next)
  }, [onUser])

  const voice = useVoiceCall({ user: profile, keys, onExpired })
  const [view, setView] = useState<View>('chat')
  const [chats, setChats] = useState<ChatRow[]>([])
  const [invitations, setInvitations] = useState<GroupInvitation[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all' | 'unread'>('all')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ReadMessage[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [historyRefresh, setHistoryRefresh] = useState(0)
  const [hasOlder, setHasOlder] = useState(false)
  const [olderLoading, setOlderLoading] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [sendError, setSendError] = useState('')
  const [outgoing, setOutgoing] = useState<Outgoing[]>([])
  const [acks, setAcks] = useState<Record<number, string[]>>({})
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [fileAttachments, setFileAttachments] = useState<FileAttachment[]>([])
  const [fileError, setFileError] = useState('')
  const [imageMenu, setImageMenu] = useState(false)
  const [imageBusy, setImageBusy] = useState(false)
  const [imageError, setImageError] = useState('')
  const [newChatOpen, setNewChatOpen] = useState(false)
  const [newGroupOpen, setNewGroupOpen] = useState(false)
  const [peerOpen, setPeerOpen] = useState(false)
  const [groupOpen, setGroupOpen] = useState(false)

  const chatsRef = useRef(chats)
  chatsRef.current = chats
  const activeRef = useRef<string | null>(null)
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const fileAttachmentsRef = useRef(fileAttachments)
  fileAttachmentsRef.current = fileAttachments
  const pending = useRef(new Map<string, Outgoing>())
  const inFlight = useRef(new Set<string>())
  const acknowledged = useRef(new Set<number>())
  const historyVersion = useRef(0)
  const imageSelection = useRef(0)
  const readSent = useRef(0)
  const stick = useRef(true)
  const imageInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const thread = useRef<HTMLDivElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)

  const fail = useCallback((incoming: unknown, setter: (value: string) => void) => {
    if (incoming instanceof ApiError && incoming.status === 401) onExpired()
    else setter(errorText(incoming))
  }, [onExpired])

  useEffect(() => {
    const alive = { current: true }
    return () => {
      alive.current = false
      attachmentsRef.current.forEach(item => URL.revokeObjectURL(item.url))
      pending.current.clear()
      inFlight.current.clear()
    }
  }, [])

  function choose(id: string | null) {
    if (activeRef.current === id) {
      setView('chat')
      return
    }
    activeRef.current = id
    historyVersion.current += 1
    imageSelection.current += 1
    readSent.current = 0
    stick.current = true
    setActiveId(id)
    setView('chat')
    setMessages([])
    setHistoryLoading(Boolean(id))
    setHistoryError('')
    setHasOlder(false)
    setOlderLoading(false)
    setSendError('')
    setImageError('')
    setFileError('')
    setImageMenu(false)
    setImageBusy(false)
    setPeerOpen(false)
    setGroupOpen(false)
  }

  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const [direct, groups, invites] = await Promise.all([
          api<{ conversations: Conversation[] }>('/conversations', { signal: controller.signal }),
          api<{ groups: Group[] }>('/groups', { signal: controller.signal }),
          api<{ invitations: GroupInvitation[] }>('/groups/invitations', { signal: controller.signal }),
        ])
        if (!alive) return
        const rows = [...direct.conversations.map(directRow), ...groups.groups.map(groupRow)]
          .sort((left, right) => right.updated_at.localeCompare(left.updated_at) || left.id.localeCompare(right.id))
        setInvitations(invites.invitations)
        setChats(old => {
          const current = old.find(chat => chat.id === activeRef.current)
          return current && current.kind === 'direct' && !rows.some(chat => chat.id === current.id)
            ? [current, ...rows]
            : rows
        })
        setListError('')
      } catch (incoming) {
        if (alive) fail(incoming, setListError)
      } finally {
        if (alive) {
          setListLoading(false)
          timer = setTimeout(poll, 2500)
        }
      }
    }
    void poll()
    return () => {
      alive = false
      controller.abort()
      clearTimeout(timer)
    }
  }, [refresh, fail])

  useEffect(() => {
    if (listLoading || activeId || !chats.length) return
    choose(chats[0].id)
  }, [activeId, chats, listLoading])

  useEffect(() => {
    if (activeId && !chats.some(chat => chat.id === activeId)) {
      activeRef.current = null
      setActiveId(null)
      setMessages([])
      setHistoryLoading(false)
    }
  }, [activeId, chats])

  const active = useMemo(() => chats.find(chat => chat.id === activeId) ?? null, [activeId, chats])
  const peerId = active?.peer?.id ?? ''
  const peerSigningN = active?.peer?.signing_key.n ?? ''
  const unreadTotal = chats.reduce((sum, chat) => sum + chat.unread_count, 0)
  const archived = active?.kind === 'group' && active.state === 'archive'
  const blocked = Boolean(active?.is_blocked)
  const busy = outgoing.some(item => item.chat.id === activeId && item.status === 'pending')
  const draft = activeId ? drafts[activeId] || '' : ''
  const tooLong = [...draft].length > MAX_TEXT
  const activeAttachments = attachments.filter(item => item.chat === activeId)
  const activeFile = fileAttachments.find(item => item.chat === activeId)

  useEffect(() => {
    document.title = unreadTotal ? `(${unreadTotal}) Burmalda Desktop` : 'Burmalda Desktop'
    return () => { document.title = 'Burmalda Desktop' }
  }, [unreadTotal])

  useEffect(() => {
    if (!activeId || view !== 'chat') return
    const chat = active
    if (!chat) return
    const group = chat.kind === 'group'
    const peer = chat.peer
    if (!group && !peer) return
    const archive = group && chat.state === 'archive'
    const chatId = chat.id
    const version = ++historyVersion.current
    const controller = new AbortController()
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    let first = true
    let latest = 0
    let receiptCursor = 0
    setHistoryLoading(true)
    setHistoryError('')

    const current = () => alive && version === historyVersion.current && !controller.signal.aborted

    async function poll() {
      let catchUp = false
      try {
        const query = first ? '' : `?after=${latest}`
        let decoded: ReadMessage[] = []
        let hasMore = false
        if (group) {
          const result = await api<{ messages: GroupMessage[]; has_more: boolean }>(`/groups/${chatId}/messages${query}`, { signal: controller.signal })
          hasMore = result.has_more
          decoded = await Promise.all(result.messages.map(row => decodeGroupRow(row, chatId, profile, keys)))
          if (!archive) {
            const receipts = await api<{ receipts: { message_id: number; user_id: string; delivered_at: string }[]; has_more: boolean }>(
              `/groups/${chatId}/receipts?after=${receiptCursor}`,
              { signal: controller.signal },
            )
            if (!current()) return
            const batch: Record<number, string[]> = {}
            for (const receipt of receipts.receipts) {
              (batch[receipt.message_id] ||= []).push(receipt.user_id)
              receiptCursor = Math.max(receiptCursor, receipt.message_id)
            }
            if (Object.keys(batch).length) {
              setAcks(old => {
                const next = { ...old }
                for (const [id, users] of Object.entries(batch)) next[Number(id)] = [...new Set([...(next[Number(id)] || []), ...users])]
                return next
              })
            }
            catchUp = receipts.has_more
          }
        } else if (peer) {
          const result = await api<History>(`/conversations/${chatId}/messages${query}`, { signal: controller.signal })
          hasMore = result.has_more
          decoded = await Promise.all(result.messages.map(row => decodeDirectRow(row, chatId, profile, peer, keys)))
          const receipts = await api<{ receipts: { id: number; message_id: number; delivered_at: string }[]; has_more: boolean }>(
            `/conversations/${chatId}/receipts?after=${receiptCursor}`,
            { signal: controller.signal },
          )
          if (!current()) return
          const delivered = new Map<number, string>()
          for (const receipt of receipts.receipts) {
            delivered.set(receipt.message_id, receipt.delivered_at)
            receiptCursor = receipt.id
          }
          catchUp = receipts.has_more
          if (delivered.size) {
            setMessages(old => old.map(message => delivered.has(message.id) ? { ...message, delivered_at: delivered.get(message.id)! } : message))
          }
        }
        if (!current()) return
        for (const message of decoded) pending.current.delete(message.envelope.client_id)
        setOutgoing([...pending.current.values()])
        setMessages(old => mergeMessages(old, decoded))
        if (first) {
          setHasOlder(hasMore)
          first = false
        } else {
          catchUp = catchUp || hasMore
        }
        latest = Math.max(latest, ...decoded.map(message => message.id))

        if (!archive && decoded.length) {
          const fresh = decoded.filter(message => message.envelope.sender_id !== profile.id && !message.invalid && !acknowledged.current.has(message.id))
          if (fresh.length) {
            const results = await Promise.all(fresh.map(async message => {
              try {
                await api(group ? `/groups/${chatId}/messages/${message.id}/receipt` : `/messages/${message.id}/receipt`, {
                  method: 'POST',
                  signal: controller.signal,
                })
                acknowledged.current.add(message.id)
                return null
              } catch (incoming) {
                return incoming
              }
            }))
            if (results.some(result => result instanceof ApiError && result.status === 401)) {
              onExpired()
              return
            }
          }
        }
        setHistoryError('')
      } catch (incoming) {
        if (!current()) return
        if (incoming instanceof ApiError && incoming.status === 401) onExpired()
        else if (!(incoming instanceof DOMException && incoming.name === 'AbortError')) fail(incoming, setHistoryError)
      } finally {
        if (current()) {
          setHistoryLoading(false)
          timer = setTimeout(poll, catchUp ? 0 : 2000)
        }
      }
    }
    void poll()
    return () => {
      alive = false
      controller.abort()
      clearTimeout(timer)
    }
    // Public keys are immutable; a profile display-name change must not reset the cursor.
  }, [activeId, active?.kind, active?.state, view, peerId, peerSigningN, keys, profile.id, profile.signing_key.n, fail, onExpired, historyRefresh])

  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    let timer: ReturnType<typeof setTimeout>
    let cursor = 0
    async function poll() {
      let catchUp = false
      try {
        const result = await api<{ items: { message: Message; sender: PublicUser }[]; has_more: boolean }>(
          `/inbox?after=${cursor}&scope=all`,
          { signal: controller.signal },
        )
        for (const item of result.items) {
          if (controller.signal.aborted) return
          const envelope = item.message.envelope as unknown as Envelope | GroupEnvelope
          try {
            if (envelope.v === 4) {
              const groupEnvelope = envelope as unknown as GroupEnvelope
              await decryptGroupMessage(groupEnvelope, keys, profile.id, item.sender.signing_key, {
                conversation_id: envelope.conversation_id,
                sender_id: envelope.sender_id,
              })
            } else {
              const payload = await decryptMessage(envelope, keys, profile.id, item.sender.signing_key, {
                conversation_id: envelope.conversation_id,
                sender_id: envelope.sender_id,
                recipient_id: profile.id,
              })
              if (envelope.v === 2) {
                if (!imageDescriptor(payload)) parseFile(payload, envelope.client_id)
              }
              if (envelope.v === 3) parseTranslation(payload)
            }
          } catch {
            // Undecryptable rows stay unacknowledged without blocking the rest.
            continue
          }
          if (controller.signal.aborted) return
          if (envelope.v === 4) {
            await api(`/groups/${envelope.conversation_id}/messages/${item.message.id}/receipt`, { method: 'POST', signal: controller.signal })
          } else {
            await api(`/messages/${item.message.id}/receipt`, { method: 'POST', signal: controller.signal })
          }
        }
        if (result.items.length) cursor = result.items[result.items.length - 1].message.id
        catchUp = result.has_more
      } catch (incoming) {
        if (!controller.signal.aborted) fail(incoming, setListError)
      } finally {
        if (alive && !controller.signal.aborted) timer = setTimeout(poll, catchUp ? 0 : 2500)
      }
    }
    void poll()
    return () => {
      alive = false
      controller.abort()
      clearTimeout(timer)
    }
  }, [keys, profile.id, fail])

  useEffect(() => {
    if (!activeId) return
    const chatId = activeId
    const group = active?.kind === 'group'
    if (archived || view !== 'chat') return
    let sent = readSent.current
    let sending = false
    const controller = new AbortController()
    async function acknowledgeVisible() {
      if (document.visibilityState !== 'visible' || sending) return
      const pane = thread.current
      if (!pane) return
      const bounds = pane.getBoundingClientRect()
      let max = 0
      pane.querySelectorAll<HTMLElement>('[data-message-id]').forEach(row => {
        const rect = row.getBoundingClientRect()
        if (row.dataset.image === 'true' && !row.querySelector('img')) return
        if (rect.bottom > bounds.top && rect.top < bounds.bottom && rect.width > 0 && rect.height > 0) {
          max = Math.max(max, Number(row.dataset.messageId))
        }
      })
      if (!max || max <= sent) return
      sending = true
      try {
        await api(`/${group ? 'groups' : 'conversations'}/${chatId}/read`, {
          method: 'POST',
          body: JSON.stringify({ message_id: max }),
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        sent = max
        readSent.current = max
        setChats(old => old.map(chat => chat.id === chatId ? { ...chat, unread_count: 0 } : chat))
      } catch (incoming) {
        if (!controller.signal.aborted && incoming instanceof ApiError && incoming.status === 401) onExpired()
      } finally {
        sending = false
      }
    }
    const timer = setInterval(() => void acknowledgeVisible(), 1000)
    void acknowledgeVisible()
    document.addEventListener('visibilitychange', acknowledgeVisible)
    return () => {
      clearInterval(timer)
      controller.abort()
      document.removeEventListener('visibilitychange', acknowledgeVisible)
    }
  }, [activeId, active?.kind, archived, view, historyLoading, messages.length, outgoing.length, onExpired])

  const lastId = messages.length ? messages[messages.length - 1].id : 0
  const pendingCount = outgoing.length
  useEffect(() => {
    if (!stick.current) return
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [activeId, lastId, pendingCount])

  // Keep the latest visible reply when the call panel changes the viewport,
  // without pulling the reader away from history.
  useEffect(() => {
    const pane = thread.current
    if (!pane) return
    const resize = new ResizeObserver(() => {
      if (stick.current) pane.scrollTop = pane.scrollHeight
    })
    resize.observe(pane)
    return () => resize.disconnect()
  }, [activeId, view])

  async function selectImages(files: File[]) {
    const chat = active
    if (!chat || chat.is_blocked || (chat.kind === 'group' && chat.state === 'archive') || imageBusy || !files.length) return
    const chatId = chat.id
    const version = ++imageSelection.current
    const available = 5 - attachmentsRef.current.filter(item => item.chat === chatId).length
    if (available <= 0) {
      setImageError('К сообщению можно прикрепить не больше 5 картинок.')
      return
    }
    setImageBusy(true)
    setImageError(files.length > available ? 'Можно прикрепить не больше 5 картинок. Лишние не добавлены.' : '')
    try {
      for (const file of files.slice(0, Math.max(0, available))) {
        try {
          const image = await compressImage(file)
          if (activeRef.current !== chatId || imageSelection.current !== version) break
          if (attachmentsRef.current.filter(item => item.chat === chatId).length >= 5) break
          const item = { chat: chatId, image, url: URL.createObjectURL(image.blob), name: file.name, id: newId() }
          setAttachments(old => {
            const next = [...old, item]
            attachmentsRef.current = next
            return next
          })
        } catch (incoming) {
          if (imageSelection.current === version) setImageError(errorText(incoming))
        }
      }
    } finally {
      if (imageSelection.current === version) setImageBusy(false)
    }
  }

  async function pasteImages() {
    setImageMenu(false)
    try {
      await selectImages(await clipboardImages())
    } catch (incoming) {
      setImageError(errorText(incoming))
    }
  }

  function removeAttachment(item: Attachment) {
    URL.revokeObjectURL(item.url)
    setAttachments(old => {
      const next = old.filter(row => row.id !== item.id)
      attachmentsRef.current = next
      return next
    })
    composer.current?.focus()
  }

  function selectFile(files: File[]) {
    const chat = active
    if (!chat || chat.is_blocked || (chat.kind === 'group' && chat.state === 'archive') || busy || imageBusy || !files.length) return
    try {
      const prepared = prepareFile(files[0])
      const item: FileAttachment = { chat: chat.id, file: prepared, id: newId() }
      setFileAttachments(old => {
        const next = [...old.filter(row => row.chat !== chat.id), item]
        fileAttachmentsRef.current = next
        return next
      })
      setFileError('')
    } catch (incoming) {
      setFileError(errorText(incoming))
    }
  }

  function cancelFile() {
    if (!activeId) return
    setFileAttachments(old => {
      const next = old.filter(item => item.chat !== activeId)
      fileAttachmentsRef.current = next
      return next
    })
    setFileError('')
  }

  function sendFile() {
    const chat = active
    if (!chat || chat.is_blocked || archived || busy || imageBusy) return
    const selected = fileAttachmentsRef.current.find(item => item.chat === chat.id)
    if (!selected) return
    setFileAttachments(old => {
      const next = old.filter(item => item.id !== selected.id)
      fileAttachmentsRef.current = next
      return next
    })
    setFileError('')
    void transmit({
      chat,
      text: '',
      preparedFile: selected.file,
      clientId: newId(),
      createdAt: new Date().toISOString(),
      status: 'pending',
    })
  }

  async function older() {
    const chat = active
    if (!chat || !messages.length || olderLoading) return
    const chatId = chat.id
    const before = messages[0].id
    setOlderLoading(true)
    try {
      let decoded: ReadMessage[]
      let more: boolean
      if (chat.kind === 'group') {
        const result = await api<{ messages: GroupMessage[]; has_more: boolean }>(`/groups/${chatId}/messages?before=${before}`)
        decoded = await Promise.all(result.messages.map(row => decodeGroupRow(row, chatId, profile, keys)))
        more = result.has_more
      } else if (chat.peer) {
        const result = await api<History>(`/conversations/${chatId}/messages?before=${before}`)
        decoded = await Promise.all(result.messages.map(row => decodeDirectRow(row, chatId, profile, chat.peer!, keys)))
        more = result.has_more
      } else {
        return
      }
      if (activeRef.current !== chatId) return
      const pane = thread.current
      const height = pane?.scrollHeight ?? 0
      const top = pane?.scrollTop ?? 0
      setMessages(old => mergeMessages(old, decoded))
      setHasOlder(more)
      setHistoryError('')
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (pane) pane.scrollTop = pane.scrollHeight - height + top
      }))
    } catch (incoming) {
      if (activeRef.current === chatId) fail(incoming, setHistoryError)
    } finally {
      if (activeRef.current === chatId) setOlderLoading(false)
    }
  }

  async function groupEnvelope(chat: ChatRow, text: string, clientId: string) {
    const recipients = chat.members.map(member => member.id)
    return encryptGroupMessage(text, {
      conversation_id: chat.id,
      sender_id: profile.id,
      client_id: clientId,
      epoch: chat.epoch,
      recipients,
    }, keys, Object.fromEntries(chat.members.map(member => [member.id, member.encryption_key])))
  }

  async function transmit(item: Outgoing) {
    if (inFlight.current.has(item.clientId)) return
    inFlight.current.add(item.clientId)
    item.status = 'pending'
    item.error = undefined
    pending.current.set(item.clientId, item)
    setOutgoing([...pending.current.values()])
    try {
      const group = item.chat.kind === 'group'
      const checkBlock = () => {
        if (chatsRef.current.find(chat => chat.id === item.chat.id)?.is_blocked) {
          throw new BurmaldaError('Вы заблокировали этого пользователя. Разблокируйте его в профиле.')
        }
      }
      checkBlock()
      if (item.prepared && !item.image) {
        item.encrypted ||= await encryptImage(item.prepared, item.chat.id, item.clientId)
        checkBlock()
        item.image = await uploadImage(item.encrypted, item.chat.id, item.clientId)
        item.text = ''
      }
      if (item.preparedFile && !item.file) {
        item.fileStage = item.encryptedFile ? 'uploading' : 'encrypting'
        setOutgoing([...pending.current.values()])
        item.encryptedFile ||= await encryptFile(item.preparedFile, item.chat.id, item.clientId)
        checkBlock()
        item.fileStage = 'uploading'
        setOutgoing([...pending.current.values()])
        item.file = await uploadFile(item.encryptedFile, item.chat.id, item.clientId)
        item.text = ''
        item.fileStage = undefined
      }
      const payload = item.file ? JSON.stringify(item.file) : item.image ? JSON.stringify(item.image) : item.text
      let message: Message
      if (group) {
        let target = item.chat
        item.envelope ||= await groupEnvelope(target, payload, item.clientId)
        try {
          ;({ message } = await api<{ message: Message }>(`/groups/${target.id}/messages`, {
            method: 'POST',
            body: JSON.stringify(item.envelope),
          }))
        } catch (incoming) {
          if (!(incoming instanceof ApiError) || incoming.status !== 409 || incoming.code !== 'stale_epoch') throw incoming
          const { groups } = await api<{ groups: Group[] }>('/groups')
          const fresh = groups.find(row => row.id === target.id)
          if (!fresh) throw new BurmaldaError('Вы больше не участник этой группы.')
          if (fresh.state === 'archive') throw new BurmaldaError('Вы больше не участник этой группы.')
          target = groupRow(fresh)
          item.chat = target
          setChats(old => old.map(row => row.id === target.id ? target : row))
          item.envelope = await groupEnvelope(target, payload, item.clientId)
          ;({ message } = await api<{ message: Message }>(`/groups/${target.id}/messages`, {
            method: 'POST',
            body: JSON.stringify(item.envelope),
          }))
        }
      } else {
        const peer = item.chat.peer
        if (!peer) throw new BurmaldaError('Переписка недоступна.')
        item.envelope ||= await encryptMessage(
          payload,
          {
            conversation_id: item.chat.id,
            sender_id: profile.id,
            recipient_id: peer.id,
            client_id: item.clientId,
          },
          keys,
          profile.encryption_key,
          peer.encryption_key,
          item.image || item.file ? 2 : 1,
        )
        checkBlock()
        ;({ message } = await api<{ message: Message }>(`/conversations/${item.chat.id}/messages`, {
          method: 'POST',
          body: JSON.stringify(item.envelope),
        }))
      }
      pending.current.delete(item.clientId)
      setOutgoing([...pending.current.values()])
      if (activeRef.current === item.chat.id) {
        setMessages(old => mergeMessages(old, [{
          ...message,
          text: item.image || item.file ? '' : item.text,
          image: item.image,
          file: item.file,
          invalid: false,
          sender: group ? profile : undefined,
        }]))
        composer.current?.focus()
      }
      setChats(old => old.map(row => row.id === item.chat.id ? { ...row, has_messages: true, updated_at: message.created_at } : row))
      setRefresh(value => value + 1)
    } catch (incoming) {
      if (pending.current.has(item.clientId)) {
        if (incoming instanceof ApiError && incoming.status === 401) onExpired()
        else {
          item.status = 'failed'
          item.error = errorText(incoming)
          setOutgoing([...pending.current.values()])
        }
      }
    } finally {
      inFlight.current.delete(item.clientId)
    }
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!active || active.is_blocked || archived || busy || imageBusy || activeFile) return
    const selected = attachments.filter(item => item.chat === active.id)
    if (selected.length) {
      setAttachments(old => {
        const next = old.filter(item => item.chat !== active.id)
        attachmentsRef.current = next
        return next
      })
      selected.forEach(item => {
        URL.revokeObjectURL(item.url)
        void transmit({
          chat: active,
          text: '',
          prepared: item.image,
          clientId: newId(),
          createdAt: new Date().toISOString(),
          status: 'pending',
        })
      })
      return
    }
    const text = draft.trim()
    if (!text || tooLong || new TextEncoder().encode(text).length > MAX_BYTES) {
      if (text && (tooLong || new TextEncoder().encode(text).length > MAX_BYTES)) setSendError('Сообщение слишком длинное: до 3000 символов и 12 000 байт.')
      return
    }
    setDrafts(old => ({ ...old, [active.id]: '' }))
    setSendError('')
    void transmit({
      chat: active,
      text,
      clientId: newId(),
      createdAt: new Date().toISOString(),
      status: 'pending',
    })
  }

  function retry(message: ReadMessage) {
    const item = pending.current.get(message.envelope.client_id)
    if (item) void transmit(item)
  }

  function setBlocked(peer: string, value: boolean) {
    setChats(old => old.map(chat => chat.peer?.id === peer ? { ...chat, is_blocked: value } : chat))
    setRefresh(count => count + 1)
  }

  const visibleChats = useMemo(() => {
    const query = search.trim().replace(/^@/, '').toLocaleLowerCase('ru-RU')
    return chats.filter(chat => {
      if (filter === 'unread' && chat.unread_count === 0) return false
      if (!query) return true
      return `${chat.title} ${chat.peer?.username || ''}`.toLocaleLowerCase('ru-RU').includes(query)
    })
  }, [chats, filter, search])

  const visibleMessages: ReadMessage[] = useMemo(() => {
    const extras = outgoing
      .filter(item => item.chat.id === activeId && !messages.some(message => message.envelope.client_id === item.clientId))
      .map((item): ReadMessage => ({
        id: -1,
        envelope: (item.envelope || { client_id: item.clientId, sender_id: profile.id }) as Envelope,
        text: item.image || item.file || item.preparedFile ? '' : item.text,
        image: item.image,
        file: item.file,
        pendingFile: item.preparedFile,
        fileStage: item.fileStage,
        invalid: false,
        created_at: item.createdAt,
        delivered_at: null,
        status: item.status,
        error: item.error,
        sender: item.chat.kind === 'group' ? profile : undefined,
      }))
    return [...messages, ...extras]
  }, [messages, outgoing, activeId, profile])

  return (
    <div className="app-shell">
      <aside className="sidebar" aria-label="Список чатов">
        <header className="sidebar-head">
          <div className="sidebar-title-row">
            <Mark size="sm" />
            <h1>Чаты</h1>
            <span className="sidebar-actions">
              <button type="button" className="icon-button" onClick={() => setNewGroupOpen(true)} aria-label="Новая группа" title="Новая группа">
                <Icon name="users" size={18} />
              </button>
              <button type="button" className="icon-button new-chat-button" onClick={() => setNewChatOpen(true)} aria-label="Начать новую переписку" title="Начать переписку">
                <Icon name="plus" size={18} />
              </button>
            </span>
          </div>
          <div className="search-field">
            <Icon name="search" size={15} />
            <input
              type="search"
              placeholder="Поиск по чатам"
              aria-label="Поиск по чатам"
              autoComplete="off"
              value={search}
              onChange={event => setSearch(event.currentTarget.value)}
            />
            {search && (
              <button type="button" className="search-clear" aria-label="Очистить поиск" onClick={() => setSearch('')}>
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
          <div className="filter-tabs" role="group" aria-label="Фильтр чатов">
            <button type="button" className={`filter-tab${filter === 'all' ? ' is-active' : ''}`} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>Все</button>
            <button type="button" className={`filter-tab${filter === 'unread' ? ' is-active' : ''}`} aria-pressed={filter === 'unread'} onClick={() => setFilter('unread')}>
              Непрочитанные {unreadTotal > 0 && <span className="filter-count">{unreadTotal}</span>}
            </button>
          </div>
        </header>

        <Invitations
          items={invitations}
          onExpired={onExpired}
          onChanged={() => setRefresh(value => value + 1)}
          onAccepted={group => {
            const row = groupRow(group)
            setChats(old => old.some(chat => chat.id === row.id) ? old.map(chat => chat.id === row.id ? row : chat) : [row, ...old])
            choose(row.id)
            setRefresh(value => value + 1)
          }}
        />

        <div className="conversation-list" role="group" aria-label="Чаты">
          {listLoading && !chats.length && <p className="list-state"><Spinner /> Загружаем чаты…</p>}
          {listError && !chats.length && (
            <div className="list-state list-state-error">
              <p className="error-notice" role="alert">{listError}</p>
              <button type="button" className="button button-outline" onClick={() => setRefresh(value => value + 1)}>Повторить</button>
            </div>
          )}
          {!listLoading && !chats.length && !listError && (
            <div className="list-state list-state-empty"><p>Пока нет чатов</p></div>
          )}
          {visibleChats.map(chat => (
            <button
              key={chat.id}
              type="button"
              className={`conversation${view === 'chat' && chat.id === activeId ? ' is-active' : ''}${chat.unread_count > 0 ? ' is-unread' : ''}`}
              data-chat={chat.id}
              aria-current={view === 'chat' && chat.id === activeId ? 'true' : undefined}
              onClick={() => {
                choose(chat.id)
                if (chat.unread_count > 0) {
                  setChats(old => old.map(row => row.id === chat.id ? { ...row, unread_count: 0 } : row))
                }
              }}
            >
              <Avatar name={chat.title} id={chat.id} src={chat.avatar_url} />
              <span className="conversation-body">
                <span className="conversation-top">
                  <span className="conversation-title-wrap">
                    <span className="conversation-name">{chat.title}</span>
                    {chat.is_contact && <span className="contact-marker" title="Контакт" aria-label="Контакт">★</span>}
                    {chat.kind === 'group' && <span className="group-marker" aria-label="Группа" title="Группа">группа</span>}
                    {chat.state === 'archive' && <span className="archive-badge" title="Только чтение">архив</span>}
                  </span>
                  <span className="conversation-time">{listTime(chat.updated_at)}</span>
                </span>
                <span className="conversation-bottom">
                  <span className="conversation-preview">
                    {chat.kind === 'group'
                      ? chat.state === 'archive' ? 'Архив · только чтение' : chat.has_messages ? 'Групповой чат' : memberCount(chat.members.length)
                      : `@${chat.peer?.username || ''}`}
                  </span>
                  {chat.unread_count > 0 && <span className="unread-count" aria-label={`${chat.unread_count} непрочитанных`}>{chat.unread_count > 99 ? '99+' : chat.unread_count}</span>}
                </span>
              </span>
            </button>
          ))}
          {!visibleChats.length && chats.length > 0 && (
            <p className="list-state">Ничего не нашлось. <button type="button" className="text-button" onClick={() => { setSearch(''); setFilter('all') }}>Сбросить</button></p>
          )}
        </div>

        <footer className="sidebar-foot">
          <button type="button" className="sidebar-profile" aria-label="Настройки" title="Настройки"
            aria-pressed={view === 'settings'} onClick={() => setView(view === 'settings' ? 'chat' : 'settings')}>
            <Avatar name={profile.display_name} id={profile.id} src={profile.avatar_url} small />
            <span className="account-name"><strong>{profile.display_name}</strong><small>@{profile.username}</small></span>
            <Icon name="settings" size={19} />
          </button>
        </footer>
      </aside>

      <main className="main">
        {view === 'settings' ? (
          <Settings user={profile} onLogout={onLogout} onBack={() => setView('chat')} onUser={updateProfile} onBlockChanged={setBlocked} onExpired={onExpired} />
        ) : active ? (
          <section className="chat-pane" aria-label="Переписка">
            <header className="chat-header">
              <div className="chat-header-inner">
                <button
                  type="button"
                  className="chat-avatar-button"
                  aria-label={active.kind === 'group' ? 'О группе' : `Профиль @${active.peer?.username || ''}`}
                  onClick={() => active.kind === 'group' ? setGroupOpen(true) : setPeerOpen(true)}
                >
                  <Avatar name={active.title} id={active.kind === 'group' ? active.id : active.peer?.id || active.id} src={active.avatar_url} />
                </button>
                <div className="chat-heading">
                  <h2>{active.title}</h2>
                  <p>
                    {active.kind === 'group'
                      ? active.state === 'archive'
                        ? 'Архив · только чтение'
                        : `${memberCount(active.members.length)} · владелец @${active.members.find(member => member.id === active.owner_id)?.username || '—'}`
                      : `@${active.peer?.username || ''}`}
                  </p>
                </div>
                <div className="chat-actions">
                  <span className="chat-security" title="Сквозное шифрование сообщений" aria-label="Сквозное шифрование сообщений">
                    <Icon name="lock" size={13} />E2EE
                  </span>
                  {!archived && !blocked && !voice.call && (
                    <button
                      type="button"
                      className="button button-outline call-button"
                      onClick={() => void voice.begin(active.id)}
                      disabled={voice.busy !== null}
                      title={active.kind === 'group' ? 'Позвонить в группу' : 'Позвонить'}
                    >
                      <Icon name="phone" size={17} /><span>{active.kind === 'group' ? 'Позвонить в группу' : 'Позвонить'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="button button-outline chat-info-button"
                    onClick={() => active.kind === 'group' ? setGroupOpen(true) : setPeerOpen(true)}
                  >
                    {active.kind === 'group' ? 'О группе' : 'Профиль'}
                  </button>
                </div>
              </div>
            </header>

            <div
              ref={thread}
              className="thread"
              aria-live="polite"
              aria-label="Сообщения"
              onScroll={event => {
                const pane = event.currentTarget
                stick.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 40
              }}
            >
              <div className="thread-inner">
                {hasOlder && (
                  <button type="button" className="older-button" onClick={() => void older()} disabled={olderLoading}>
                    {olderLoading ? <><Spinner /> Загружаем…</> : 'Загрузить ранее'}
                  </button>
                )}
                {historyLoading && !visibleMessages.length && <p className="thread-state"><Spinner /> Открываем историю…</p>}
                {historyError && (
                  <div className="thread-state thread-state-error">
                    <p className="error-notice" role="alert">{historyError}</p>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        setHistoryLoading(true)
                        setHistoryRefresh(value => value + 1)
                      }}
                    >
                      Повторить загрузку
                    </button>
                  </div>
                )}
                {!historyLoading && !visibleMessages.length && !historyError && (
                  <div className="thread-empty"><p>Сообщений пока нет</p></div>
                )}
                {visibleMessages.map((message, index) => {
                  const own = message.envelope.sender_id === profile.id
                  const previous = visibleMessages[index - 1]
                  const divider = !previous || !sameDay(new Date(previous.created_at), new Date(message.created_at))
                  const image = message.image && !message.invalid ? message.image : undefined
                  const file = message.file && !message.invalid ? message.file : undefined
                  const pendingFile = message.pendingFile && !message.invalid ? message.pendingFile : undefined
                  const delivered = (() => {
                    if (active.kind !== 'group') return message.delivered_at
                    const recipients = ((message.envelope as unknown as GroupEnvelope).recipients || []).filter(id => id !== message.envelope.sender_id)
                    const acked = acks[message.id] || []
                    return recipients.length > 0 && recipients.every(id => acked.includes(id)) ? (message.delivered_at || 'group') : null
                  })()
                  const status = message.status === 'pending' ? 'Отправляется' : message.status === 'failed' ? 'Ошибка отправки' : delivered ? 'Доставлено' : 'Отправлено'
                  return (
                    <Fragment key={message.envelope.client_id}>
                      {divider && <div className="day-divider">{dayLabel(message.created_at)}</div>}
                      <div
                        className={`message${own ? ' out' : ''}${image ? ' has-image' : ''}${file || pendingFile ? ' has-file' : ''}`}
                        data-message-id={!message.invalid && message.id > 0 ? message.id : undefined}
                        data-image={image ? 'true' : undefined}
                      >
                        <div className={`bubble${message.invalid ? ' is-invalid' : ''}${image ? ' media' : ''}`}>
                          {active.kind === 'group' && !own && message.sender && <span className="message-author">{message.sender.display_name}</span>}
                          {image
                            ? <ChatImage descriptor={image} chat={active.id} client={message.envelope.client_id} />
                            : file
                              ? <ChatFile descriptor={file} chat={active.id} client={message.envelope.client_id} />
                              : pendingFile
                                ? (
                                  <div className="chat-file is-pending">
                                    <span className="chat-file-icon" aria-hidden="true"><Icon name="file" size={17} /></span>
                                    <span className="chat-file-info">
                                      <strong title={pendingFile.name}>{pendingFile.name}</strong>
                                      <small>{formatFileSize(pendingFile.size)}</small>
                                    </span>
                                    {message.status === 'pending' && (
                                      <span className="chat-file-status" role="status">
                                        <Spinner />{message.fileStage === 'uploading' ? 'Отправляю…' : 'Шифрую…'}
                                      </span>
                                    )}
                                  </div>
                                )
                                : <p>{message.text}</p>}
                          {message.translated && !message.invalid && <span className="translation-badge">Перевод</span>}
                          <span className="message-meta">
                            <time dateTime={message.created_at}>{timeLabel(message.created_at)}</time>
                            {own && (
                              <span className="receipt" role="img" title={status} aria-label={status}>
                                <Icon name={message.status === 'pending' ? 'clock' : message.status === 'failed' ? 'alert' : delivered ? 'check-double' : 'check'} size={14} />
                              </span>
                            )}
                          </span>
                          {message.status === 'failed' && (
                            <div className="send-failure">
                              <span role="alert">{message.error}</span>
                              <button type="button" className="text-button" disabled={blocked || archived} onClick={() => retry(message)}>Повторить</button>
                            </div>
                          )}
                        </div>
                      </div>
                    </Fragment>
                  )
                })}
                <div ref={bottom} />
              </div>
            </div>

            <footer className="composer-wrap">
              {archived ? (
                <div className="block-banner" role="status">Вы больше не в группе. Старые сообщения и картинки доступны только для чтения.</div>
              ) : blocked ? (
                <div className="block-banner" role="status">Вы заблокировали этого пользователя. История сохранена. Чтобы писать, разблокируйте его в профиле.</div>
              ) : (
                <>
                  {sendError && <p className="composer-error error-notice" role="alert">{sendError}</p>}
                  {imageError && (
                    <div className="attachment-error">
                      <span role="alert">{imageError}</span>
                      <button type="button" className="icon-button" aria-label="Скрыть сообщение об ошибке" onClick={() => setImageError('')}><Icon name="close" size={14} /></button>
                    </div>
                  )}
                  {fileError && (
                    <div className="attachment-error">
                      <span role="alert">{fileError}</span>
                      <button type="button" className="icon-button" aria-label="Скрыть сообщение об ошибке файла" onClick={() => setFileError('')}><Icon name="close" size={14} /></button>
                    </div>
                  )}
                  {activeFile && (
                    <div className="chat-file chat-file-preview">
                      <span className="chat-file-icon" aria-hidden="true"><Icon name="file" size={17} /></span>
                      <span className="chat-file-info">
                        <strong title={activeFile.file.name}>{activeFile.file.name}</strong>
                        <small>{formatFileSize(activeFile.file.size)}</small>
                      </span>
                      <span className="chat-file-actions">
                        <button type="button" className="text-button chat-file-send" disabled={busy || imageBusy} onClick={sendFile}>Отправить файл</button>
                        <button type="button" className="text-button" onClick={cancelFile}>Отменить</button>
                      </span>
                    </div>
                  )}
                  {imageBusy && <p className="composer-status" role="status"><Spinner /> Сжимаем картинку…</p>}
                  {activeAttachments.map(item => (
                    <div className="attachment-card" key={item.id}>
                      <div className="attachment-thumbnail"><img src={item.url} alt="Предпросмотр картинки" /></div>
                      <div className="attachment-details">
                        <strong title={item.name}>{item.name}</strong>
                        <span>{Math.ceil(item.image.blob.size / 1024)} КиБ · готово к отправке</span>
                        <small><Icon name="lock" size={12} />Будет зашифровано</small>
                      </div>
                      <button type="button" className="icon-button attachment-remove" aria-label="Убрать картинку" onClick={() => removeAttachment(item)}><Icon name="close" size={16} /></button>
                    </div>
                  ))}
                  {imageMenu && (
                    <div className="image-menu">
                      <button type="button" onClick={() => { setImageMenu(false); imageInput.current?.click() }}>Выбрать файл</button>
                      <button type="button" data-paste-image="" onClick={() => void pasteImages()}>Вставить из буфера</button>
                    </div>
                  )}
                  <input
                    ref={fileInput}
                    hidden
                    type="file"
                    data-chat-file=""
                    aria-label="Файл"
                    disabled={busy || imageBusy}
                    onChange={event => {
                      const files = Array.from(event.target.files || [])
                      if (files.length) selectFile(files)
                      event.target.value = ''
                    }}
                  />
                  <input
                    ref={imageInput}
                    hidden
                    aria-label="Файл картинки"
                    type="file"
                    multiple
                    accept="image/png,image/jpeg,image/webp"
                    disabled={busy || imageBusy}
                    onChange={event => {
                      setImageMenu(false)
                      const files = Array.from(event.target.files || [])
                      if (files.length) void selectImages(files)
                      event.target.value = ''
                    }}
                  />
                  <form className="composer" onSubmit={send}>
                    <button
                      type="button"
                      className="icon-button attach-button"
                      aria-label="Прикрепить файл"
                      title="Прикрепить файл"
                      disabled={busy || imageBusy}
                      onClick={() => fileInput.current?.click()}
                    >
                      <Icon name="paperclip" size={19} />
                    </button>
                    <button
                      type="button"
                      className="icon-button attach-button"
                      aria-label="Прикрепить картинку"
                      title="Прикрепить картинку"
                      disabled={busy || imageBusy}
                      onClick={() => setImageMenu(value => !value)}
                    >
                      <Icon name="image" size={19} />
                    </button>
                    <textarea
                      ref={composer}
                      rows={1}
                      value={draft}
                      onChange={event => {
                        const value = event.currentTarget.value
                        setSendError('')
                        setDrafts(old => ({ ...old, [active.id]: value }))
                      }}
                      onPaste={event => {
                        const files = Array.from(event.clipboardData.items)
                          .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
                          .map(item => item.getAsFile())
                          .filter((file): file is File => Boolean(file))
                        if (!files.length) return
                        if (!event.clipboardData.getData('text/plain')) event.preventDefault()
                        if (busy || imageBusy) {
                          setImageError('Дождитесь завершения текущей отправки или сжатия и вставьте картинку снова.')
                          return
                        }
                        void selectImages(files)
                      }}
                      onKeyDown={event => {
                        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                          event.preventDefault()
                          event.currentTarget.form?.requestSubmit()
                        }
                      }}
                      placeholder="Сообщение"
                      title="Enter — отправить, Shift + Enter — новая строка"
                      aria-label="Текст сообщения"
                      maxLength={MAX_TEXT}
                      disabled={busy}
                    />
                    <button
                      type="submit"
                      className="send-button"
                      aria-label="Отправить сообщение"
                      disabled={busy || imageBusy || Boolean(activeFile) || (!activeAttachments.length && (!draft.trim() || tooLong))}
                    >
                      {busy ? <Spinner /> : <Icon name="arrow-up" size={17} />}
                    </button>
                  </form>
                  <div className="composer-hint">
                    <span>Enter — отправить · Shift + Enter — новая строка</span>
                    <span className={tooLong ? 'over-limit' : ''}>{draft.length > 2700 ? `${[...draft].length} / ${MAX_TEXT}` : ''}</span>
                  </div>
                </>
              )}
            </footer>
          </section>
        ) : (
          <section className="chat-pane" aria-label="Переписка">
            <div className="chat-empty">
              {chats.length > 0 && <p>Выберите чат слева</p>}
              <button type="button" className="button button-outline" onClick={() => setNewChatOpen(true)}>
                <Icon name="plus" size={16} />Начать переписку
              </button>
            </div>
          </section>
        )}
      </main>

      {newChatOpen && (
        <NewChat
          onClose={() => setNewChatOpen(false)}
          onExpired={onExpired}
          onChoose={conversation => {
            const row = directRow(conversation)
            setChats(old => old.some(chat => chat.id === row.id) ? old.map(chat => chat.id === row.id ? row : chat) : [row, ...old])
            choose(row.id)
            setNewChatOpen(false)
            setRefresh(value => value + 1)
          }}
        />
      )}
      {newGroupOpen && (
        <NewGroup
          onClose={() => setNewGroupOpen(false)}
          onExpired={onExpired}
          onCreated={group => {
            const row = groupRow(group)
            setChats(old => [row, ...old.filter(chat => chat.id !== row.id)])
            choose(row.id)
            setNewGroupOpen(false)
            setRefresh(value => value + 1)
          }}
        />
      )}
      {peerOpen && active?.peer && (
        <PeerProfile
          peer={active.peer}
          isContact={active.is_contact}
          isBlocked={active.is_blocked}
          onExpired={onExpired}
          onClose={() => setPeerOpen(false)}
          onBlock={setBlocked}
          onContact={value => {
            if (!active) return
            const chat = active
            setChats(old => {
              const next = old.map(row => row.id === chat.id ? { ...row, is_contact: value } : row)
              return !value && !chat.has_messages ? next.filter(row => row.id !== chat.id) : next
            })
            if (!value && !chat.has_messages) choose(null)
            setPeerOpen(false)
            setRefresh(count => count + 1)
          }}
        />
      )}
      {groupOpen && active?.kind === 'group' && (
        <GroupInfo
          chat={active}
          me={profile}
          onClose={() => setGroupOpen(false)}
          onExpired={onExpired}
          onChanged={() => setRefresh(value => value + 1)}
          onLeft={() => {
            setGroupOpen(false)
            choose(null)
            setRefresh(value => value + 1)
          }}
        />
      )}
      <CallPanel calls={voice} />
    </div>
  )
}
