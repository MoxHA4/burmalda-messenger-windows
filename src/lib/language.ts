// Explicitly authored validation copy for the desktop auth form.
// Only explicitly authored errors may be shown; browser/crypto/JSON errors vary by locale.
export class BurmaldaError extends Error {}

function validationMessage(input: HTMLInputElement) {
  const validity = input.validity
  const field = input.name
  if (validity.valueMissing) {
    if (field === 'email') return 'Введите адрес электронной почты.'
    if (field === 'password') return 'Введите пароль.'
    if (field === 'display_name') return 'Введите имя.'
    if (field === 'username') return 'Введите имя пользователя.'
    return 'Заполните это поле.'
  }
  if (validity.typeMismatch) {
    if (field === 'email') return 'Введите корректный адрес электронной почты.'
    return 'Проверьте формат поля.'
  }
  if (validity.patternMismatch) {
    if (field === 'username') return 'Имя пользователя: 3–32 символа: латинские буквы, цифры или _; первая — буква.'
    return 'Проверьте формат поля.'
  }
  if (validity.tooShort || validity.tooLong) {
    if (field === 'password') return 'Пароль должен содержать от 1 до 256 символов.'
    if (field === 'username') return 'Имя пользователя должно содержать от 3 до 32 символов.'
    return `Длина поля: от ${input.minLength} до ${input.maxLength} символов.`
  }
  return 'Проверьте значение поля.'
}

export function installBurmaldaValidation() {
  const field = (target: EventTarget | null) => target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
  document.addEventListener('invalid', event => {
    if (!field(event.target)) return
    const input = event.target as HTMLInputElement
    input.setCustomValidity(validationMessage(input))
  }, true)
  document.addEventListener('input', event => {
    if (field(event.target)) (event.target as HTMLInputElement).setCustomValidity('')
  }, true)
}
