// Trusted window-owner resolution for Burmalda Windows presentation audio.
#pragma once

#include <windows.h>

#include <cstdint>
#include <string>

#include "win_util.h"

namespace bma {

// True only when hwnd is a live window owned by exactly pid.
bool windowOwnedBy(HWND hwnd, uint32_t pid);

// Resolves the owner of hwnd (from the trusted Electron DesktopCapturerSource id) via
// GetWindowThreadProcessId and verifies it against the same fail-closed policy used for
// playback: anchors valid, not Burmalda's own tree, identified same-user/session
// process, not a forbidden/system/shared host, outside %SystemRoot%, unambiguous
// same-app descendant tree, and HWND ownership unchanged at the end.
bool resolveWindowOwner(DWORD mainPid, const std::string &hwndArg, const SelfIdentity &self,
                        ProcessRecord *out, std::string *reason);

// Resolves the narrow verified same-executable branch for a window whose legacy
// whole-root owner check is refused specifically for a different-app descendant. COM
// (MTA) must be initialized by the caller (active render session enumeration).
bool resolveWindowBranch(DWORD mainPid, const std::string &hwndArg, const SelfIdentity &self,
                         ProcessRecord *anchorOut, ProcessRecord *targetOut, std::string *reason);

} // namespace bma
