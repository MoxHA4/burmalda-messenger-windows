import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError, errorText } from './lib/api'
import type { ChatRow, Group, GroupInvitation, GroupMember, PublicUser, User } from './lib/api'
import { Avatar, Icon, Modal, Notice, Spinner } from './components'
import { clipboardImages } from './lib/clipboard'
import { prepareGroupAvatar } from './lib/images'
import { memberCount } from './lib/text'
import { BurmaldaError } from './lib/language'

async function searchUsers(query: string, signal: AbortSignal) {
  return api<{ users: PublicUser[] }>(`/users?q=${encodeURIComponent(query)}`, { signal })
}

function memberName(member?: GroupMember) {
  return member ? `@${member.username}` : '—'
}

export function NewGroup({ onClose, onCreated, onExpired }: { onClose: () => void; onCreated: (group: Group) => void; onExpired: () => void }) {
  const [title, setTitle] = useState('')
  const [query, setQuery] = useState('')
  const [users, setUsers] = useState<PublicUser[]>([])
  const [selected, setSelected] = useState<PublicUser[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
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
      searchUsers(query, controller.signal)
        .then(result => {
          if (!controller.signal.aborted) setUsers(result.users.filter(candidate => !selected.some(item => item.id === candidate.id)))
        })
        .catch(incoming => {
          if (controller.signal.aborted) return
          if (incoming instanceof ApiError && incoming.status === 401) onExpired()
          else setError(errorText(incoming))
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    }, 250)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [query, selected.length, onExpired])

  function add(user: PublicUser) {
    setSelected(old => old.some(item => item.id === user.id) ? old : [...old, user])
    setQuery('')
    setUsers([])
  }

  async function create(event: FormEvent) {
    event.preventDefault()
    if (busy || !title.trim()) return
    setBusy(true)
    setError('')
    try {
      const { group } = await api<{ group: Group }>('/groups', {
        method: 'POST',
        body: JSON.stringify({ title: title.trim(), member_ids: selected.map(user => user.id) }),
      })
      if (alive.current) onCreated(group)
    } catch (incoming) {
      if (!alive.current) return
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      else setError(errorText(incoming))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  return (
    <Modal title="Новая группа" onClose={onClose}>
      <p className="modal-description">Назовите группу и пригласите участников. Каждый подтверждает вступление сам.</p>
      <form className="form-stack" onSubmit={create}>
        <label>Название группы<input value={title} onChange={event => setTitle(event.currentTarget.value)} required maxLength={64} disabled={busy} placeholder="Например, «Проект»" /></label>
        <label>Пригласить по имени пользователя
          <div className="input-prefix">
            <span>@</span>
            <input value={query} onChange={event => setQuery(event.currentTarget.value)} maxLength={33} disabled={busy} placeholder="имя" aria-label="Найти участника" />
          </div>
        </label>
        {selected.length > 0 && (
          <div className="member-chips" aria-label="Приглашаемые участники">
            {selected.map(user => (
              <span className="member-chip" key={user.id}>@{user.username}
                <button type="button" aria-label={`Убрать @${user.username}`} onClick={() => setSelected(old => old.filter(item => item.id !== user.id))}>
                  <Icon name="close" size={13} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="search-results" aria-live="polite">
          {loading && <p className="search-state"><Spinner /> Ищем…</p>}
          {!loading && users.map(user => (
            <button type="button" key={user.id} className="search-result" onClick={() => add(user)}>
              <Avatar name={user.display_name} id={user.id} src={user.avatar_url} />
              <span><strong>{user.display_name}</strong><small>@{user.username}</small></span>
              <Icon name="plus" size={16} />
            </button>
          ))}
        </div>
        {error && <Notice>{error}</Notice>}
        <button className="primary-button" disabled={busy || !title.trim()}>
          {busy ? 'Создаём группу…' : `Создать группу${selected.length ? ` · приглашений: ${selected.length}` : ''}`}
        </button>
      </form>
      <p className="dialog-note">Приглашённый увидит группу только после принятия. Личные блокировки останавливают приглашение.</p>
    </Modal>
  )
}

export function Invitations({ items, onAccepted, onChanged, onExpired }: {
  items: GroupInvitation[]
  onAccepted: (group: Group) => void
  onChanged: () => void
  onExpired: () => void
}) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  async function respond(id: string, accept: boolean) {
    if (busy) return
    setBusy(id)
    setError('')
    try {
      if (accept) {
        const { group } = await api<{ group: Group }>(`/groups/invitations/${id}/accept`, { method: 'POST' })
        if (alive.current) {
          onAccepted(group)
          onChanged()
        }
      } else {
        await api(`/groups/invitations/${id}/decline`, { method: 'POST' })
        if (alive.current) onChanged()
      }
    } catch (incoming) {
      if (!alive.current) return
      if (incoming instanceof ApiError && incoming.status === 401) onExpired()
      else setError(errorText(incoming))
    } finally {
      if (alive.current) setBusy('')
    }
  }
  if (!items.length) return null
  return (
    <section className="invitations" aria-label="Приглашения в группы">
      {items.map(item => (
        <div className="invitation" key={item.id}>
          <div>
            <strong>{item.group.title}</strong>
            <small>@{item.inviter.username} приглашает в группу</small>
          </div>
          <div className="invitation-actions">
            <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => void respond(item.id, true)}>
              {busy === item.id ? <Spinner /> : 'Принять'}
            </button>
            <button type="button" className="text-button muted" disabled={Boolean(busy)} onClick={() => void respond(item.id, false)}>Отклонить</button>
          </div>
        </div>
      ))}
      {error && <Notice>{error}</Notice>}
    </section>
  )
}

export function GroupInfo({ chat, me, onClose, onChanged, onLeft, onExpired }: {
  chat: ChatRow
  me: User
  onClose: () => void
  onChanged: () => void
  onLeft: () => void
  onExpired: () => void
}) {
  const [current, setCurrent] = useState(chat)
  const [title, setTitle] = useState(chat.title)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [query, setQuery] = useState('')
  const [users, setUsers] = useState<PublicUser[]>([])
  const [avatarUrl, setAvatarUrl] = useState<string | null>(chat.avatar_url)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarStatus, setAvatarStatus] = useState('')
  const [avatarError, setAvatarError] = useState('')
  const avatarInput = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const owner = current.owner_id === me.id
  const archive = current.state === 'archive'
  const ownerMember = current.members.find(member => member.id === current.owner_id)

  async function refresh() {
    const { groups } = await api<{ groups: Group[] }>('/groups')
    const fresh = groups.find(item => item.id === chat.id)
    if (!fresh) {
      if (alive.current) onLeft()
      return
    }
    if (!alive.current) return
    setCurrent({
      ...fresh,
      title: fresh.title,
      kind: 'group',
      peer: null,
      epoch: fresh.epoch,
      owner_id: fresh.owner_id,
      members: fresh.members,
    })
    setTitle(fresh.title)
    setAvatarUrl(fresh.avatar_url)
  }

  useEffect(() => {
    if (archive || !owner) return
    const controller = new AbortController()
    if (query.trim().replace(/^@/, '').length < 2) {
      setUsers([])
      return () => controller.abort()
    }
    const timer = setTimeout(() => {
      searchUsers(query, controller.signal)
        .then(result => {
          if (!controller.signal.aborted) setUsers(result.users.filter(candidate => !current.members.some(member => member.id === candidate.id)))
        })
        .catch(() => { /* search errors are shown on submit */ })
    }, 250)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [query, current.members, archive, owner])

  function fail(incoming: unknown) {
    if (incoming instanceof ApiError && incoming.status === 401) onExpired()
    else setError(errorText(incoming))
  }

  async function run(action: string, request: () => Promise<unknown>, after?: () => void) {
    if (busy) return
    setBusy(action)
    setError('')
    setNotice('')
    try {
      await request()
      if (!alive.current) return
      if (after) after()
      else await refresh()
      onChanged()
    } catch (incoming) {
      if (alive.current) fail(incoming)
    } finally {
      if (alive.current) setBusy('')
    }
  }

  async function saveTitle(event: FormEvent) {
    event.preventDefault()
    if (!title.trim() || title.trim() === current.title) return
    await run('title', () => api(`/groups/${chat.id}`, { method: 'PATCH', body: JSON.stringify({ title: title.trim() }) }), () => setNotice('Название обновлено'))
  }

  async function invite(user: PublicUser) {
    await run('invite', () => api(`/groups/${chat.id}/invitations`, { method: 'POST', body: JSON.stringify({ user_id: user.id }) }), () => {
      setQuery('')
      setUsers([])
      setNotice(`Приглашение для @${user.username} отправлено`)
    })
  }

  async function changeAvatar(file?: File) {
    if (busy || avatarBusy) return
    setAvatarBusy(true)
    setAvatarError('')
    setAvatarStatus(file ? 'Готовим аватар…' : 'Удаляем аватар…')
    try {
      let body: Blob | undefined
      if (file) {
        if (file.size > 5 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
          throw new BurmaldaError('Аватар: PNG, JPEG или WebP до 5 МиБ.')
        }
        body = await prepareGroupAvatar(file)
        setAvatarStatus('Загружаем аватар…')
      }
      const result = await api<{ avatar_url: string } | undefined>(`/groups/${chat.id}/avatar`, body
        ? { method: 'PUT', body, headers: { 'Content-Type': 'image/webp' } }
        : { method: 'DELETE' })
      if (!alive.current) return
      setAvatarUrl(result?.avatar_url || null)
      setAvatarStatus(file ? 'Аватар обновлён' : 'Аватар удалён')
      onChanged()
    } catch (incoming) {
      if (alive.current) {
        setAvatarError(errorText(incoming))
        setAvatarStatus('')
      }
    } finally {
      if (alive.current) setAvatarBusy(false)
    }
  }

  async function pasteAvatar() {
    try {
      const files = await clipboardImages()
      await changeAvatar(files[0])
    } catch (incoming) {
      if (alive.current) setAvatarError(errorText(incoming))
    }
  }

  return (
    <Modal title="О группе" onClose={onClose} className="modal-wide">
      <section className="group-identity" aria-label="Аватар группы" aria-busy={avatarBusy}>
        <Avatar name={current.title} id={current.id} src={avatarUrl} />
        <div>
          <strong>{current.title}</strong>
          <small>{archive ? 'Архив · только чтение' : `${memberCount(current.members.length)} · владелец ${memberName(ownerMember)}`}</small>
        </div>
        {!archive && (
          <div className="avatar-actions">
            <button type="button" className="text-button" disabled={Boolean(busy) || avatarBusy} onClick={() => avatarInput.current?.click()}>
              <Icon name="camera" size={15} />Изменить
            </button>
            <button type="button" className="text-button" disabled={Boolean(busy) || avatarBusy} data-paste-image="" onClick={() => void pasteAvatar()}>Из буфера</button>
            <button type="button" className="text-button muted" disabled={Boolean(busy) || avatarBusy || !avatarUrl} onClick={() => void changeAvatar()}>Удалить</button>
          </div>
        )}
        {!archive && (
          <input ref={avatarInput} hidden aria-label="Загрузить аватар группы" type="file" accept="image/png,image/jpeg,image/webp" disabled={Boolean(busy) || avatarBusy}
            onChange={event => {
              const file = event.target.files?.[0]
              if (file) void changeAvatar(file)
              event.target.value = ''
            }} />
        )}
        {avatarStatus && <p className="avatar-status" role="status">{avatarBusy && <Spinner />}{avatarStatus}</p>}
        {avatarError && <Notice>{avatarError}</Notice>}
        {!archive && <p className="dialog-note">PNG, JPEG или WebP до 5 МиБ. Аватар может менять любой участник.</p>}
      </section>

      {owner && !archive && (
        <form className="form-stack" onSubmit={saveTitle}>
          <label>Название группы<input value={title} onChange={event => setTitle(event.currentTarget.value)} required maxLength={64} disabled={Boolean(busy)} /></label>
          <button className="button button-outline" disabled={Boolean(busy) || !title.trim() || title.trim() === current.title}>
            {busy === 'title' ? 'Сохраняем…' : 'Переименовать'}
          </button>
        </form>
      )}

      <section className="group-members" aria-label="Участники группы">
        <h3>Участники</h3>
        {archive
          ? <p className="dialog-note">Вы больше не участник. Состав и новые сообщения недоступны; история открыта только за периоды участия.</p>
          : current.members.map(member => (
            <div className="group-member" key={member.id}>
              <Avatar name={member.display_name} id={member.id} src={member.avatar_url} small />
              <div>
                <strong>{member.display_name}{member.id === me.id ? ' (вы)' : ''}</strong>
                <small>@{member.username} · {member.role === 'owner' ? 'владелец' : 'участник'}</small>
              </div>
              {owner && member.id !== me.id && (
                <div className="group-member-actions">
                  <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => void run('remove', () => api(`/groups/${chat.id}/members/${member.id}`, { method: 'DELETE' }))}>Исключить</button>
                  <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => void run('transfer', () => api(`/groups/${chat.id}/transfer`, { method: 'POST', body: JSON.stringify({ user_id: member.id }) }))}>Передать владение</button>
                </div>
              )}
            </div>
          ))}
      </section>

      {owner && !archive && (
        <section className="group-invite" aria-label="Пригласить в группу">
          <h3>Пригласить</h3>
          <div className="search-field">
            <Icon name="search" size={15} />
            <input aria-label="Найти участника для приглашения" placeholder="@имя" value={query} maxLength={33} disabled={Boolean(busy)} onChange={event => setQuery(event.currentTarget.value)} />
          </div>
          <div className="search-results" aria-live="polite">
            {users.map(user => (
              <button type="button" key={user.id} className="search-result" disabled={Boolean(busy)} onClick={() => void invite(user)}>
                <Avatar name={user.display_name} id={user.id} src={user.avatar_url} />
                <span><strong>{user.display_name}</strong><small>@{user.username}</small></span>
                <Icon name="plus" size={16} />
              </button>
            ))}
          </div>
        </section>
      )}

      {notice && <p className="success-notice" role="status">{notice}</p>}
      {error && <Notice>{error}</Notice>}
      <p className="dialog-note">Исключённый или вышедший участник сохраняет доступную историю как архив только для чтения. Новые сообщения и управление недоступны. Новый участник не читает сообщения до вступления.</p>
      {!archive && (
        <button type="button" className="text-button logout-button" disabled={Boolean(busy) || owner} onClick={() => void run('leave', () => api(`/groups/${chat.id}/leave`, { method: 'POST' }), onLeft)}>
          <Icon name="logout" size={16} />{owner ? 'Сначала передайте владение' : 'Выйти из группы'}
        </button>
      )}
    </Modal>
  )
}
