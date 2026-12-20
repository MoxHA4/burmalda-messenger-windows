// Viewer-side playback level for the demonstration audio ("Звук демонстрации").
//
// Deliberately separate from the per-participant voice level in callVolume.ts: muting the
// voices must not mute the demonstration, and muting the demonstration must not touch the
// voices. The level is local to this browser, scoped to the signed-in account, and applied
// through the SDK (RemoteParticipant.setVolume with Track.Source.ScreenShareAudio) so it
// survives a republished track and a reconnect.

import { clampVolume, fromPercent, toPercent } from './callVolume'

export const SHARE_VOLUME_DEFAULT = 1
const STORAGE_PREFIX = 'burmalda-call-share-volume-v1'
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function shareVolumeStorageKey(accountId: string): string {
  return `${STORAGE_PREFIX}:${accountId}`
}

/** 100 % unless this account stored a valid level; corrupt storage never breaks playback. */
export function loadShareVolume(accountId: string): number {
  if (!ACCOUNT_ID.test(accountId)) return SHARE_VOLUME_DEFAULT
  try {
    const raw = globalThis.localStorage?.getItem(shareVolumeStorageKey(accountId))
    if (!raw) return SHARE_VOLUME_DEFAULT
    const parsed: unknown = JSON.parse(raw)
    const level = typeof parsed === 'number' ? parsed : (parsed as { level?: unknown })?.level
    return typeof level === 'number' ? clampVolume(level) : SHARE_VOLUME_DEFAULT
  } catch {
    return SHARE_VOLUME_DEFAULT
  }
}

export function saveShareVolume(accountId: string, level: number): void {
  if (!ACCOUNT_ID.test(accountId)) return
  try {
    globalThis.localStorage?.setItem(
      shareVolumeStorageKey(accountId),
      JSON.stringify(clampVolume(level)),
    )
  } catch {
    /* local-only convenience; never a reason to break audio */
  }
}

/** Mute goes to 0; unmute returns a comfortable 100 %, never the peer's own setting. */
export function toggleShareMute(level: number): number {
  return clampVolume(level) > 0 ? 0 : SHARE_VOLUME_DEFAULT
}

export type ShareVolumeTarget = { apply: (level: number) => void }

/**
 * Fan one level out to every adapter (only the active sharer has a screen-audio track).
 * Returns how many adapters were touched, so the caller can tell "nothing to apply yet".
 */
export function applyShareVolume(targets: ShareVolumeTarget[], level: number): number {
  const clean = clampVolume(level)
  let applied = 0
  for (const target of targets) {
    target.apply(clean)
    applied += 1
  }
  return applied
}

export { fromPercent, toPercent }
