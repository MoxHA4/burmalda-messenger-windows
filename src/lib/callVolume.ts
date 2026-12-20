// Per-remote-participant playback volume.
//
// Preferences are local to this browser and scoped to the signed-in account id, so a
// logout/account switch cannot leak one user's levels to another. The SDK
// (RemoteParticipant.setVolume) is the only thing that changes gain; this module just
// validates, persists and fans a level out to the matching peer adapter.
//
// Screen-share/tab audio is not implemented in this build, so only the microphone
// source is adjusted. The same function shape would accept another source adapter.

export type VolumeMap = Record<string, number>
export type VolumeTarget = { userId: string; apply: (level: number) => void }

export const VOLUME_DEFAULT = 1
const STORAGE_PREFIX = 'burmalda-call-volume-v1'
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return VOLUME_DEFAULT
  return Math.min(1, Math.max(0, value))
}

export function toPercent(level: number): number {
  return Math.round(clampVolume(level) * 100)
}

export function fromPercent(percent: number): number {
  if (!Number.isFinite(percent)) return VOLUME_DEFAULT
  return clampVolume(percent / 100)
}

export function volumeStorageKey(accountId: string): string {
  return `${STORAGE_PREFIX}:${accountId}`
}

/** Stored levels for one account; malformed or foreign-shaped entries are dropped. */
export function loadVolumes(accountId: string): VolumeMap {
  try {
    const raw = globalThis.localStorage?.getItem(volumeStorageKey(accountId))
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const volumes: VolumeMap = {}
    for (const [userId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!USER_ID.test(userId)) continue
      if (typeof value !== 'number') continue
      volumes[userId] = clampVolume(value)
    }
    return volumes
  } catch {
    // Private mode / quota / corrupt JSON: defaults are safer than failing a call.
    return {}
  }
}

export function saveVolumes(accountId: string, volumes: VolumeMap): void {
  try {
    const clean: VolumeMap = {}
    for (const [userId, value] of Object.entries(volumes)) {
      if (USER_ID.test(userId) && typeof value === 'number') clean[userId] = clampVolume(value)
    }
    globalThis.localStorage?.setItem(volumeStorageKey(accountId), JSON.stringify(clean))
  } catch {
    /* local-only convenience; never a reason to break audio */
  }
}

/** 1 (100 %) unless this account has an explicit level for that participant. */
export function volumeFor(volumes: VolumeMap, userId: string): number {
  const stored = volumes[userId]
  return stored === undefined ? VOLUME_DEFAULT : clampVolume(stored)
}

export function withVolume(volumes: VolumeMap, userId: string, level: number): VolumeMap {
  return { ...volumes, [userId]: clampVolume(level) }
}

/** Mute locally to 0; the button restores a comfortable default (never the peer's mic). */
export function toggleVolume(volumes: VolumeMap, userId: string): VolumeMap {
  return withVolume(volumes, userId, volumeFor(volumes, userId) > 0 ? 0 : VOLUME_DEFAULT)
}

/**
 * Apply stored levels through the SDK. Peers without a stored entry keep the SDK default
 * (1) and are not touched, so a new participant is never accidentally silenced.
 */
export function applyVolumes(targets: VolumeTarget[], volumes: VolumeMap): string[] {
  const applied: string[] = []
  for (const target of targets) {
    const level = volumes[target.userId]
    if (level === undefined) continue
    target.apply(clampVolume(level))
    applied.push(target.userId)
  }
  return applied
}
