// WASAPI active render session enumeration + policy filtering (discovery).
#pragma once

#include <windows.h>

#include <cstdint>
#include <string>
#include <vector>

#include "policy.h"
#include "win_util.h"

namespace bma {

// Enumerates all active render endpoints; keeps only sessions whose
// IAudioSessionControl2::IsSystemSoundsSession() is exactly S_FALSE and whose
// GetProcessId() is exactly S_OK with a non-zero PID, and whose state is
// AudioSessionStateActive. Requires COM initialized (MTA) by the caller.
// Returns false on any container/enumeration API failure (discovery failure).
bool enumeratePlayingRenderPids(std::vector<uint32_t> *pids, std::string *err);

struct DiscoveryOutcome {
    bool ok = false;
    std::string error;
    std::vector<ProcessRecord> candidates;
};

DiscoveryOutcome discoverPlayback(DWORD mainPid, const SelfIdentity &self);

} // namespace bma
