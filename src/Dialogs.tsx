import { useEffect, useRef, useState } from 'react'
import { api, ApiError, errorText } from './lib/api'
import type { Conversation, PublicUser } from './lib/api'
import { fingerprint } from './lib/crypto'
import { Avatar, Icon, Modal, Notice, Spinner } from './components'

export function NewChat({ onClose, onChoose, onExpired }: { onClose: () => void; onChoose: (chat: Conversation) => void; onExpired: () => void }) {
  const [query, setQuery] = useState('')
  const [users, setUsers] = useState<PublicUser[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    setUsers([])
    setError('')
    if (query.trim().replace(/^@/, '').length < 2) {
      setLoading(false)
      return () => controller.abort()
    }
    setLoading(true)
    const timer = setTimeout(() => {
      api<{ users: PublicUser[] }>(`/users?q=${encodeURIComponent(query)}`, { signal: controller.signal })
        .then(result => { if (!controller.signal.aborted) setUsers(result.users) })
        .catch(incoming => {
          if (controller.signal.aborted) return
          if (incoming instanceof ApiError && incoming.status === 401) onExpired()
          else setError(errorText(incoming))
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    }, 250)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [query, attempt, onExpired])

  async function choose(peer: PublicUser) {
    if (busy) return
    setBusy(peer.id)
    setError('')
    try {
      const { conversation } = await api<{ conversation: Conversation }>('/conversations', {
        method: 'POST',
        body: JSON.stringify({ recipient_id: peer.id }),
      })
      if (alive.current) onChoose(conversation)
    } catch (incoming) {
      if (!alive.current) return
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      else setError(errorText(incoming))
    } finally {
      if (alive.current) setBusy('')
    }
  }

  return (
    <Modal title="Новый чат" onClose={onClose}>
      <p className="modal-description">Найдите пользователя по отображаемому имени или имени пользователя. Переписка создаётся сразу.</p>
      <div className="search-field">
        <Icon name="search" size={15} />
        <input
          autoFocus
          type="search"
          aria-label="Найти пользователя"
          placeholder="@имя"
          value={query}
          maxLength={33}
          onChange={event => setQuery(event.currentTarget.value)}
          disabled={Boolean(busy)}
        />
      </div>
      {error && (
        <>
          <Notice>{error}</Notice>
          <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>Повторить поиск</button>
        </>
      )}
      <div className="search-results" aria-live="polite">
        {loading && <p className="search-state"><Spinner /> Ищем…</p>}
        {!loading && users.map(peer => (
          <button key={peer.id} type="button" className="search-result" disabled={Boolean(busy)} onClick={() => void choose(peer)}>
            <Avatar name={peer.display_name} id={peer.id} src={peer.avatar_url} />
            <span><strong>{peer.display_name}</strong><small>@{peer.username}</small></span>
            {busy === peer.id ? <Spinner /> : <Icon name="arrow-right" size={17} />}
          </button>
        ))}
        {!loading && !users.length && (
          <p className="search-state">
            {query.trim().replace(/^@/, '').length < 2 ? 'Введите хотя бы два символа имени пользователя.' : 'Никого не нашли.'}
          </p>
        )}
      </div>
    </Modal>
  )
}

export function PeerProfile({
  peer,
  isContact,
  isBlocked,
  onBlock,
  onContact,
  onExpired,
  onClose,
}: {
  peer: PublicUser
  isContact: boolean
  isBlocked: boolean
  onBlock: (peer: string, value: boolean) => void
  onContact: (value: boolean) => void
  onExpired: () => void
  onClose: () => void
}) {
  const [print, setPrint] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    let cancelled = false
    setPrint('')
    fingerprint(peer.encryption_key, peer.signing_key)
      .then(value => { if (!cancelled) setPrint(value) })
      .catch(incoming => { if (!cancelled) setError(errorText(incoming)) })
    return () => { cancelled = true }
  }, [peer])

  async function run(action: string, request: () => Promise<unknown>, done: () => void) {
    if (busy) return
    setBusy(action)
    setError('')
    try {
      await request()
      if (alive.current) done()
    } catch (incoming) {
      if (!alive.current) return
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      else setError(errorText(incoming))
    } finally {
      if (alive.current) setBusy('')
    }
  }

  function toggleContact() {
    void run('contact', () => api(`/contacts/${peer.id}`, { method: isContact ? 'DELETE' : 'PUT' }), () => onContact(!isContact))
  }

  function toggleBlock() {
    void run('block', () => api(`/blocks/${peer.id}`, { method: isBlocked ? 'DELETE' : 'PUT' }), () => onBlock(peer.id, !isBlocked))
  }

  return (
    <Modal title="Профиль" onClose={onClose}>
      <div className="profile-card">
        <Avatar name={peer.display_name} id={peer.id} src={peer.avatar_url} />
        <div>
          <strong>{peer.display_name}</strong>
          <span>@{peer.username}</span>
          <small>{isContact ? 'В контактах' : 'Не в контактах'}{isBlocked ? ' · Заблокирован' : ''}</small>
        </div>
      </div>
      <div className="profile-actions">
        <button type="button" className="button button-outline" disabled={Boolean(busy) || (isBlocked && !isContact)} onClick={toggleContact}>
          <Icon name="star" size={16} />{isContact ? 'Убрать из контактов' : 'Добавить в контакты'}
        </button>
        <button type="button" className={`button button-outline${isBlocked ? '' : ' is-danger'}`} disabled={Boolean(busy)} onClick={toggleBlock}>
          <Icon name="lock" size={16} />{isBlocked ? 'Разблокировать' : 'Заблокировать'}
        </button>
      </div>
      <p className="dialog-note">Блокировка останавливает новые сообщения и картинки в обе стороны. История и ключи сохраняются. Список блокировок виден только вам.</p>
      {error && <Notice>{error}</Notice>}
      <details className="security-details" open>
        <summary>Отпечаток ключей</summary>
        <p className="dialog-note">Сверьте отпечаток с собеседником по другому каналу. Совпадение помогает заметить подмену публичных ключей.</p>
        <code className="fingerprint">{print || 'Вычисляем отпечаток…'}</code>
      </details>
    </Modal>
  )
}
