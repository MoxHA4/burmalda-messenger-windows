import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, errorText } from './lib/api'
import type { User } from './lib/api'
import { createIdentity, unlockIdentity } from './lib/crypto'
import type { PrivateKeys, PublicKey } from './lib/crypto'
import { cacheEpoch } from './lib/keyCache'
import { BurmaldaError } from './lib/language'
import { isPredictablePassword } from './lib/passwordWarning'
import { Mark, Spinner } from './components'

type Mode = 'login' | 'register'

function sameKey(left: PublicKey, right: PublicKey) {
  return JSON.stringify(left) === JSON.stringify(right)
}

export default function Auth({
  lockedUser,
  initialError,
  logoutFailed,
  onLogout,
  onReady,
}: {
  lockedUser: User | null
  initialError?: string
  logoutFailed?: boolean
  onLogout: () => void
  onReady: (user: User, keys: PrivateKeys, epoch: number | null) => Promise<void>
}) {
  const [mode, setMode] = useState<Mode>('login')
  const [busy, setBusy] = useState(false)
  const [passwordWarning, setPasswordWarning] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const data = new FormData(form)
    let password = String(data.get('password') ?? '')
    setBusy(true)
    setError('')
    setNotice('')
    let accountCreated = false

    try {
      const epoch = await cacheEpoch().catch(() => null)
      if (lockedUser) {
        let keys
        try {
          keys = await unlockIdentity(
            lockedUser.key_bundle,
            password,
            lockedUser.encryption_key,
            lockedUser.signing_key,
          )
        } catch {
          throw new BurmaldaError('Неверный пароль.')
        }
        const { user } = await api<{ user: User }>('/auth/me')
        if (user.id !== lockedUser.id) {
          throw new BurmaldaError('Аккаунт изменился. Выйдите и войдите снова.')
        }
        if (alive.current) await onReady(user, keys, epoch)
      } else if (mode === 'register') {
        const identity = await createIdentity(password)
        if (!alive.current) return
        await api<{ notice: string }>('/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            email: data.get('email'),
            password,
            display_name: data.get('display_name'),
            username: data.get('username'),
            encryption_key: identity.encryption_key,
            signing_key: identity.signing_key,
            key_bundle: identity.key_bundle,
          }),
        })
        accountCreated = true
        if (!alive.current) return
        // The website returns to the login form after registration. The desktop
        // slice signs in immediately with the same password, reusing the freshly
        // generated keys; it never regenerates identity keys on a later login.
        const { user } = await api<{ user: User }>('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email: data.get('email'), password }),
        })
        if (!sameKey(user.encryption_key, identity.encryption_key) || !sameKey(user.signing_key, identity.signing_key)) {
          throw new BurmaldaError('Сервер вернул другие ключи. Вход остановлен; ключи не перегенерированы.')
        }
        if (alive.current) await onReady(user, identity.keys, epoch)
      } else {
        const { user } = await api<{ user: User }>('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email: data.get('email'), password }),
        })
        const keys = await unlockIdentity(user.key_bundle, password, user.encryption_key, user.signing_key)
        if (alive.current) await onReady(user, keys, epoch)
      }
    } catch (incoming) {
      if (alive.current) {
        setError(errorText(incoming))
        if (mode === 'register' && !lockedUser && accountCreated) {
          setNotice('Аккаунт создан. Войдите с указанным паролем.')
        }
      }
    } finally {
      password = ''
      const field = form.elements.namedItem('password')
      if (field instanceof HTMLInputElement) field.value = ''
      if (alive.current) {
        setBusy(false)
        setPasswordWarning(false)
      }
    }
  }

  return (
    <main className="auth-screen">
      <section className="auth-stage" aria-label="Вход в Burmalda Desktop">
        <div className="auth-card">
          <h1 className="auth-brand">
            <Mark /><span className="wordmark">burmalda<span className="wordmark-dot">.</span></span>
          </h1>
          {lockedUser && <p className="auth-card-lede">Введите пароль от @{lockedUser.username}, чтобы открыть переписку на этом устройстве.</p>}

          {!lockedUser && (
            <div className="auth-tabs" role="tablist" aria-label="Вход или регистрация">
              <button
                type="button"
                className={`auth-tab${mode === 'login' ? ' is-active' : ''}`}
                role="tab"
                aria-selected={mode === 'login'}
                disabled={busy}
                onClick={() => { setMode('login'); setError(''); setNotice('') }}
              >
                Вход
              </button>
              <button
                type="button"
                className={`auth-tab${mode === 'register' ? ' is-active' : ''}`}
                role="tab"
                aria-selected={mode === 'register'}
                disabled={busy}
                onClick={() => { setMode('register'); setError(''); setNotice('') }}
              >
                Регистрация
              </button>
            </div>
          )}

          <form onSubmit={submit} className="auth-form">
            {mode === 'register' && !lockedUser && (
              <>
                <label className="field-label" htmlFor="auth-name">Имя</label>
                <input id="auth-name" name="display_name" autoComplete="nickname" required maxLength={64} disabled={busy} />
                <label className="field-label" htmlFor="auth-username">Имя пользователя</label>
                <div className="input-prefix">
                  <span>@</span>
                  <input
                    id="auth-username"
                    name="username"
                    autoComplete="username"
                    placeholder="3–32 символа"
                    pattern="[a-zA-Z][a-zA-Z0-9_]{2,31}"
                    title="3–32 символа: латинские буквы, цифры и _; первая — буква"
                    required
                    minLength={3}
                    maxLength={32}
                    disabled={busy}
                  />
                </div>
              </>
            )}
            {!lockedUser && (
              <>
                <label className="field-label" htmlFor="auth-email">Электронная почта</label>
                <input id="auth-email" name="email" type="email" autoComplete="email" placeholder="you@example.com" required maxLength={254} disabled={busy} />
              </>
            )}
            <label className="field-label" htmlFor="auth-password">Пароль</label>
            <input
              id="auth-password"
              name="password"
              type="password"
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              minLength={1}
              maxLength={256}
              required
              disabled={busy}
              onChange={event => setPasswordWarning(isPredictablePassword(event.currentTarget.value))}
              aria-describedby={mode === 'register' && passwordWarning ? 'password-warning' : undefined}
            />
            {mode === 'register' && !lockedUser && (
              <div id="password-warning" role="status" aria-live="polite" aria-atomic="true">
                {passwordWarning && (
                  <p className="password-warning">
                  Слабый пароль. Используйте не менее 12 символов и избегайте простых комбинаций.
                  </p>
                )}
              </div>
            )}
            {(error || initialError) && <p className="error-notice" role="alert">{error || initialError}</p>}
            <button className="button button-primary auth-submit" disabled={busy}>
              {busy ? (
                <><Spinner />{mode === 'register' ? 'Создаём ключи…' : 'Открываем ключи…'}</>
              ) : (
              <>{lockedUser ? 'Открыть чаты' : mode === 'register' ? 'Создать аккаунт' : 'Войти'}</>
              )}
            </button>
          </form>

          {notice && <p className="auth-notice" role="status">{notice}</p>}
          {logoutFailed && <p className="error-notice" role="alert">Серверная сессия не закрылась. <button type="button" className="text-button" onClick={onLogout}>Повторить выход</button></p>}

          <p className="account-note">
            Пароль защищает ключи на устройстве и отправляется на сервер при входе. Если вы забудете пароль, восстановить его не получится.
          </p>

          {lockedUser && (
            <button type="button" className="text-button switch-account" onClick={onLogout} disabled={busy}>
              Выйти из аккаунта
            </button>
          )}
        </div>
      </section>
    </main>
  )
}
