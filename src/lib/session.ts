// Desktop session persistence metadata.
//
// The renderer never sees the session cookie: the main process keeps the only copy in
// its memory jar and, between runs, in the OS secret store. This module only reports
// capability ("is a secure store available") and which account the stored secret is
// bound to, so the UI can warn instead of silently promising persistence.
export type SessionState = {
  storage: 'secure' | 'unavailable'
  backend: string | null
  reason: string
  persisted: boolean
  accountId: string | null
  restoredAtStart: boolean
  ok?: boolean
}

const bridge = () => (typeof window === 'undefined' ? undefined : window.burmaldaDesktop?.session)

export async function sessionStatus(): Promise<SessionState | null> {
  try {
    return (await bridge()?.status()) ?? null
  } catch {
    return null
  }
}

export async function sessionBind(accountId: string): Promise<SessionState | null> {
  try {
    return (await bridge()?.bind(accountId)) ?? null
  } catch {
    return null
  }
}

// Drop the encrypted at-rest copy, keep the in-memory session for the logout request.
export async function sessionForget(): Promise<boolean> {
  try {
    return Boolean((await bridge()?.forget())?.ok)
  } catch {
    return false
  }
}

// Drop both copies: 401, expired session, changed account.
export async function sessionClear(): Promise<boolean> {
  try {
    return Boolean((await bridge()?.clear())?.ok)
  } catch {
    return false
  }
}

export function sessionWarning(state: SessionState | null): string {
  if (!state) return ''
  if (state.storage !== 'secure') {
    return 'Системное хранилище ключей недоступно. При следующем запуске понадобится пароль.'
  }
  if (state.accountId && !state.persisted) {
    return 'Не удалось сохранить вход. При следующем запуске понадобится пароль.'
  }
  return ''
}
