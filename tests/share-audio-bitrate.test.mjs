import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {AudioPresets, Room} from 'livekit-client'

test('screen audio alone uses 128 kbps stereo; microphone stays at 48 kbps', () => {
  const code = readFileSync(new URL('../src/lib/voiceCall.ts', import.meta.url), 'utf8')
  const options = code.match(/(\w+)\.source = Track\.Source\.ScreenShareAudio\s+await room\.localParticipant\.publishTrack\(\1, \{([^}]+)\}/)?.[2]
  assert.ok(options, 'missing screen audio publication')
  const preset = options.match(/audioPreset: AudioPresets\.(\w+)/)?.[1]
  assert.equal(AudioPresets[preset]?.maxBitrate, 128000)
  assert.match(options, /forceStereo: true/)
  assert.match(options, /dtx: false/)
  assert.match(options, /red: false/)
  assert.match(code, /publishDefaults: \{ dtx: true, red: true \}/)
  assert.equal(new Room().options.publishDefaults.audioPreset.maxBitrate, 48000)
})
