// Pure publication gate for the desktop voice controller.
//
// The microphone may be published ONLY when all of these are true. `e2eeReady` is set
// exclusively after CallKeySession verified every joined sender's signed key envelope and
// every recipient acknowledged ours. A missing, pending or invalid key leaves it false,
// so the caller cannot fall back to clear media to get a green result.
export type VoicePublishState = {
  callActive: boolean
  e2eeReady: boolean
  muted: boolean
  roomPresent: boolean
  micAuthorized: boolean
}

export function canPublishVoice(state: VoicePublishState): boolean {
  return state.callActive && state.e2eeReady && !state.muted && state.roomPresent && state.micAuthorized
}
