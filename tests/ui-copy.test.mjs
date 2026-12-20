import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'

const source = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')
const chat = source('Messenger.tsx')
const settings = source('Settings.tsx')
const groups = source('Groups.tsx')
const dialogs = source('Dialogs.tsx')
const image = source('ChatImage.tsx')
const images = source('lib/images.ts')
const clipboard = source('lib/clipboard.ts')
const payloads = source('lib/payloads.ts')
const api = source('lib/api.ts')

assert.equal((chat.match(/E2EE/g) || []).length, 1, 'one chat encryption indicator')

for (const name of ['Messenger.tsx', 'Auth.tsx', 'App.tsx', 'Settings.tsx', 'CallPanel.tsx', 'SharePanel.tsx']) {
  assert.doesNotMatch(
    source(name),
    /реальный backend|рабочий срез|среза|в этом срезе|вне среза|демо-людей|desktop · voice|Личное пространство|Показ экрана выключен/i,
    name,
  )
}

// Plain Russian in the chat surface, not the web client's wordplay.
const ui = [chat, settings, groups, dialogs, image, images, clipboard, payloads].join('\n')
assert.doesNotMatch(
  ui,
  /переписочность|сообщеность|картиночность|ошибочность|группность|людич|друн|попытность|серверность|профилость|аватарность|буферность|загрузочность|отправочность|историчность/i,
  'the desktop chat UI uses ordinary Russian',
)

// No translator UI or local dictionary: only old signed payloads stay readable.
for (const text of [chat, settings, groups, dialogs]) {
  assert.doesNotMatch(text, /translation-toggle|translation-preview|translationEnabled|Переводить сообщения|Словарь|переводчик/i)
}
assert.ok(payloads.includes('parseTranslation') && payloads.includes('parseGroupPayload'))
assert.ok(chat.includes('parseTranslation') && chat.includes('parseGroupPayload'))

// Direct and group images, file picker and Ctrl+V, encrypted before upload.
assert.ok(chat.includes('ChatImage') && chat.includes('encryptImage') && chat.includes('uploadImage'))
assert.ok(chat.includes('encryptGroupMessage') && chat.includes('imageDescriptor'))
assert.ok(chat.includes('onPaste') && chat.includes('clipboardImages'))
assert.ok(images.includes('prepareGroupAvatar') && images.includes('GROUP_AVATAR_MAX = 65_536'))
assert.ok(groups.includes('prepareGroupAvatar') && groups.includes("'Content-Type': 'image/webp'"))

// Retry reuses the same signed envelope and client id, so a lost response cannot duplicate a message.
assert.ok(chat.includes('pending.current.set(item.clientId, item)'))
assert.ok(chat.includes('item.envelope ||=') && chat.includes("pending.current.has(item.clientId)"))

// Image viewing stays inside the app: no navigation, no external window, no download link.
assert.doesNotMatch(image, /<(?:a|Link)\b|window\.open|location\.(?:href|assign|replace)|download=/)
assert.ok(image.includes('Modal') && image.includes('Открыть картинку'))

assert.ok(settings.includes('onLogout') && settings.includes('ключи'))
assert.ok(settings.includes('/profile/avatar') && settings.includes('/blocks'))
assert.ok(groups.includes('Invitations') && groups.includes('GroupInfo') && groups.includes('archive'))
assert.ok(dialogs.includes('PeerProfile') && dialogs.includes('/contacts/') && dialogs.includes('/blocks/'))
assert.ok(chat.includes('useVoiceCall({ user: profile, keys, onExpired })'))
assert.ok(chat.includes('voice.begin(active.id)') && chat.includes('CallPanel calls={voice}'))
assert.ok(api.includes("credentials: 'same-origin'"))
assert.ok(source('CallPanel.tsx').includes('calls.e2eeError'))
assert.ok(source('Auth.tsx').includes('восстановить') && source('Auth.tsx').includes('сервер'))
assert.ok(!chat.includes('Зашифрованная переписка'))

console.log('UI text, parity features and disclosures OK')
