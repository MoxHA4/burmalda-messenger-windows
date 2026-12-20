import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, errorText } from './lib/api'
import type { User } from './lib/api'
import type { PrivateKeys } from './lib/crypto'
import { cacheEpoch, clearKeys, loadKeys, saveKeys } from './lib/keyCache'
import { sessionBind, sessionClear, sessionForget, sessionStatus, sessionWarning } from './lib/session'
import type { SessionState } from './vite-env'
import Auth from './Auth'
import Messenger from './Messenger'
import { Mark, Spinner } from './components'

export default function App() {
  const [user, setUser] = useState<User | null>(null)
  const [keys, setKeys] = useState<PrivateKeys | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [restoreAttempt, setRestoreAttempt] = useState(0)
  const [restoreFailed, setRestoreFailed] = useState(false)
  const [logoutFailed, setLogoutFailed] = useState(false)
  const [cacheNotice, setCacheNotice] = useState('')
  const [session, setSession] = useState<SessionState | null>(null)
  const generation = useRef(0)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const clearUI = useCallback(() => {
    generation.current++
    setKeys(null)
    setUser(null)
    setCacheNotice('')
    setLogoutFailed(false)
    setLoading(false)
    setRestoreFailed(false)
  }, [])

  // Report the storage capability before any login: a user must learn up front that a
  // session will not survive a restart, not after typing the password.
  useEffect(() => {
    let active = true
    sessionStatus().then(state => {
      if (active && state) setSession(previous => previous ?? state)
    })
    return () => { active = false }
  }, [restoreAttempt])

  useEffect(() => {
    const controller = new AbortController()
    const version = ++generation.current
    setLoading(true)
    api<{ user: User }>('/auth/me', { signal: controller.signal })
      .then(async ({ user: restoredUser }) => {
        // A stored secret belongs to exactly one account. If the backend now answers
        // with a different identity, the record is stale: drop both copies before any
        // key material is loaded for the wrong person.
        const state = await sessionStatus()
        if (state?.restoredAtStart && state.accountId && state.accountId !== restoredUser.id) {
          await sessionClear()
          await clearKeys().catch(() => {})
          if (!controller.signal.aborted && version === generation.current) {
            setSession(await sessionStatus())
            setUser(null)
            setKeys(null)
            setError('Аккаунт на этом устройстве сменился. Войдите снова — переписка на сервере сохранена.')
          }
          return
        }
        let restored: PrivateKeys | null = null
        try {
          restored = await loadKeys(restoredUser, await cacheEpoch())
        } catch {
          if (version === generation.current) {
            setError('Не удалось открыть локальное хранилище ключей. Введите пароль; история сохранена.')
          }
        }
        if (!controller.signal.aborted && version === generation.current) {
          setUser(restoredUser)
          setKeys(restored)
          setRestoreFailed(false)
          if (state) setSession(state)
        }
      })
      .catch(async incoming => {
        if (controller.signal.aborted || version !== generation.current) return
        if (incoming instanceof ApiError && incoming.status === 401) {
          // The backend refused the stored session: it is dead, so the encrypted copy
          // and the non-extractable keys must not survive it.
          await sessionClear()
          await clearKeys().catch(() => {})
          if (!controller.signal.aborted && version === generation.current) {
            setSession(await sessionStatus())
            setUser(null)
            setKeys(null)
            setError('')
            setRestoreFailed(false)
          }
        } else {
          // Network/5xx must not be treated as a logout: the stored session and the
          // local keys stay untouched and the user can retry.
          setError(errorText(incoming))
          setRestoreFailed(true)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && version === generation.current) setLoading(false)
      })
    return () => controller.abort()
  }, [restoreAttempt])

  const ready = useCallback(async (next: User, privateKeys: PrivateKeys, epoch: number | null) => {
    const version = generation.current
    const { user: current } = await api<{ user: User }>('/auth/me')
    if (version !== generation.current || current.id !== next.id) return
    // Bind the freshly issued cookie to this account before any key work, so a later
    // full close can restore it only for the same identity.
    const state = await sessionBind(current.id)
    if (state && version === generation.current) setSession(state)
    let remembered = false
    if (epoch !== null) {
      try {
        remembered = await saveKeys(next, privateKeys, epoch)
        if (!remembered) return
      } catch {
        // Memory-only fallback; the notice below is explicit, not fake persistence.
      }
    }
    if (version !== generation.current) return
    setCacheNotice(
      remembered
        ? ''
        : 'Ключи не сохранены в локальном хранилище. После перезапуска снова понадобится пароль; переписка не потеряется.',
    )
    setError('')
    setRestoreFailed(false)
    setLogoutFailed(false)
    setUser(current)
    setKeys(privateKeys)
  }, [])

  const expired = useCallback(() => {
    clearUI()
    void clearKeys().catch(() => {})
    void sessionClear()
      .then(() => sessionStatus())
      .then(state => { if (alive.current && state) setSession(state) })
    setError('Сессия завершена. Войдите снова — переписка и ключи на сервере сохранены.')
  }, [clearUI])

  async function logout() {
    clearUI()
    setError('')
    void clearKeys().catch(() => {})
    // Remove the encrypted at-rest copy first: an explicit logout must not come back
    // on the next start even if the request below fails and the app is closed.
    await sessionForget()
    setSession(await sessionStatus())
    try {
      await api('/auth/logout', { method: 'POST' })
    } catch (incoming) {
      if (!alive.current) return
      setError(`${errorText(incoming)} Ключи на этом устройстве очищены, но серверную сессию закрыть не удалось.`)
      setLogoutFailed(true)
    }
  }

  const storedWarning = sessionWarning(session)

  if (loading || restoreFailed) {
    return (
      <main className="startup">
        <Mark />
        <h1>Бурмалда</h1>
        {loading ? (
          <p role="status"><Spinner /> Подключаемся…</p>
        ) : (
          <>
            <p className="error-notice" role="alert">{error}</p>
            <button
              className="button button-outline"
              onClick={() => {
                setLoading(true)
                setRestoreFailed(false)
                setError('')
                setRestoreAttempt(value => value + 1)
              }}
            >
              Повторить подключение
            </button>
          </>
        )}
      </main>
    )
  }

  if (user && keys) {
    return (
      <>
        {cacheNotice && <div className="cache-notice" role="status">{cacheNotice}</div>}
        {storedWarning && <div className="cache-notice session-warning" role="status">{storedWarning}</div>}
        <Messenger user={user} keys={keys} onExpired={expired} onLogout={logout}
          onUser={next => setUser(current => current?.id === next.id ? next : current)} />
      </>
    )
  }

  return (
    <>
      {storedWarning && <div className="cache-notice session-warning" role="status">{storedWarning}</div>}
      <Auth
        lockedUser={user}
        initialError={error}
        logoutFailed={logoutFailed}
        onLogout={logout}
        onReady={ready}
      />
    </>
  )
}
