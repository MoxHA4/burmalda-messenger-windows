import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
const electron = name => readFileSync(new URL(`../electron/${name}`, import.meta.url), 'utf8')

test('neutral Russian Auth copy and registration/unlock behavior match the newer Ubuntu client', () => {
  const auth = source('Auth.tsx')
  for (const text of [
    'Введите пароль от @{lockedUser.username}, чтобы открыть переписку на этом устройстве.',
    '>Имя пользователя<',
    'placeholder="3–32 символа"',
    '>Электронная почта<',
    'Слабый пароль. Используйте не менее 12 символов и избегайте простых комбинаций.',
    'Если вы забудете пароль, восстановить его не получится.',
    'Неверный пароль.',
    'Аккаунт создан. Войдите с указанным паролем.',
    "if (mode === 'register' && !lockedUser && accountCreated)",
  ]) assert.ok(auth.includes(text), text)
  assert.ok(!auth.includes('Если аккаунт уже создан, войди в него тем же паролем'))
  assert.ok(!auth.includes('от 3 до 32 символов'))
  assert.ok(source('App.tsx').includes('Аккаунт на этом устройстве сменился. Войдите снова'))
  assert.ok(source('App.tsx').includes('Сессия завершена. Войдите снова'))
})

test('password warning threshold and validation copy follow the newer Ubuntu client', () => {
  const warning = source('lib/passwordWarning.ts')
  assert.ok(warning.includes('[...password].length < 12'))
  assert.ok(!warning.includes('[...password].length < 8'))
  const language = source('lib/language.ts')
  for (const text of [
    'Введите адрес электронной почты.',
    'Введите имя пользователя.',
    'Введите корректный адрес электронной почты.',
    'Имя пользователя: 3–32 символа: латинские буквы, цифры или _; первая — буква.',
    'Пароль должен содержать от 1 до 256 символов.',
    'Имя пользователя должно содержать от 3 до 32 символов.',
  ]) assert.ok(language.includes(text), text)
  assert.ok(!language.includes('полевость'))
  assert.ok(!language.includes('почтости'))
})

test('calls/chat/share surfaces use formal neutral copy and preserve legacy payload parsing', () => {
  const voice = source('lib/voiceCall.ts')
  const panel = source('SharePanel.tsx')
  const call = source('CallPanel.tsx')
  const crypto = source('lib/crypto.ts')
  const files = source('lib/files.ts')
  const dialogs = source('Dialogs.tsx')
  const groups = source('Groups.tsx')
  for (const text of [
    'Демонстрация экрана остановлена. Звонок продолжается.',
    'Не удалось получить список приложений. Демонстрация продолжится без звука.',
    'Звук приложения остановился. Демонстрация экрана продолжается.',
    'Не удалось отправить звук приложений. Демонстрация видео продолжается без звука.',
    'Демонстрацию экрана уже ведёт другой участник.',
    'Начать демонстрацию',
    'Демонстрировать экран можно только в принятом звонке.',
    'Новые приложения подключаются автоматически.',
  ]) assert.ok(voice.includes(text) || panel.includes(text) || call.includes(text), text)
  for (const text of [
    'Звук демонстрации',
    'Начать демонстрацию',
    'Остановить демонстрацию',
    'Без звука демонстрации',
    'Демонстрация экрана',
  ]) assert.ok(panel.includes(text), text)
  assert.ok(call.includes('Громкость у вас'))
  assert.ok(call.includes('демонстрирует экран'))
  assert.ok(call.includes('(вы)'))
  assert.ok(call.includes('Заглушить только для вас'))
  assert.ok(crypto.includes('Контекст сообщения не совпадает.'))
  assert.ok(crypto.includes('Не удалось проверить подлинность сообщения. Содержимое скрыто.'))
  assert.ok(files.includes("export const LARGE_FILE_ERROR = 'Файл больше 50 МБ.'"))
  assert.ok(dialogs.includes('Найдите пользователя по отображаемому имени или имени пользователя.'))
  assert.ok(groups.includes('Назовите группу и пригласите участников.'))
  assert.ok(source('Settings.tsx').includes('Сведения о приложении доступны только в настольной версии Бурмалды.'))
  assert.ok(source('lib/api.ts').includes('Нет связи с сервером. Проверьте подключение к сети и повторите.'))
  assert.ok(source('lib/callDiagnostics.ts').includes('Это не обязательно проблема провайдера: скопируйте диагностику кнопкой ниже и повторите звонок.'))
  assert.ok(electron('main.cjs').includes('Нет связи с сервером. Проверьте подключение и повторите.'))
  // History reading remains intact without a translator UI.
  assert.ok(source('lib/payloads.ts').includes('parseTranslation') && source('lib/payloads.ts').includes('parseGroupPayload'))
  assert.ok(source('Messenger.tsx').includes('parseTranslation') && source('Messenger.tsx').includes('parseGroupPayload'))
  for (const text of [source('Messenger.tsx'), source('Settings.tsx'), source('Groups.tsx'), dialogs]) {
    assert.doesNotMatch(text, /translation-toggle|translation-preview|translationEnabled|Переводить сообщения|Словарь|переводчик/i)
  }
})

test('source-bound UI strings are the parent-authored Windows strings and raw identities stay out of renderer', () => {
  const panel = source('SharePanel.tsx')
  const voice = source('lib/voiceCall.ts')
  for (const text of [
    'Звук демонстрации',
    'Звук всех приложений, кроме Бурмалды',
    'Только звук выбранного приложения',
    'Не удалось определить источник звука. Демонстрация продолжится без звука приложения.',
  ]) assert.ok(panel.includes(text) || voice.includes(text), text)
  for (const text of [panel, voice, source('vite-env.d.ts'), electron('preload.cjs')]) {
    assert.doesNotMatch(text, /window:.*hwnd|GetWindowThreadProcessId|sourceAudioBinding|appKey\s*:/i)
  }
})
