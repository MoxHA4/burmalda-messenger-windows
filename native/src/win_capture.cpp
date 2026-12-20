#include "win_capture.h"

#include <audioclient.h>
#include <mmdeviceapi.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "loopback_compat.h"
#include "policy.h"
#include "win_discovery.h"
#include "win_util.h"
#include "win_window.h"

namespace bma {
namespace {

constexpr DWORD kMinSupportedBuild = 20348;
constexpr DWORD kActivationTimeoutMs = 15000; // bounded startup
constexpr DWORD kLoopWaitMs = 25;
constexpr uint64_t kIdentityCheckIntervalMs = 1000;
constexpr uint64_t kTreeCheckIntervalMs = 500;
constexpr DWORD kLoopbackChannelCount = 2;
constexpr DWORD kLoopbackSampleRate = 48000;
constexpr DWORD kBytesPerFrame = kLoopbackChannelCount * sizeof(int16_t); // s16le stereo

int failCapture(const char *reason, int code) {
    std::fprintf(stderr, "burmalda-audio: capture failed: %s\n", reason ? reason : "error");
    return code;
}

// Same agile/free-threaded-marshaled completion handler pattern as the verified probe;
// without the FTM ActivateAudioInterfaceAsync fails with E_ILLEGAL_METHOD_CALL.
class ActivationHandler final : public IActivateAudioInterfaceCompletionHandler {
public:
    ActivationHandler() {
        m_done = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        HRESULT hrFtm = CoCreateFreeThreadedMarshaler(
            static_cast<IActivateAudioInterfaceCompletionHandler *>(this), &m_ftm);
        if (FAILED(hrFtm)) m_ftm = nullptr;
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **ppv) override {
        if (!ppv) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, IID_IActivateAudioInterfaceCompletionHandler)) {
            *ppv = static_cast<IActivateAudioInterfaceCompletionHandler *>(this);
            AddRef();
            return S_OK;
        }
        if (IsEqualIID(riid, IID_IMarshal)) {
            if (m_ftm) return m_ftm->QueryInterface(riid, ppv);
            *ppv = nullptr;
            return E_NOINTERFACE;
        }
        if (IsEqualIID(riid, IID_IAgileObject)) {
            *ppv = static_cast<IUnknown *>(static_cast<IActivateAudioInterfaceCompletionHandler *>(this));
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&m_ref); }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG r = InterlockedDecrement(&m_ref);
        if (r == 0) delete this;
        return r;
    }

    HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation *op) override {
        HRESULT hr = E_UNEXPECTED;
        HRESULT hrActivate = E_UNEXPECTED;
        IUnknown *punk = nullptr;
        if (op) {
            hr = op->GetActivateResult(&hrActivate, &punk);
            if (SUCCEEDED(hr)) hr = hrActivate;
        }
        if (SUCCEEDED(hr) && punk) {
            hr = punk->QueryInterface(IID_IAudioClient, reinterpret_cast<void **>(&m_client));
        }
        if (punk) punk->Release();
        if (SUCCEEDED(hr) && !m_client) hr = E_NOINTERFACE;
        m_result = hr;
        if (m_done) SetEvent(m_done);
        return S_OK;
    }

    bool hasMarshaler() const { return m_ftm != nullptr; }
    bool hasEvent() const { return m_done != nullptr; }

    // Waits for completion or parent/target abort, bounded by timeoutMs overall.
    // abortIndex (optional): 1 = parent handle signaled, 2 = target handle signaled.
    HRESULT waitForClient(DWORD timeoutMs, HANDLE hAbort1, HANDLE hAbort2, int *abortIndex,
                          IAudioClient **outClient) {
        if (!m_done || !hAbort1 || !hAbort2 || !outClient) return E_INVALIDARG;
        if (!m_ftm) return kEIllegalMethodCall;
        const ULONG64 start = GetTickCount64();
        HANDLE handles[3] = {m_done, hAbort1, hAbort2};
        for (;;) {
            const ULONG64 now = GetTickCount64();
            if (now - start >= timeoutMs) return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
            const DWORD slice = static_cast<DWORD>(std::min<ULONG64>(timeoutMs - (now - start), 100));
            const DWORD w = WaitForMultipleObjects(3, handles, FALSE, slice);
            if (w == WAIT_OBJECT_0) break;
            if (w == WAIT_OBJECT_0 + 1) {
                if (abortIndex) *abortIndex = 1;
                return E_ABORT;
            }
            if (w == WAIT_OBJECT_0 + 2) {
                if (abortIndex) *abortIndex = 2;
                return E_ABORT;
            }
            if (w == WAIT_TIMEOUT) continue;
            return HRESULT_FROM_WIN32(GetLastError());
        }
        if (FAILED(m_result)) return m_result;
        if (!m_client) return E_NOINTERFACE;
        m_client->AddRef();
        *outClient = m_client;
        if (abortIndex) *abortIndex = 0;
        return S_OK;
    }

private:
    LONG m_ref = 1;
    HANDLE m_done = nullptr;
    IUnknown *m_ftm = nullptr;
    HRESULT m_result = E_UNEXPECTED;
    IAudioClient *m_client = nullptr;
    // Process-lifetime object: intentionally never released/deleted (see handler new below).
};

bool verifyPinnedIdentity(HANDLE hTarget, uint64_t expectedSerial, const std::string &expectedAppKey) {
    if (!processRunning(hTarget)) return false;
    uint64_t serial = 0;
    if (!getProcessCreationSerial(hTarget, &serial) || serial != expectedSerial) return false;
    std::wstring fullPath;
    if (!queryProcessImagePath(hTarget, &fullPath)) return false;
    const std::string normalized = normalizeWin32Path(fullPath);
    if (normalized.empty()) return false;
    return appKeyFromNormalizedPath(normalized) == expectedAppKey;
}

bool checkTreeNow(DWORD mainPid, DWORD targetPid, const SelfIdentity &self) {
    ProcessTable table;
    std::string err;
    if (!fillTreeCheckTable(mainPid, targetPid, self, &table, &err)) return false;
    PolicyContext ctx;
    ctx.mainPid = mainPid;
    ctx.helperPid = self.pid;
    ctx.windowsDir = self.windowsDir;
    const TreeCheck tc = checkTreeForForbiddenDescendant(table, targetPid, ctx);
    return tc.ok;
}

bool sameChain(const std::vector<ProcessRecord> &a, const std::vector<ProcessRecord> &b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (a[i].pid != b[i].pid || a[i].serial != b[i].serial || a[i].appKey != b[i].appKey) return false;
    }
    return true;
}

bool checkBranchNow(DWORD mainPid, DWORD anchorPid, uint64_t anchorSerial, const std::string &anchorAppKey,
                    DWORD targetPid, uint64_t targetSerial, const std::string &targetAppKey,
                    const SelfIdentity &self, const std::vector<ProcessRecord> &pinnedChain) {
    ProcessTable table;
    std::string err;
    if (!fillBranchCheckTable(mainPid, anchorPid, targetPid, self, &table, &err)) return false;
    PolicyContext ctx;
    ctx.mainPid = mainPid;
    ctx.helperPid = self.pid;
    ctx.windowsDir = self.windowsDir;
    std::vector<ProcessRecord> chain;
    std::string why;
    if (!verifyBranchLineage(table, anchorPid, anchorSerial, anchorAppKey, targetPid, targetSerial, targetAppKey,
                             ctx, &chain, &why)) {
        return false;
    }
    return sameChain(chain, pinnedChain);
}

bool writePcmFrames(HANDLE hOut, const BYTE *data, UINT32 frames, DWORD flags, std::vector<BYTE> *zeros) {
    if (frames == 0) return true;
    const size_t bytes = static_cast<size_t>(frames) * kBytesPerFrame;
    if ((flags & AUDCLNT_BUFFERFLAGS_SILENT) || data == nullptr) {
        if (zeros->size() < bytes) zeros->resize(bytes, 0);
        return writeAllToHandle(hOut, zeros->data(), bytes);
    }
    return writeAllToHandle(hOut, data, bytes);
}

} // namespace

static int runCaptureImpl(uint32_t mainPid, uint32_t targetPid, uint64_t serial, const std::string &appKey,
                           bool ownerMode, const std::string &hwndArg,
                           bool branchMode = false, uint32_t anchorPidArg = 0,
                           uint64_t anchorSerialArg = 0, const std::string &anchorAppKeyArg = std::string()) {
    HANDLE hParent = nullptr;
    HANDLE hTarget = nullptr;
    HANDLE hAnchor = nullptr;
    HANDLE sampleEvent = nullptr;
    ComPtr<IAudioClient> client;
    ComPtr<IAudioCaptureClient> captureClient;
    bool audioStarted = false;

    auto cleanupAll = [&]() {
        if (audioStarted && client) {
            client->Stop();
            audioStarted = false;
        }
        if (sampleEvent) {
            CloseHandle(sampleEvent);
            sampleEvent = nullptr;
        }
        if (hTarget) {
            CloseHandle(hTarget);
            hTarget = nullptr;
        }
        if (hAnchor) {
            CloseHandle(hAnchor);
            hAnchor = nullptr;
        }
        if (hParent) {
            CloseHandle(hParent);
            hParent = nullptr;
        }
    };

    if (!isValidAppKey(appKey)) {
        cleanupAll();
        return failCapture("invalid-appkey", 2);
    }
    if (mainPid == 0 || targetPid <= 4 || targetPid == mainPid || targetPid == GetCurrentProcessId()) {
        cleanupAll();
        return failCapture("invalid-target", 2);
    }
    if (branchMode) {
        if (!isValidAppKey(anchorAppKeyArg) || anchorPidArg <= 4 || anchorPidArg == targetPid ||
            anchorPidArg == mainPid || anchorPidArg == GetCurrentProcessId() || anchorSerialArg == 0 ||
            anchorAppKeyArg != appKey) {
            cleanupAll();
            return failCapture("invalid-branch", 2);
        }
    }
    HWND ownerHwnd = nullptr;
    if (ownerMode || branchMode) {
        uint64_t hwndValue = 0;
        if (!parseHwndArg(hwndArg, &hwndValue)) {
            cleanupAll();
            return failCapture("invalid-hwnd", 2);
        }
        ownerHwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(hwndValue));
        if (!IsWindow(ownerHwnd)) {
            cleanupAll();
            return failCapture("window-not-found", 2);
        }
    }
    const DWORD build = windowsBuildNumber();
    if (build == 0 || build < kMinSupportedBuild) {
        cleanupAll();
        return failCapture("unsupported-windows-build", 2);
    }

    SelfIdentity self;
    std::string err;
    if (!initSelfIdentity(&self, &err)) {
        cleanupAll();
        return failCapture(("self-identity:" + err).c_str(), 2);
    }

    DWORD parentPid = 0;
    if (!findParentProcessId(self.pid, &parentPid) || parentPid == 0) {
        cleanupAll();
        return failCapture("parent-unavailable", 2);
    }
    hParent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
    if (!hParent || !processRunning(hParent)) {
        cleanupAll();
        return failCapture("parent-gone", 2);
    }

    // Pin the target process object for the whole capture: PID reuse cannot swap the
    // identity underneath us while this handle is open.
    hTarget = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, targetPid);
    if (!hTarget || !processRunning(hTarget)) {
        cleanupAll();
        return failCapture("target-not-running", 2);
    }

    ProcessRecord pinned;
    if (!gatherProcessRecord(hTarget, targetPid, self, &pinned) || !pinned.identityKnown) {
        cleanupAll();
        return failCapture("target-unidentified", 2);
    }
    if (pinned.serial != serial || pinned.appKey != appKey) {
        cleanupAll();
        return failCapture("target-identity-mismatch", 2);
    }
    if (!pinned.sameUser || !pinned.sameSession || isForbiddenAppName(pinned.app) ||
        isUnderWindowsDir(pinned.normalizedPath, self.windowsDir)) {
        cleanupAll();
        return failCapture("target-not-eligible", 2);
    }

    PolicyContext ctx;
    ctx.mainPid = mainPid;
    ctx.helperPid = self.pid;
    ctx.windowsDir = self.windowsDir;
    std::vector<ProcessRecord> pinnedChain;
    if (branchMode) {
        // The HWND owner is the stable anchor identity, never the capture target:
        // pin its handle too and require exact creation time + executable identity.
        hAnchor = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, anchorPidArg);
        if (!hAnchor || !processRunning(hAnchor)) {
            cleanupAll();
            return failCapture("anchor-not-running", 2);
        }
        ProcessRecord pinnedAnchor;
        if (!gatherProcessRecord(hAnchor, anchorPidArg, self, &pinnedAnchor) || !pinnedAnchor.identityKnown) {
            cleanupAll();
            return failCapture("anchor-unidentified", 2);
        }
        if (pinnedAnchor.serial != anchorSerialArg || pinnedAnchor.appKey != anchorAppKeyArg) {
            cleanupAll();
            return failCapture("anchor-identity-mismatch", 2);
        }
        if (!pinnedAnchor.sameUser || !pinnedAnchor.sameSession || isForbiddenAppName(pinnedAnchor.app) ||
            isUnderWindowsDir(pinnedAnchor.normalizedPath, self.windowsDir)) {
            cleanupAll();
            return failCapture("anchor-not-eligible", 2);
        }
        if (!windowOwnedBy(ownerHwnd, anchorPidArg)) {
            cleanupAll();
            return failCapture("owner-changed", 2);
        }
        std::vector<uint32_t> raw;
        if (!enumeratePlayingRenderPids(&raw, &err)) {
            cleanupAll();
            return failCapture(("discovery-failed:" + err).c_str(), 2);
        }
        ProcessTable branchTable;
        if (!fillBranchTable(mainPid, anchorPidArg, raw, self, &branchTable, &err)) {
            cleanupAll();
            return failCapture(("snapshot-failed:" + err).c_str(), 2);
        }
        std::vector<ProcessRecord> chain;
        const CaptureCheck verify = verifyWindowBranchTarget(
            anchorPidArg, anchorSerialArg, anchorAppKeyArg, pinnedAnchor, targetPid, serial, appKey, pinned,
            raw, branchTable, ctx, &chain);
        if (!verify.ok) {
            cleanupAll();
            return failCapture(("verify-failed:" + verify.reason).c_str(), 2);
        }
        if (!windowOwnedBy(ownerHwnd, anchorPidArg)) {
            cleanupAll();
            return failCapture("owner-changed", 2);
        }
        pinnedChain = std::move(chain);
    } else if (ownerMode) {
        // Window-bound capture is allowed to start from silence: the verified owner
        // process must still exist with the exact pinned identity/tree and the trusted
        // HWND must still be owned by that PID. No playing-session enumeration is
        // substituted.
        if (!windowOwnedBy(ownerHwnd, targetPid)) {
            cleanupAll();
            return failCapture("owner-changed", 2);
        }
        ProcessTable ownerTable;
        if (!fillTreeCheckTable(mainPid, targetPid, self, &ownerTable, &err)) {
            cleanupAll();
            return failCapture(("snapshot-failed:" + err).c_str(), 2);
        }
        const CaptureCheck verify = verifyCaptureOwnerTarget(targetPid, serial, appKey, pinned, ownerTable, ctx);
        if (!verify.ok) {
            cleanupAll();
            return failCapture(("verify-failed:" + verify.reason).c_str(), 2);
        }
    } else {
        // Fresh enumeration must still list exactly this PID + creation time + appKey,
        // eligible under the current process tree.
        std::vector<uint32_t> raw;
        if (!enumeratePlayingRenderPids(&raw, &err)) {
            cleanupAll();
            return failCapture(("discovery-failed:" + err).c_str(), 2);
        }
        ProcessTable freshTable;
        if (!fillDiscoveryTable(mainPid, raw, self, &freshTable, &err)) {
            cleanupAll();
            return failCapture(("discovery-failed:" + err).c_str(), 2);
        }
        const CaptureCheck verify = verifyCaptureTarget(targetPid, serial, appKey, pinned, raw, freshTable, ctx);
        if (!verify.ok) {
            cleanupAll();
            return failCapture(("verify-failed:" + verify.reason).c_str(), 2);
        }
    }
    if (!branchMode && !checkTreeNow(mainPid, targetPid, self)) {
        cleanupAll();
        return failCapture("ambiguous-tree", 2);
    }

    // Process-tree loopback activation: INCLUDE_TARGET_PROCESS_TREE only.
    AUDIOCLIENT_ACTIVATION_PARAMS activation = {};
    activation.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    activation.ProcessLoopbackParams.TargetProcessId = targetPid;
    activation.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    PROPVARIANT pv = {};
    pv.vt = VT_BLOB;
    pv.blob.cbSize = sizeof(activation);
    pv.blob.pBlobData = reinterpret_cast<BYTE *>(&activation);

    ActivationHandler *handler = new ActivationHandler(); // process-lifetime, like the probe
    if (!handler->hasEvent() || !handler->hasMarshaler()) {
        cleanupAll();
        return failCapture("activation-handler-init", 3);
    }
    IActivateAudioInterfaceAsyncOperation *asyncOp = nullptr;
    HRESULT hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, IID_IAudioClient, &pv, handler,
                                             &asyncOp);
    if (FAILED(hr)) {
        if (asyncOp) asyncOp->Release();
        cleanupAll();
        return failCapture("activation-start-failed", 3);
    }
    int aborted = 0;
    hr = handler->waitForClient(kActivationTimeoutMs, hParent, hTarget, &aborted, client.put());
    if (asyncOp) {
        asyncOp->Release();
        asyncOp = nullptr;
    }
    if (FAILED(hr)) {
        cleanupAll();
        if (aborted == 1) return failCapture("parent-gone", 4);
        if (aborted == 2) return failCapture("target-exit", 4);
        return failCapture(hr == HRESULT_FROM_WIN32(ERROR_TIMEOUT) ? "activation-timeout" : "activation-failed", 3);
    }

    // Explicit stereo 48 kHz s16 PCM stream; AUTOCONVERTPCM lets the engine convert
    // (same flags as the verified two-tone process-loopback probe).
    WAVEFORMATEX wf = {};
    wf.wFormatTag = WAVE_FORMAT_PCM;
    wf.nChannels = static_cast<WORD>(kLoopbackChannelCount);
    wf.nSamplesPerSec = kLoopbackSampleRate;
    wf.wBitsPerSample = 16;
    wf.nBlockAlign = static_cast<WORD>(wf.nChannels * wf.wBitsPerSample / 8);
    wf.nAvgBytesPerSec = wf.nSamplesPerSec * wf.nBlockAlign;
    wf.cbSize = 0;

    hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
                                AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                            0, 0, &wf, nullptr);
    if (FAILED(hr)) {
        cleanupAll();
        return failCapture("audio-initialize-failed", 3);
    }
    UINT32 bufferFrames = 0;
    hr = client->GetBufferSize(&bufferFrames);
    if (FAILED(hr)) {
        cleanupAll();
        return failCapture("audio-buffer-size-failed", 3);
    }
    hr = client->GetService(IID_IAudioCaptureClient, reinterpret_cast<void **>(captureClient.put()));
    if (FAILED(hr)) {
        cleanupAll();
        return failCapture("audio-capture-service-failed", 3);
    }
    sampleEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!sampleEvent) {
        cleanupAll();
        return failCapture("audio-event-failed", 3);
    }
    hr = client->SetEventHandle(sampleEvent);
    if (FAILED(hr)) {
        cleanupAll();
        return failCapture("audio-event-handle-failed", 3);
    }
    hr = client->Start();
    if (FAILED(hr)) {
        cleanupAll();
        return failCapture("audio-start-failed", 3);
    }
    audioStarted = true;

    // Final fail-closed checks before any stdout byte is emitted.
    if (!processRunning(hParent)) {
        cleanupAll();
        return failCapture("parent-gone", 4);
    }
    if (!processRunning(hTarget)) {
        cleanupAll();
        return failCapture("target-exit", 4);
    }
    if (!verifyPinnedIdentity(hTarget, serial, appKey)) {
        cleanupAll();
        return failCapture("identity-lost", 4);
    }
    if (ownerMode && !windowOwnedBy(ownerHwnd, targetPid)) {
        cleanupAll();
        return failCapture("owner-changed", 4);
    }
    if (branchMode) {
        // Exact anchor + selected subtree scope + pinned lineage revalidation immediately
        // before any PCM/BMA1 byte is emitted.
        if (!processRunning(hAnchor) || !verifyPinnedIdentity(hAnchor, anchorSerialArg, anchorAppKeyArg)) {
            cleanupAll();
            return failCapture("anchor-changed", 4);
        }
        if (!windowOwnedBy(ownerHwnd, anchorPidArg)) {
            cleanupAll();
            return failCapture("owner-changed", 4);
        }
        std::vector<uint32_t> raw;
        if (!enumeratePlayingRenderPids(&raw, &err)) {
            cleanupAll();
            return failCapture(("discovery-failed:" + err).c_str(), 4);
        }
        ProcessTable freshBranch;
        if (!fillBranchTable(mainPid, anchorPidArg, raw, self, &freshBranch, &err)) {
            cleanupAll();
            return failCapture("branch-changed", 4);
        }
        ProcessRecord pinnedAnchorFinal;
        if (!gatherProcessRecord(hAnchor, anchorPidArg, self, &pinnedAnchorFinal) ||
            !pinnedAnchorFinal.identityKnown) {
            cleanupAll();
            return failCapture("anchor-changed", 4);
        }
        std::vector<ProcessRecord> chainFinal;
        const CaptureCheck again = verifyWindowBranchTarget(
            anchorPidArg, anchorSerialArg, anchorAppKeyArg, pinnedAnchorFinal, targetPid, serial, appKey,
            pinned, raw, freshBranch, ctx, &chainFinal);
        if (!again.ok || !sameChain(pinnedChain, chainFinal)) {
            cleanupAll();
            return failCapture("branch-changed", 4);
        }
        pinnedChain = std::move(chainFinal);
    }
    if (!branchMode && !checkTreeNow(mainPid, targetPid, self)) {
        cleanupAll();
        return failCapture("ambiguous-tree", 4);
    }

    HANDLE hOut = GetStdHandle(STD_OUTPUT_HANDLE);
    if (!hOut || hOut == INVALID_HANDLE_VALUE) {
        cleanupAll();
        return failCapture("stdout-unavailable", 5);
    }
    static const unsigned char kHeader[4] = {'B', 'M', 'A', '1'};
    if (!writeAllToHandle(hOut, kHeader, sizeof(kHeader))) {
        cleanupAll();
        return failCapture("stdout-write-failed", 5);
    }

    const ULONG64 loopStart = GetTickCount64();
    ULONG64 nextIdentityCheck = loopStart + kIdentityCheckIntervalMs;
    ULONG64 nextTreeCheck = loopStart + kTreeCheckIntervalMs;
    std::vector<BYTE> zeros;
    int stopCode = 0;
    bool audioError = false;

    for (;;) {
        // Parent death and source exit are checked every loop slice (>= every 25 ms).
        if (!processRunning(hParent)) {
            stopCode = 1;
            break;
        }
        if (!processRunning(hTarget)) {
            stopCode = 2;
            break;
        }
        if (branchMode && !processRunning(hAnchor)) {
            stopCode = 9;
            break;
        }
        const ULONG64 now = GetTickCount64();
        if (now >= nextIdentityCheck) {
            if (ownerMode && !windowOwnedBy(ownerHwnd, targetPid)) {
                stopCode = 8;
                break;
            }
            if (branchMode && !windowOwnedBy(ownerHwnd, anchorPidArg)) {
                stopCode = 8;
                break;
            }
            if (!verifyPinnedIdentity(hTarget, serial, appKey)) {
                stopCode = 3;
                break;
            }
            if (branchMode && !verifyPinnedIdentity(hAnchor, anchorSerialArg, anchorAppKeyArg)) {
                stopCode = 9;
                break;
            }
            nextIdentityCheck = now + kIdentityCheckIntervalMs;
        }
        if (now >= nextTreeCheck) {
            if (branchMode) {
                if (!checkBranchNow(mainPid, anchorPidArg, anchorSerialArg, anchorAppKeyArg, targetPid,
                                    serial, appKey, self, pinnedChain)) {
                    stopCode = 9;
                    break;
                }
            } else if (!checkTreeNow(mainPid, targetPid, self)) {
                stopCode = 4;
                break;
            }
            nextTreeCheck = now + kTreeCheckIntervalMs;
        }

        // Drain available packets (bounded batch; liveness is rechecked between batches).
        int packetsThisRound = 0;
        bool pipeFailed = false;
        bool livenessStop = false;
        for (;;) {
            UINT32 packetFrames = 0;
            hr = captureClient->GetNextPacketSize(&packetFrames);
            if (FAILED(hr)) {
                audioError = true;
                break;
            }
            if (packetFrames == 0) break;

            BYTE *data = nullptr;
            UINT32 frames = 0;
            DWORD flags = 0;
            UINT64 devicePosition = 0;
            UINT64 qpcPosition = 0;
            hr = captureClient->GetBuffer(&data, &frames, &flags, &devicePosition, &qpcPosition);
            if (FAILED(hr)) {
                audioError = true;
                break;
            }
            const bool wrote = writePcmFrames(hOut, data, frames, flags, &zeros);
            const HRESULT hrRelease = captureClient->ReleaseBuffer(frames);
            if (!wrote) {
                pipeFailed = true;
                break;
            }
            if (FAILED(hrRelease)) {
                audioError = true;
                break;
            }
            if (++packetsThisRound >= 64) {
                packetsThisRound = 0;
                if (!processRunning(hParent) || !processRunning(hTarget) ||
                    (branchMode && !processRunning(hAnchor))) {
                    livenessStop = true;
                    break;
                }
            }
        }
        if (pipeFailed) {
            stopCode = 5;
            break;
        }
        if (audioError) {
            stopCode = 6;
            break;
        }
        if (livenessStop) continue;

        const DWORD wait = WaitForSingleObject(sampleEvent, kLoopWaitMs);
        if (wait == WAIT_FAILED) {
            stopCode = 7;
            break;
        }
    }

    cleanupAll();
    switch (stopCode) {
    case 1: return failCapture("parent-gone", captureExitCodeForStop(stopCode));
    case 2:
        std::fprintf(stderr, "burmalda-audio: capture ended: target-exit\n");
        return captureExitCodeForStop(stopCode);
    case 3: return failCapture("identity-lost", captureExitCodeForStop(stopCode));
    case 4: return failCapture("ambiguous-tree", captureExitCodeForStop(stopCode));
    case 5: return failCapture("stdout-broken-pipe", captureExitCodeForStop(stopCode));
    case 6: return failCapture("audio-error", captureExitCodeForStop(stopCode));
    case 7: return failCapture("audio-wait-failed", captureExitCodeForStop(stopCode));
    case 8: return failCapture("owner-changed", captureExitCodeForStop(stopCode));
    case 9: return failCapture("branch-changed", captureExitCodeForStop(stopCode));
    default: return failCapture("stopped", captureExitCodeForStop(stopCode));
    }
}

int runCaptureCommand(uint32_t mainPid, uint32_t targetPid, uint64_t serial, const std::string &appKey) {
    return runCaptureImpl(mainPid, targetPid, serial, appKey, false, std::string());
}

int runCaptureOwnerCommand(uint32_t mainPid, uint32_t targetPid, uint64_t serial, const std::string &appKey,
                           const std::string &hwndArg) {
    return runCaptureImpl(mainPid, targetPid, serial, appKey, true, hwndArg);
}

int runCaptureBranchCommand(uint32_t mainPid, uint32_t targetPid, uint64_t serial, const std::string &appKey,
                            uint32_t anchorPid, uint64_t anchorSerial, const std::string &anchorAppKey,
                            const std::string &hwndArg) {
    return runCaptureImpl(mainPid, targetPid, serial, appKey, false, hwndArg, true, anchorPid,
                          anchorSerial, anchorAppKey);
}

} // namespace bma
