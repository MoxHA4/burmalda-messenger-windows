// Whole application playback: never capture input, system events or ourselves.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { parseStreams } = require('../electron/share-audio.cjs')

const node = (id, props) => ({
  id,
  type: 'PipeWire:Interface:Node',
  info: {
    state: 'running',
    props: {
      'media.class': 'Stream/Output/Audio',
      'object.serial': 1_000 + id, 'application.process.id': 100 + id,
      ...props,
    },
  },
})

const playback = (id, app, role, extra = {}) => node(id, {
  'application.name': app, 'media.role': role, ...extra,
})
const firefox = { 'application.process.binary': 'firefox' }
const raw = JSON.stringify([
  playback(1, 'Firefox', undefined, firefox), playback(2, 'Firefox', 'Communication', firefox),
  playback(3, 'Telegram Desktop', 'Notification'), playback(4, 'Opera GX', 'Video'),
  playback(5, 'Discord', 'Communication'), playback(6, 'Other Player', 'Radio'),
  playback(7, 'Telegram', 'event'), playback(8, 'VLC', 'movie'),
  playback(9, 'Burmalda', 'Movie'), playback(10, 'Own renderer', 'Music'),
  playback(11, 'Microphone', 'Music', { 'media.class': 'Audio/Source' }),
  playback(12, 'Firefox', 'Movie', { 'media.class': 'Stream/Input/Audio' }),
  playback(13, 'Desktop', 'event'), playback(14, 'System Notifications', 'Notification'),
  playback(15, 'Speech Dispatcher', 'Music'), playback(16, 'Reader', 'Accessibility'),
  playback(17, '', 'Music'), playback(18, 'Electron', 'Music', { 'client.id': 30 }),
  { id: 30, type: 'PipeWire:Interface:Client', info: { props: { 'pipewire.sec.pid': 110 } } },
  playback(19, 'Firefox', 'Music', { 'application.process.id': 0 }),
  playback(20, 'Firefox', 'Music', { 'application.process.binary': 'other' }),
])
const listed = parseStreams(raw, [110]).sort((a,b) => a.nodeId - b.nodeId)
assert.deepEqual(listed.map(s => s.nodeId), [1,2,3,4,5,6,7,8,20])
assert.ok(listed[0].appKey)
assert.equal(listed[0].appKey, listed[1].appKey)
assert.notEqual(listed[0].appKey, listed.at(-1).appKey)
const { resolveCaptureSources, validateCaptureSources } = require('../electron/share-audio.cjs')
const selected = resolveCaptureSources(raw, [listed[0]], [110])
assert.throws(() => validateCaptureSources(raw.replace('Firefox', 'Different'), selected, [110]), { code: 'owner-changed' })
assert.throws(() => resolveCaptureSources(raw, [{ ...listed[0], appKey: 'other' }], [110]), { code: 'owner-changed' })
console.log('third-party playback, own PID, input, system alerts and app identity OK')
