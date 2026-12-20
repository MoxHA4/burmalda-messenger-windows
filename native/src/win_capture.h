// Verified single-tree process-loopback PCM streaming.
#pragma once

#include <windows.h>

#include <cstdint>
#include <string>

namespace bma {

// Runs the `capture` command. COM must be initialized (MTA) by the caller.
// On success the process does not return normally: it streams `BMA1` + s16le stereo
// 48 kHz PCM to stdout until stopped/broken pipe/parent gone/identity loss/forbidden
// descendant (non-zero), or normal target exit after BMA1 streaming (0). No stdout
// bytes are written before verification and audio start succeed.
int runCaptureCommand(uint32_t mainPid, uint32_t targetPid, uint64_t serial, const std::string &appKey);

// Runs the `capture-owner` command: verified window-owner process-tree capture that can
// start from silence (no currently-playing enumeration required) and requires the HWND
// to stay owned by the pinned target throughout streaming.
int runCaptureOwnerCommand(uint32_t mainPid, uint32_t targetPid, uint64_t serial, const std::string &appKey,
                           const std::string &hwndArg);

// Runs the `capture-branch` command: narrow verified same-executable descendant branch
// of a mixed-tree window anchor (HWND stays owned by the pinned anchor throughout).
int runCaptureBranchCommand(uint32_t mainPid, uint32_t targetPid, uint64_t serial, const std::string &appKey,
                            uint32_t anchorPid, uint64_t anchorSerial, const std::string &anchorAppKey,
                            const std::string &hwndArg);

} // namespace bma
