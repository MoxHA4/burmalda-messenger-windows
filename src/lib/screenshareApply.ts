// Transactional live adapter for a running screen share.
//
// Only two browser surfaces are touched:
//   1. the display MediaStreamTrack's applyConstraints (no restartTrack: the SDK must not
//      reacquire a camera or the display surface);
//   2. the bound RTCRtpSender's get/setParameters, preserving codec and every encoding
//      field except maxBitrate/maxFramerate/scaleResolutionDownBy.
//
// If the sender rejects the new parameters, the capture bounds are restored toward the
// previous working settings. If the share has stopped/rotated/been removed meanwhile, the
// operation aborts without applying a late encoding update, so no publication is resumed.

import { captureConstraints, encodingFor, shareScale } from './screenshareProfile'
import type { ShareProfile } from './screenshareProfile'

export type ShareApplyErrorCode = 'unsupported' | 'rejected' | 'aborted'

export class ShareApplyError extends Error {
  code: ShareApplyErrorCode

  constructor(code: ShareApplyErrorCode, message?: string) {
    super(message || code)
    this.name = 'ShareApplyError'
    this.code = code
  }
}

type TrackLike = {
  readyState?: MediaStreamTrackState | string
  getSettings(): MediaTrackSettings
  applyConstraints(constraints: MediaTrackConstraints): Promise<void>
}

type SenderLike = {
  getParameters(): RTCRtpSendParameters
  setParameters(parameters: RTCRtpSendParameters): Promise<void>
}

export type ShareApplyInput = {
  track: TrackLike
  sender?: SenderLike | null
  previous: ShareProfile
  profile: ShareProfile
  active: () => boolean
}

export type ShareApplyResult = {
  settings: MediaTrackSettings
  scale: number
  maxBitrate: number
  maxFramerate: number
}

const positive = (value: unknown): number | null => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : null
}

const isVideoSender = (sender: SenderLike | null | undefined, track: TrackLike): sender is SenderLike => {
  if (!sender) return false
  if (track.readyState === 'ended') return false
  try {
    const parameters = sender.getParameters()
    return Array.isArray(parameters.encodings) && parameters.encodings.length > 0
  } catch {
    return false
  }
}

/** Restore the bounds observed before the change. `ideal` asks for the old surface back,
 *  but the browser may refuse to upscale, hence the UI does not promise it succeeded. */
async function restoreCapture(track: TrackLike, before: MediaTrackSettings, fallbackFps: number) {
  const width = positive(before.width)
  const height = positive(before.height)
  const frameRate = positive(before.frameRate) ?? fallbackFps
  const constraints: MediaTrackConstraints = {}
  if (width) constraints.width = { ideal: width }
  if (height) constraints.height = { ideal: height }
  if (frameRate) constraints.frameRate = { ideal: frameRate }
  if (!width && !height && !frameRate) return
  try {
    await track.applyConstraints(constraints)
  } catch {
    /* best effort: the current capture stays usable */
  }
}

/**
 * Apply one profile to a live share. `active` is checked before and after each awaited
 * browser call, so a stop/removal/key-rotation/reconnect that happened while the browser
 * was working always wins over this late update.
 */
export async function applyShareProfile(input: ShareApplyInput): Promise<ShareApplyResult> {
  const { track, sender, profile, previous, active } = input
  if (!active()) throw new ShareApplyError('aborted')
  if (!isVideoSender(sender, track)) {
    // The pinned SDK normally exposes the publication sender; a missing/closed sender means
    // this browser path is unsupported. Never change capture without a way to bound egress.
    throw new ShareApplyError('unsupported')
  }

  const before = { ...track.getSettings() }
  const snapshot = sender.getParameters()
  const encoding = encodingFor(profile)

  try {
    await track.applyConstraints(captureConstraints(profile))
  } catch (error) {
    throw new ShareApplyError('rejected', error instanceof Error ? error.message : 'capture constraints')
  }
  if (!active()) throw new ShareApplyError('aborted')

  const settings = { ...track.getSettings() }
  const scale = shareScale(settings, profile)
  const parameters = structuredClone(snapshot)
  for (const item of parameters.encodings) {
    item.maxBitrate = encoding.maxBitrate
    item.maxFramerate = encoding.maxFramerate
    item.scaleResolutionDownBy = scale
  }

  try {
    await sender.setParameters(parameters)
  } catch (error) {
    // setParameters is atomic: a rejection leaves the previous encoding in place. Restore
    // the capture bounds so the user is not left with a half-applied profile.
    await restoreCapture(track, before, previous.fps)
    throw new ShareApplyError('rejected', error instanceof Error ? error.message : 'sender parameters')
  }
  if (!active()) throw new ShareApplyError('aborted')

  return {
    settings,
    scale,
    maxBitrate: encoding.maxBitrate,
    maxFramerate: encoding.maxFramerate,
  }
}
