'use strict'

// Входной микрофон и звук демонстрации независимы. Не заменяем недоступный источник системным миксом.

const { SelectedStreamCapture, available: pipewireAvailable } = require('./share-audio.cjs')
const { windowsAudioBackend } = require('./windows-audio.cjs')

const linuxAudioBackend = Object.freeze({
  id: 'pipewire-selected-stream',
  platform: 'linux',
  bindable: true,
  available: () => process.platform === 'linux' && pipewireAvailable(),
  reason: () => 'pipewire-tools-missing',
  createCapture: options => new SelectedStreamCapture(options),
})

const fallbackAudioBackend = Object.freeze({
  id: 'audio-unavailable',
  platform: 'unknown',
  bindable: false,
  available: () => false,
  reason: () => 'pipewire-tools-missing',
  createCapture: () => { throw Object.assign(new Error('audio unavailable'), { code: 'pipewire-tools-missing' }) },
})

function createPlatformAudio({ platform = process.platform, adapters = {} } = {}) {
  if (adapters && Object.prototype.hasOwnProperty.call(adapters, platform)) return adapters[platform]
  if (platform === 'win32') return windowsAudioBackend
  if (platform === 'linux') return linuxAudioBackend
  return fallbackAudioBackend
}

module.exports = { createPlatformAudio, linuxAudioBackend }
