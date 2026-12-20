// Advisory only: a deliberately small local list and repeated-pattern heuristic.
// No match means "not recognised", never a guarantee of password strength.
const commonPasswords = new Set([
  'password', 'qwerty', 'letmein', 'welcome', 'admin', 'iloveyou',
  'пароль', 'burmalda', '12345678', '123456789012', '1234567890123456',
])

export function isPredictablePassword(password: string): boolean {
  if (!password) return false
  const lower = password.toLowerCase()
  const base = lower.replace(/[0-9!@#$%^&*()_+\-=[\]{};:'",.<>/?\\|`~]+$/u, '')
  return [...password].length < 12 || !/\p{L}/u.test(password) || commonPasswords.has(lower) || commonPasswords.has(base) || /^(.{1,4})\1{2,}$/u.test(lower)
}
