// burmalda-audio.exe — native helper for Burmalda Windows application playback:
//   list <burmaldaMainPid>                                  -> UTF-8 JSON array on stdout
//   capture <burmaldaMainPid> <pid> <serial> <appKey>       -> "BMA1" + s16le stereo 48 kHz PCM
//   owner <burmaldaMainPid> <hwnd>                          -> UTF-8 JSON owner object
//   capture-owner <burmaldaMainPid> <pid> <serial> <appKey> <hwnd> -> BMA1 + PCM (silent start)
// stdout carries only the contract bytes; all diagnostics go to stderr.
#include <windows.h>
#include <shellapi.h>

#include <fcntl.h>
#include <io.h>

#include <cstdio>
#include <string>
#include <vector>

#include "policy.h"
#include "win_capture.h"
#include "win_discovery.h"
#include "win_util.h"
#include "win_window.h"

namespace {

bool wideToAscii(const wchar_t *w, std::string *out) {
    if (!w || !out) return false;
    out->clear();
    for (const wchar_t *p = w; *p; ++p) {
        if (*p < 0x20 || *p > 0x7e) return false;
        out->push_back(static_cast<char>(*p));
    }
    return true;
}

void printUsage() {
    std::fprintf(stderr,
                 "usage: burmalda-audio.exe list <burmaldaMainPid>\n"
                 "       burmalda-audio.exe capture <burmaldaMainPid> <pid> <serial> <appKey>\n"
                 "       burmalda-audio.exe owner <burmaldaMainPid> <hwnd>\n"
                 "       burmalda-audio.exe capture-owner <burmaldaMainPid> <pid> <serial> <appKey> <hwnd>\n"
                 "       burmalda-audio.exe owner-branch <burmaldaMainPid> <hwnd>\n"
                 "       burmalda-audio.exe capture-branch <burmaldaMainPid> <targetPid> <targetSerial> <appKey> <anchorPid> <anchorSerial> <hwnd>\n");
}

int cmdList(const std::string &mainPidArg) {
    using namespace bma;
    uint32_t mainPid = 0;
    if (!parsePidArg(mainPidArg, &mainPid)) {
        std::fprintf(stderr, "burmalda-audio: list failed: invalid-main-pid-arg\n");
        return 64;
    }
    SelfIdentity self;
    std::string err;
    if (!initSelfIdentity(&self, &err)) {
        std::fprintf(stderr, "burmalda-audio: list failed: self-identity:%s\n", err.c_str());
        return 2;
    }
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::fprintf(stderr, "burmalda-audio: list failed: com-init\n");
        return 2;
    }
    DiscoveryOutcome out = discoverPlayback(mainPid, self);
    CoUninitialize();
    if (!out.ok) {
        std::fprintf(stderr, "burmalda-audio: list failed: %s\n", out.error.c_str());
        return 2;
    }
    const std::string json = formatListJson(out.candidates);
    HANDLE hOut = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!writeAllToHandle(hOut, json.data(), json.size())) {
        std::fprintf(stderr, "burmalda-audio: list failed: stdout-write-failed\n");
        return 3;
    }
    return 0;
}

int cmdOwner(const std::string &mainPidArg, const std::string &hwndArg) {
    using namespace bma;
    uint32_t mainPid = 0;
    uint64_t hwnd = 0;
    if (!parsePidArg(mainPidArg, &mainPid) || !parseHwndArg(hwndArg, &hwnd)) {
        std::fprintf(stderr, "burmalda-audio: owner failed: invalid-argument\n");
        return 64;
    }
    SelfIdentity self;
    std::string err;
    if (!initSelfIdentity(&self, &err)) {
        std::fprintf(stderr, "burmalda-audio: owner failed: self-identity:%s\n", err.c_str());
        return 2;
    }
    ProcessRecord record;
    std::string reason;
    if (!resolveWindowOwner(mainPid, hwndArg, self, &record, &reason)) {
        std::fprintf(stderr, "burmalda-audio: owner failed: %s\n", reason.c_str());
        return 2;
    }
    const std::string json = formatOwnerJson(record);
    HANDLE hOut = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!hOut || hOut == INVALID_HANDLE_VALUE) {
        std::fprintf(stderr, "burmalda-audio: owner failed: stdout-unavailable\n");
        return 3;
    }
    if (!writeAllToHandle(hOut, json.data(), json.size())) {
        std::fprintf(stderr, "burmalda-audio: owner failed: stdout-write-failed\n");
        return 3;
    }
    return 0;
}

int cmdCapture(const std::string &mainPidArg, const std::string &targetPidArg, const std::string &serialArg,
               const std::string &appKeyArg) {
    using namespace bma;
    uint32_t mainPid = 0;
    uint32_t targetPid = 0;
    uint64_t serial = 0;
    if (!parsePidArg(mainPidArg, &mainPid) || !parsePidArg(targetPidArg, &targetPid) ||
        !parseSerialArg(serialArg, &serial) || !isValidAppKey(appKeyArg)) {
        std::fprintf(stderr, "burmalda-audio: capture failed: invalid-argument\n");
        return 64;
    }
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::fprintf(stderr, "burmalda-audio: capture failed: com-init\n");
        return 2;
    }
    const int rc = runCaptureCommand(mainPid, targetPid, serial, appKeyArg);
    CoUninitialize();
    return rc;
}

int cmdCaptureOwner(const std::string &mainPidArg, const std::string &targetPidArg, const std::string &serialArg,
                    const std::string &appKeyArg, const std::string &hwndArg) {
    using namespace bma;
    uint32_t mainPid = 0;
    uint32_t targetPid = 0;
    uint64_t serial = 0;
    uint64_t hwnd = 0;
    if (!parsePidArg(mainPidArg, &mainPid) || !parsePidArg(targetPidArg, &targetPid) ||
        !parseSerialArg(serialArg, &serial) || !isValidAppKey(appKeyArg) || !parseHwndArg(hwndArg, &hwnd)) {
        std::fprintf(stderr, "burmalda-audio: capture-owner failed: invalid-argument\n");
        return 64;
    }
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::fprintf(stderr, "burmalda-audio: capture-owner failed: com-init\n");
        return 2;
    }
    const int rc = runCaptureOwnerCommand(mainPid, targetPid, serial, appKeyArg, hwndArg);
    CoUninitialize();
    return rc;
}

int cmdOwnerBranch(const std::string &mainPidArg, const std::string &hwndArg) {
    using namespace bma;
    uint32_t mainPid = 0;
    uint64_t hwnd = 0;
    if (!parsePidArg(mainPidArg, &mainPid) || !parseHwndArg(hwndArg, &hwnd)) {
        std::fprintf(stderr, "burmalda-audio: owner-branch failed: invalid-argument\n");
        return 64;
    }
    SelfIdentity self;
    std::string err;
    if (!initSelfIdentity(&self, &err)) {
        std::fprintf(stderr, "burmalda-audio: owner-branch failed: self-identity:%s\n", err.c_str());
        return 2;
    }
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::fprintf(stderr, "burmalda-audio: owner-branch failed: com-init\n");
        return 2;
    }
    ProcessRecord anchor;
    ProcessRecord target;
    std::string reason;
    const bool ok = resolveWindowBranch(mainPid, hwndArg, self, &anchor, &target, &reason);
    CoUninitialize();
    if (!ok) {
        std::fprintf(stderr, "burmalda-audio: owner-branch failed: %s\n", reason.c_str());
        return 2;
    }
    const std::string json = formatBranchJson(anchor, target);
    HANDLE hOut = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!hOut || hOut == INVALID_HANDLE_VALUE) {
        std::fprintf(stderr, "burmalda-audio: owner-branch failed: stdout-unavailable\n");
        return 3;
    }
    if (!writeAllToHandle(hOut, json.data(), json.size())) {
        std::fprintf(stderr, "burmalda-audio: owner-branch failed: stdout-write-failed\n");
        return 3;
    }
    return 0;
}

int cmdCaptureBranch(const std::string &mainPidArg, const std::string &targetPidArg,
                     const std::string &targetSerialArg, const std::string &appKeyArg,
                     const std::string &anchorPidArg, const std::string &anchorSerialArg,
                     const std::string &hwndArg) {
    using namespace bma;
    uint32_t mainPid = 0;
    uint32_t targetPid = 0;
    uint32_t anchorPid = 0;
    uint64_t serial = 0;
    uint64_t anchorSerial = 0;
    uint64_t hwnd = 0;
    if (!parsePidArg(mainPidArg, &mainPid) || !parsePidArg(targetPidArg, &targetPid) ||
        !parseSerialArg(targetSerialArg, &serial) || !isValidAppKey(appKeyArg) ||
        !parsePidArg(anchorPidArg, &anchorPid) || !parseSerialArg(anchorSerialArg, &anchorSerial) ||
        !parseHwndArg(hwndArg, &hwnd)) {
        std::fprintf(stderr, "burmalda-audio: capture-branch failed: invalid-argument\n");
        return 64;
    }
    const HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        std::fprintf(stderr, "burmalda-audio: capture-branch failed: com-init\n");
        return 2;
    }
    const int rc = runCaptureBranchCommand(mainPid, targetPid, serial, appKeyArg, anchorPid,
                                           anchorSerial, appKeyArg, hwndArg);
    CoUninitialize();
    return rc;
}

} // namespace

int main() {
    // stdout is a raw byte stream: no CRT text translation, no BOM, no extra bytes.
    (void)_setmode(_fileno(stdout), _O_BINARY);

    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) {
        printUsage();
        return 64;
    }

    int rc = 64;
    if (argc < 2) {
        printUsage();
    } else if (std::wstring(argv[1]) == L"list") {
        if (argc != 3) {
            printUsage();
        } else {
            std::string mainPidArg;
            if (!wideToAscii(argv[2], &mainPidArg)) {
                std::fprintf(stderr, "burmalda-audio: list failed: invalid-main-pid-arg\n");
            } else {
                rc = cmdList(mainPidArg);
            }
        }
    } else if (std::wstring(argv[1]) == L"owner") {
        if (argc != 4) {
            printUsage();
        } else {
            std::string args[2];
            bool asciiOk = true;
            for (int i = 0; i < 2; ++i) {
                if (!wideToAscii(argv[2 + i], &args[i])) asciiOk = false;
            }
            if (!asciiOk) {
                std::fprintf(stderr, "burmalda-audio: owner failed: invalid-argument\n");
            } else {
                rc = cmdOwner(args[0], args[1]);
            }
        }
    } else if (std::wstring(argv[1]) == L"capture") {
        if (argc != 6) {
            printUsage();
        } else {
            std::string args[4];
            bool asciiOk = true;
            for (int i = 0; i < 4; ++i) {
                if (!wideToAscii(argv[2 + i], &args[i])) asciiOk = false;
            }
            if (!asciiOk) {
                std::fprintf(stderr, "burmalda-audio: capture failed: invalid-argument\n");
            } else {
                rc = cmdCapture(args[0], args[1], args[2], args[3]);
            }
        }
    } else if (std::wstring(argv[1]) == L"capture-owner") {
        if (argc != 7) {
            printUsage();
        } else {
            std::string args[5];
            bool asciiOk = true;
            for (int i = 0; i < 5; ++i) {
                if (!wideToAscii(argv[2 + i], &args[i])) asciiOk = false;
            }
            if (!asciiOk) {
                std::fprintf(stderr, "burmalda-audio: capture-owner failed: invalid-argument\n");
            } else {
                rc = cmdCaptureOwner(args[0], args[1], args[2], args[3], args[4]);
            }
        }
    } else if (std::wstring(argv[1]) == L"capture-branch") {
        if (argc != 9) {
            printUsage();
        } else {
            std::string args[7];
            bool asciiOk = true;
            for (int i = 0; i < 7; ++i) {
                if (!wideToAscii(argv[2 + i], &args[i])) asciiOk = false;
            }
            if (!asciiOk) {
                std::fprintf(stderr, "burmalda-audio: capture-branch failed: invalid-argument\n");
            } else {
                rc = cmdCaptureBranch(args[0], args[1], args[2], args[3], args[4], args[5], args[6]);
            }
        }
    } else if (std::wstring(argv[1]) == L"owner-branch") {
        if (argc != 4) {
            printUsage();
        } else {
            std::string args[2];
            bool asciiOk = true;
            for (int i = 0; i < 2; ++i) {
                if (!wideToAscii(argv[2 + i], &args[i])) asciiOk = false;
            }
            if (!asciiOk) {
                std::fprintf(stderr, "burmalda-audio: owner-branch failed: invalid-argument\n");
            } else {
                rc = cmdOwnerBranch(args[0], args[1]);
            }
        }
    } else {
        printUsage();
    }

    LocalFree(argv);
    return rc;
}
