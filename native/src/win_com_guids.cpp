// Single translation unit that instantiates the Core Audio / COM GUID symbols used by
// the helper (mmdeviceapi, audiopolicy, audioclient). Keeping initguid.h here avoids
// duplicate definitions across the other translation units.
#include <windows.h>
#include <initguid.h>
#include <objbase.h>
#include <propidl.h>
#include <mmdeviceapi.h>
#include <audiopolicy.h>
#include <audioclient.h>
