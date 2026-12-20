// Screen-share demonstration profile: quality tier + frame rate.
//
// The profile is a request to the browser, not a promise: display capture may return a
// different size/rate. Presets are 16:9 bounding boxes; the browser preserves the source
// aspect inside them (no stretching) and capture is never upscaled. Encoding caps are a
// separate bound because a browser can ignore capture constraints on a display track.
// The profile is stored per signed-in account and validated against a whitelist.

export type ShareQuality = '480p' | '720p' | '1080p'
export type ShareFps = 15 | 30 | 60
export type ShareProfile = { quality: ShareQuality; fps: ShareFps }
export type CaptureSettings = { width?: number; height?: number }

export const SHARE_QUALITIES: ShareQuality[] = ['480p', '720p', '1080p']
export const SHARE_FPS: ShareFps[] = [15, 30, 60]
export const SHARE_DEFAULT: ShareProfile = { quality: '1080p', fps: 30 }

export const QUALITY_BOX: Record<ShareQuality, { width: number; height: number; label: string }> = {
  '480p': { width: 854, height: 480, label: '480p' },
  '720p': { width: 1280, height: 720, label: '720p' },
  '1080p': { width: 1920, height: 1080, label: '1080p' },
}

// Bounded ladder: 1080p30 keeps the previous 4 Mbps baseline, 1080p60 stays within 8 Mbps.
// Audio has its own encoding and is not part of this cap.
const BITRATES: Record<ShareQuality, Record<ShareFps, number>> = {
  '480p': { 15: 500_000, 30: 1_000_000, 60: 1_500_000 },
  '720p': { 15: 1_000_000, 30: 2_000_000, 60: 3_500_000 },
  '1080p': { 15: 2_500_000, 30: 4_000_000, 60: 8_000_000 },
}

const STORAGE_PREFIX = 'burmalda-screenshare-profile-v1'
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isShareQuality(value: unknown): value is ShareQuality {
  return typeof value === 'string' && (SHARE_QUALITIES as string[]).includes(value)
}

export function isShareFps(value: unknown): value is ShareFps {
  return typeof value === 'number' && (SHARE_FPS as number[]).includes(value)
}

/** Whole-object whitelist: an unknown quality or an unsupported FPS means the safe default. */
export function normalizeShareProfile(value: unknown): ShareProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...SHARE_DEFAULT }
  const candidate = value as { quality?: unknown; fps?: unknown }
  if (!isShareQuality(candidate.quality) || !isShareFps(candidate.fps)) return { ...SHARE_DEFAULT }
  return { quality: candidate.quality, fps: candidate.fps }
}

export function shareProfileStorageKey(accountId: string): string {
  return `${STORAGE_PREFIX}:${accountId}`
}

/** Stored profile for one account; corrupt JSON, unknown values and denial mean the default. */
export function loadShareProfile(accountId: string): ShareProfile {
  if (!ACCOUNT_ID.test(accountId)) return { ...SHARE_DEFAULT }
  try {
    const raw = globalThis.localStorage?.getItem(shareProfileStorageKey(accountId))
    if (!raw) return { ...SHARE_DEFAULT }
    return normalizeShareProfile(JSON.parse(raw))
  } catch {
    // Private mode / quota / corrupt JSON: the call must still start with a safe profile.
    return { ...SHARE_DEFAULT }
  }
}

export function saveShareProfile(accountId: string, profile: ShareProfile): void {
  if (!ACCOUNT_ID.test(accountId)) return
  try {
    globalThis.localStorage?.setItem(
      shareProfileStorageKey(accountId),
      JSON.stringify(normalizeShareProfile(profile)),
    )
  } catch {
    /* local-only convenience; never a reason to break the call */
  }
}

/** Initial getDisplayMedia request: an ideal 16:9 box, aspect preserved by the browser. */
export function captureResolution(profile: ShareProfile): { width: number; height: number; frameRate: number } {
  const box = QUALITY_BOX[profile.quality]
  return { width: box.width, height: box.height, frameRate: profile.fps }
}

/** Live capture limits: upper bounds only, so a smaller source is never upscaled. */
export function captureConstraints(profile: ShareProfile): MediaTrackConstraints {
  const box = QUALITY_BOX[profile.quality]
  return {
    width: { max: box.width },
    height: { max: box.height },
    frameRate: { max: profile.fps },
  }
}

export function encodingFor(profile: ShareProfile): { maxBitrate: number; maxFramerate: number } {
  return { maxBitrate: BITRATES[profile.quality][profile.fps], maxFramerate: profile.fps }
}

/**
 * Sender-side downscale needed to keep the encoded surface inside the chosen bounding box.
 * Only downscales (>=1); unknown settings mean 1, so a failed constraint does not produce
 * an invented scale. Rounded up to avoid crossing the box by a fraction of a pixel.
 */
export function shareScale(settings: CaptureSettings, profile: ShareProfile): number {
  const width = Number(settings.width)
  const height = Number(settings.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 1
  const box = QUALITY_BOX[profile.quality]
  const ratio = Math.max(width / box.width, height / box.height)
  if (!Number.isFinite(ratio) || ratio <= 1) return 1
  return Math.ceil(ratio * 1000) / 1000
}

export function profileLabel(profile: ShareProfile): string {
  return `${profile.quality} · ${profile.fps} к/с`
}
