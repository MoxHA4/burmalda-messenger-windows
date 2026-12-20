#include "win_discovery.h"

#include <audioclient.h>
#include <audiopolicy.h>
#include <mmdeviceapi.h>

#include <algorithm>

#include "loopback_compat.h"

namespace bma {

bool enumeratePlayingRenderPids(std::vector<uint32_t> *pids, std::string *err) {
    auto fail = [&](const char *code) {
        if (err) *err = code;
        return false;
    };
    if (!pids) return fail("invalid-argument");
    pids->clear();

    ComPtr<IMMDeviceEnumerator> enumerator;
    HRESULT hr = CoCreateInstance(CLSID_MMDeviceEnumerator, nullptr, CLSCTX_ALL, IID_IMMDeviceEnumerator,
                                  reinterpret_cast<void **>(enumerator.put()));
    if (FAILED(hr)) return fail("enumerator-failed");

    ComPtr<IMMDeviceCollection> endpoints;
    hr = enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, endpoints.put());
    if (FAILED(hr)) return fail("endpoint-enum-failed");

    UINT endpointCount = 0;
    hr = endpoints->GetCount(&endpointCount);
    if (FAILED(hr)) return fail("endpoint-count-failed");

    std::vector<uint32_t> found;
    for (UINT i = 0; i < endpointCount; ++i) {
        ComPtr<IMMDevice> device;
        hr = endpoints->Item(i, device.put());
        if (FAILED(hr)) return fail("endpoint-item-failed");

        ComPtr<IAudioSessionManager2> manager;
        hr = device->Activate(IID_IAudioSessionManager2, CLSCTX_ALL, nullptr,
                              reinterpret_cast<void **>(manager.put()));
        if (FAILED(hr)) return fail("session-manager-failed");

        ComPtr<IAudioSessionEnumerator> sessions;
        hr = manager->GetSessionEnumerator(sessions.put());
        if (FAILED(hr)) return fail("session-enumerator-failed");

        int sessionCount = 0;
        hr = sessions->GetCount(&sessionCount);
        if (FAILED(hr) || sessionCount < 0) return fail("session-count-failed");

        for (int j = 0; j < sessionCount; ++j) {
            ComPtr<IAudioSessionControl> control;
            hr = sessions->GetSession(j, control.put());
            if (FAILED(hr)) return fail("session-item-failed");

            ComPtr<IAudioSessionControl2> control2;
            if (FAILED(control->QueryInterface(IID_IAudioSessionControl2,
                                               reinterpret_cast<void **>(control2.put())))) {
                continue; // unidentified session -> skip
            }

            // Only an exact S_FALSE proves this is not a system-sounds session.
            const HRESULT sysHr = control2->IsSystemSoundsSession();
            if (sysHr != S_FALSE) continue;

            // "Currently playing" render sessions only.
            AudioSessionState state = AudioSessionStateExpired;
            if (FAILED(control->GetState(&state))) continue;
            if (state != AudioSessionStateActive) continue;

            // Only an exact S_OK with a single non-zero PID is accepted (S_FALSE means the
            // session is not associated with a process; other HRESULTs are failures).
            DWORD pid = 0;
            const HRESULT pidHr = control2->GetProcessId(&pid);
            if (pidHr != S_OK || pid == 0) continue;

            found.push_back(static_cast<uint32_t>(pid));
        }
    }

    std::sort(found.begin(), found.end());
    found.erase(std::unique(found.begin(), found.end()), found.end());
    *pids = std::move(found);
    if (err) err->clear();
    return true;
}

DiscoveryOutcome discoverPlayback(DWORD mainPid, const SelfIdentity &self) {
    DiscoveryOutcome out;
    std::vector<uint32_t> raw;
    if (!enumeratePlayingRenderPids(&raw, &out.error)) {
        out.ok = false;
        return out;
    }

    ProcessTable table;
    std::string tableErr;
    if (!fillDiscoveryTable(mainPid, raw, self, &table, &tableErr)) {
        out.ok = false;
        out.error = tableErr;
        return out;
    }

    PolicyContext ctx;
    ctx.mainPid = mainPid;
    ctx.helperPid = self.pid;
    ctx.windowsDir = self.windowsDir;

    PolicyResult result = selectPlaybackCandidates(raw, table, ctx);
    out.ok = result.ok;
    out.error = result.error;
    out.candidates = std::move(result.candidates);
    return out;
}

} // namespace bma
