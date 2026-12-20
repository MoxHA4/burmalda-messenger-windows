'use strict'

// The only preload capabilities: build/platform information, one-shot microphone
// consent, the screen-share controls, explicit image paste and session status.
// No fs, no shell, no arbitrary URL fetching, no cookie/token access and no generic
// ipcRenderer exposure: the session bridge only reports whether a secret is stored and
// which account id it is bound to, and asks main to bind/forget that at-rest copy.
const { contextBridge, ipcRenderer } = require('electron')

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  const listener = (_event, payload) => {
    try {
      callback(payload)
    } catch {
      /* a renderer handler error must not break the event channel */
    }
  }
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

// Одно нажатие «Из буфера» разрешает только одну вставку картинки.
let pasteClick = null
window.addEventListener('click', event => {
  pasteClick = event.isTrusted && event.target instanceof Element &&
    event.target.closest('button[data-paste-image]') ? event : null
}, true)

contextBridge.exposeInMainWorld('burmaldaDesktop', Object.freeze({
  pasteImage: async () => {
    if (!pasteClick?.eventPhase || !document.hasFocus()) return null
    pasteClick = null
    return ipcRenderer.invoke('desktop:paste-image')
  },
  info: () => ipcRenderer.invoke('desktop:info'),
  // Narrow, explicit consent for one microphone acquisition. The main process checks
  // the sender frame/origin and window visibility, then issues a one-shot grant.
  authorizeMicrophone: () => ipcRenderer.invoke('desktop:mic-authorize'),
  revokeMicrophone: () => ipcRenderer.invoke('desktop:mic-revoke'),
  // Session persistence: the cookie itself never crosses this boundary.
  session: Object.freeze({
    status: () => ipcRenderer.invoke('desktop:session-status'),
    bind: accountId => ipcRenderer.invoke('desktop:session-bind', accountId),
    // Remove the encrypted at-rest copy but keep the in-memory session for logout.
    forget: () => ipcRenderer.invoke('desktop:session-forget'),
    // Remove both (401, expired, account changed).
    clear: () => ipcRenderer.invoke('desktop:session-clear'),
  }),
  share: Object.freeze({
    // The renderer has already claimed the server lease. Main independently verifies
    // that the call is active and this client is joined before any source is listed.
    begin: callId => ipcRenderer.invoke('desktop:share-begin', callId),
    sources: () => ipcRenderer.invoke('desktop:share-sources'),
    selectSource: token => ipcRenderer.invoke('desktop:share-select-source', token),
    listAudio: () => ipcRenderer.invoke('desktop:share-audio-list'),
    // Explicit user-action flow. No node/serial/port/permission argument crosses IPC.
    bindAudio: () => ipcRenderer.invoke('desktop:share-audio-bind'),
    cancelAudioBinding: () => ipcRenderer.invoke('desktop:share-audio-bind-cancel'),
    // Main validates single/all semantics and attaches only its own opaque grant.
    startAudio: request => ipcRenderer.invoke('desktop:share-audio-start', request),
    stopAudio: () => ipcRenderer.invoke('desktop:share-audio-stop'),
    stop: () => ipcRenderer.invoke('desktop:share-stop'),
    // Fixed 20 ms s16 stereo blocks from the owned PipeWire capture node. The renderer
    // converts them to float and feeds an AudioWorklet; nothing is written to disk.
    onAudioChunk: callback => subscribe('share:audio-chunk', callback),
    onAudioEnded: callback => subscribe('share:audio-ended', callback),
    onAudioBinding: callback => subscribe('share:audio-binding', callback),
  }),
}))
