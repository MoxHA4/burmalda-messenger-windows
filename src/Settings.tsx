import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, ApiError, errorText } from './lib/api'
import type { PublicUser, User } from './lib/api'
import { fingerprint } from './lib/crypto'
import type { DesktopInfo } from './vite-env'
import { Avatar, Icon, Notice, Spinner } from './components'
import { clipboardImages } from './lib/clipboard'
import { BurmaldaError } from './lib/language'

function platformName(platform?: string) {
  if (!platform) return 'неизвестно'
  if (platform === 'linux') return 'Linux'
  if (platform === 'win32') return 'Windows'
  if (platform === 'darwin') return 'macOS'
  return platform
}

export default function Settings({ user, onLogout, onBack, onUser, onBlockChanged, onExpired }: {
  user: User
  onLogout: () => void
  onBack: () => void
  onUser?: (user: User) => void
  onBlockChanged?: (peerId: string, blocked: boolean) => void
  onExpired?: () => void
}) {
  const [name, setName] = useState(user.display_name)
  const [username, setUsername] = useState(user.username)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [print, setPrint] = useState('')
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarStatus, setAvatarStatus] = useState('')
  const [avatarError, setAvatarError] = useState('')
  const [avatarMenu, setAvatarMenu] = useState(false)
  const [blocks, setBlocks] = useState<PublicUser[]>([])
  const [blocksLoading, setBlocksLoading] = useState(true)
  const [blocksError, setBlocksError] = useState('')
  const [blockBusy, setBlockBusy] = useState('')
  const [blocksAttempt, setBlocksAttempt] = useState(0)
  const [info, setInfo] = useState<DesktopInfo | null>(null)
  const [infoError, setInfoError] = useState('')
  const avatarInput = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  const expire = () => onExpired ? onExpired() : onLogout()

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    fingerprint(user.encryption_key, user.signing_key)
      .then(value => { if (alive.current) setPrint(value) })
      .catch(incoming => { if (alive.current) setError(errorText(incoming)) })
  }, [user.encryption_key, user.signing_key])

  useEffect(() => {
    const controller = new AbortController()
    setBlocksLoading(true)
    api<{ blocks: PublicUser[] }>('/blocks', { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return
        setBlocks(result.blocks)
        setBlocksError('')
      })
      .catch(incoming => {
        if (controller.signal.aborted) return
        if (incoming instanceof ApiError && incoming.status === 401) expire()
        else setBlocksError(errorText(incoming))
      })
      .finally(() => { if (!controller.signal.aborted) setBlocksLoading(false) })
    return () => controller.abort()
  }, [blocksAttempt, onLogout])

  useEffect(() => {
    let current = true
    if (!window.burmaldaDesktop) {
      setInfoError('Сведения о приложении доступны только в настольной версии Бурмалды.')
      return
    }
    window.burmaldaDesktop.info()
      .then(value => { if (current) setInfo(value) })
      .catch(() => { if (current) setInfoError('Не удалось получить сведения о приложении.') })
    return () => { current = false }
  }, [])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (saving || avatarBusy) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const result = await api<{ user: User }>('/profile', {
        method: 'PATCH',
        body: JSON.stringify({ display_name: name.trim(), username: username.trim() }),
      })
      if (!alive.current) return
      setNotice('Профиль сохранён')
      onUser?.(result.user)
    } catch (incoming) {
      if (!alive.current) return
      if (incoming instanceof ApiError && incoming.status === 401) expire()
      else setError(errorText(incoming))
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  async function changeAvatar(file?: File) {
    if (saving || avatarBusy) return
    setAvatarBusy(true)
    setAvatarError('')
    setAvatarStatus(file ? 'Загружаем аватар…' : 'Удаляем аватар…')
    try {
      if (file && (file.size > 5 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))) {
        throw new BurmaldaError('Аватар: PNG, JPEG или WebP до 5 МиБ.')
      }
      const result = await api<{ avatar_url: string } | undefined>('/profile/avatar', file
        ? { method: 'PUT', body: file, headers: { 'Content-Type': file.type } }
        : { method: 'DELETE' })
      if (!alive.current) return
      onUser?.({ ...user, avatar_url: result?.avatar_url || null })
      setAvatarStatus(file ? 'Аватар обновлён' : 'Аватар удалён')
    } catch (incoming) {
      if (!alive.current) return
      if (incoming instanceof ApiError && incoming.status === 401) expire()
      else {
        setAvatarError(errorText(incoming))
        setAvatarStatus('')
      }
    } finally {
      if (alive.current) setAvatarBusy(false)
    }
  }

  async function pasteAvatar() {
    setAvatarMenu(false)
    try {
      const files = await clipboardImages()
      await changeAvatar(files[0])
    } catch (incoming) {
      if (alive.current) setAvatarError(errorText(incoming))
    }
  }

  async function unblock(peer: PublicUser) {
    if (blockBusy) return
    setBlockBusy(peer.id)
    setBlocksError('')
    try {
      await api(`/blocks/${peer.id}`, { method: 'DELETE' })
      if (!alive.current) return
      setBlocks(old => old.filter(item => item.id !== peer.id))
      onBlockChanged?.(peer.id, false)
    } catch (incoming) {
      if (!alive.current) return
      if (incoming instanceof ApiError && incoming.status === 401) expire()
      else setBlocksError(errorText(incoming))
    } finally {
      if (alive.current) setBlockBusy('')
    }
  }

  return (
    <section className="settings-pane" aria-label="Настройки">
      <header className="settings-head">
        <button type="button" className="icon-button" aria-label="Назад к чатам" onClick={onBack}><Icon name="arrow-left" /></button>
        <h1>Настройки</h1>
      </header>
      <div className="settings-scroll">
        <section className="settings-profile" aria-label="Профиль">
          <div className="profile-row">
            <Avatar name={user.display_name} id={user.id} src={user.avatar_url} />
            <div className="profile-copy">
              <strong>{user.display_name}</strong>
              <span>@{user.username}</span>
              <small>{user.email}</small>
            </div>
          </div>
          <div className="avatar-actions">
            <button type="button" className="text-button" aria-label="Изменить аватар" disabled={saving || avatarBusy} onClick={() => setAvatarMenu(value => !value)}>
              <Icon name="camera" size={16} />Изменить аватар
            </button>
            <button type="button" className="text-button muted" aria-label="Удалить аватар" disabled={saving || avatarBusy || !user.avatar_url} onClick={() => void changeAvatar()}>
              Удалить
            </button>
          </div>
          {avatarMenu && (
            <div className="avatar-menu">
              <button type="button" onClick={() => { setAvatarMenu(false); avatarInput.current?.click() }}>Выбрать файл</button>
              <button type="button" data-paste-image="" onClick={() => void pasteAvatar()}>Вставить из буфера</button>
            </div>
          )}
          <input ref={avatarInput} hidden aria-label="Загрузить аватар" type="file" accept="image/png,image/jpeg,image/webp" disabled={saving || avatarBusy}
            onChange={event => {
              const file = event.target.files?.[0]
              if (file) void changeAvatar(file)
              event.target.value = ''
            }} />
          <p className="settings-hint">PNG, JPEG или WebP до 5 МиБ. Аватар видят собеседники и участники групп.</p>
          {avatarStatus && <p className="avatar-status" role="status">{avatarBusy && <Spinner />}{avatarStatus}</p>}
          {avatarError && <Notice>{avatarError}</Notice>}
          <form className="form-stack profile-form" onSubmit={save}>
            <label>Отображаемое имя<input value={name} onChange={event => setName(event.currentTarget.value)} required maxLength={64} disabled={saving} /></label>
            <label>Имя пользователя
              <div className="input-prefix">
                <span>@</span>
                <input value={username} onChange={event => setUsername(event.currentTarget.value)} required pattern="[a-zA-Z][a-zA-Z0-9_]{2,31}" maxLength={32} disabled={saving} />
              </div>
              <small>3–32 латинские буквы, цифры или _. Смена имени не затрагивает переписку.</small>
            </label>
            {error && <Notice>{error}</Notice>}
            {notice && <p className="success-notice" role="status">{notice}</p>}
            <button className="button button-outline" disabled={saving || avatarBusy || !name.trim() || !username.trim()}>
              {saving ? 'Сохраняем…' : 'Сохранить профиль'}
            </button>
          </form>
        </section>

        <section className="settings-blocks" aria-label="Заблокированные пользователи">
          <h2>Заблокированные</h2>
          <p className="dialog-note">Список виден только вам. Разблокировка не отправляет пропущенные сообщения.</p>
          {blocksLoading && <p className="settings-hint"><Spinner /> Загружаем список…</p>}
          {!blocksLoading && !blocks.length && !blocksError && <p className="settings-hint">Заблокированных пользователей нет.</p>}
          {blocks.map(peer => (
            <div className="blocked-peer" key={peer.id}>
              <Avatar name={peer.display_name} id={peer.id} src={peer.avatar_url} small />
              <div><strong>{peer.display_name}</strong><small>@{peer.username}</small></div>
              <button type="button" className="text-button" disabled={Boolean(blockBusy)} onClick={() => void unblock(peer)}>Разблокировать</button>
            </div>
          ))}
          {blocksError && (
            <>
              <Notice>{blocksError}</Notice>
              <button type="button" className="text-button" onClick={() => setBlocksAttempt(value => value + 1)}>Повторить загрузку</button>
            </>
          )}
        </section>

        <details className="account-details">
          <summary>Безопасность</summary>
          <p>Личные сообщения и звонки защищены сквозным шифрованием. Сервер видит участников, время и размер сообщений.</p>
          <p>Устройство хранит закрытые ключи без возможности экспорта. Пароль защищает ключи.</p>
          <p>Шифрование не защищает от подмены клиента или вредоносного сервера. Независимого аудита не было. Утечка ключа может раскрыть прошлые сообщения.</p>
          <p>Отпечаток ваших ключей — передайте его собеседнику по другому каналу.</p>
          <code className="fingerprint">{print || 'Вычисляем отпечаток…'}</code>
          <p>Обновления приходят опросом. Сброса пароля и смены ключей пока нет.</p>
        </details>

        <details className="account-details">
          <summary>О приложении{info && <span>Burmalda {info.appVersion}</span>}</summary>
          {info ? (
            <div className="about-grid">
              <span>Платформа</span><strong>{platformName(info.platform)}</strong>
              <span>Electron</span><strong>{info.electron} · Chromium {info.chrome}</strong>
              <span>Интерфейс</span><strong>{info.rendererOrigin}</strong>
              <span>Сервер</span><strong>{info.backendOrigin}</strong>
              <span>Медиасервер</span><strong>{info.voice?.available ? info.voice.sfuUrl : 'не настроен'}</strong>
              <span>Сборка</span><strong>{info.packaged ? 'установленная' : 'локальная'}</strong>
            </div>
          ) : (
            <p className="settings-hint">{infoError || 'Загружаем данные приложения…'}</p>
          )}
        </details>

        <section className="account-logout">
          <button type="button" className="text-button logout-button" onClick={onLogout} disabled={saving || avatarBusy}>
            <Icon name="logout" size={16} />Выйти из аккаунта
          </button>
          <p>При выходе удалятся ключи на этом устройстве. Для нового входа понадобится пароль.</p>
        </section>
      </div>
    </section>
  )
}
