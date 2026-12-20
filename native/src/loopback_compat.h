// Missing Windows SDK process-loopback declarations for mingw-w64 13.0.0.
// Types and values are copied from the Windows SDK header
// <audioclientactivationparams.h> (NTDDI_WIN10_FE, minimum client build 20348;
// minimum server build 20348).
#pragma once

#include <windows.h>
#include <objbase.h>
#include <propidl.h>
#include <mmdeviceapi.h>

#define VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK L"VAD\\Process_Loopback"

typedef enum PROCESS_LOOPBACK_MODE {
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0,
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE = 1
} PROCESS_LOOPBACK_MODE;

typedef struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
    DWORD TargetProcessId;
    PROCESS_LOOPBACK_MODE ProcessLoopbackMode;
} AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS;

typedef enum AUDIOCLIENT_ACTIVATION_TYPE {
    AUDIOCLIENT_ACTIVATION_TYPE_DEFAULT = 0,
    AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1
} AUDIOCLIENT_ACTIVATION_TYPE;

typedef struct AUDIOCLIENT_ACTIVATION_PARAMS {
    AUDIOCLIENT_ACTIVATION_TYPE ActivationType;
    union {
        AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    } DUMMYUNIONNAME;
} AUDIOCLIENT_ACTIVATION_PARAMS;

static_assert(sizeof(PROCESS_LOOPBACK_MODE) == 4, "PROCESS_LOOPBACK_MODE must be a 4-byte enum");
static_assert(sizeof(AUDIOCLIENT_ACTIVATION_TYPE) == 4, "AUDIOCLIENT_ACTIVATION_TYPE must be a 4-byte enum");
static_assert(sizeof(AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS) == 8, "AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS layout");
static_assert(sizeof(AUDIOCLIENT_ACTIVATION_PARAMS) == 12, "AUDIOCLIENT_ACTIVATION_PARAMS layout");
static_assert(offsetof(AUDIOCLIENT_ACTIVATION_PARAMS, ActivationType) == 0, "ActivationType offset");
static_assert(offsetof(AUDIOCLIENT_ACTIVATION_PARAMS, ProcessLoopbackParams) == 4, "ProcessLoopbackParams offset");
static_assert(offsetof(AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, TargetProcessId) == 0, "TargetProcessId offset");
static_assert(offsetof(AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, ProcessLoopbackMode) == 4, "ProcessLoopbackMode offset");

// winerror.h in mingw-w64 13 omits E_ILLEGAL_METHOD_CALL (0x8000000E).
constexpr HRESULT kEIllegalMethodCall = static_cast<HRESULT>(0x8000000E);

// Declared in the Windows SDK's mmdeviceapi.h; mingw-w64 13's mmdeviceapi.h omits
// the prototype but its libmmdevapi.a does export the symbol (verified with nm).
extern "C" HRESULT WINAPI ActivateAudioInterfaceAsync(
    LPCWSTR deviceInterfacePath,
    REFIID riid,
    PROPVARIANT *activationParams,
    IActivateAudioInterfaceCompletionHandler *completionHandler,
    IActivateAudioInterfaceAsyncOperation **activationOperation);

// Simple owning COM pointer (WRL is not shipped by mingw-w64).
template <typename T>
class ComPtr {
public:
    ComPtr() = default;
    ComPtr(const ComPtr &) = delete;
    ComPtr &operator=(const ComPtr &) = delete;
    ~ComPtr() { Reset(); }

    void Reset() {
        if (p_) {
            p_->Release();
            p_ = nullptr;
        }
    }
    T **put() {
        Reset();
        return &p_;
    }
    T *get() const { return p_; }
    T *operator->() const { return p_; }
    explicit operator bool() const { return p_ != nullptr; }
    void Attach(T *p) {
        Reset();
        p_ = p;
    }

private:
    T *p_ = nullptr;
};
