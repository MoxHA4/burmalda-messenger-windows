// Windows process fact gathering shared by discovery and capture.
#pragma once

#include <windows.h>

#include <cstdint>
#include <string>
#include <vector>

#include "policy.h"

namespace bma {

struct SelfIdentity {
    DWORD pid = 0;
    DWORD sessionId = 0;
    std::vector<BYTE> userSid;
    std::string windowsDir; // normalized lowercase UTF-8 with trailing backslash
};

bool initSelfIdentity(SelfIdentity *self, std::string *err);

std::string wideToUtf8(const std::wstring &w);
std::string normalizeWin32Path(const std::wstring &fullPath); // lowercase UTF-8, backslashes, long names
std::string normalizeWindowsDir(const std::wstring &dir);     // same + trailing backslash
std::string appKeyFromNormalizedPath(const std::string &normalizedUtf8);
uint64_t fileTimeToUint64(const FILETIME &ft);
bool queryProcessImagePath(HANDLE hProcess, std::wstring *outPath);

// Fills rec (identityKnown=true only when alive + serial + image path/basename + session
// were obtained). sameUser/sameSession are computed against self. Returns identityKnown.
bool gatherProcessRecord(HANDLE hProcess, DWORD pid, const SelfIdentity &self, ProcessRecord *rec);
// Opens pid with PROCESS_QUERY_LIMITED_INFORMATION; if open succeeds stores a record even
// when identityKnown is false (so policy treats it as unidentified). Missing = unspecified.
void populateProcessRecord(ProcessTable *table, DWORD pid, const SelfIdentity &self);
void populateDescendantRecords(ProcessTable *table, DWORD rootPid, const SelfIdentity &self);

bool createProcessTable(ProcessTable *table, std::string *err);
bool fillDiscoveryTable(DWORD mainPid, const std::vector<uint32_t> &rawPids, const SelfIdentity &self,
                        ProcessTable *table, std::string *err);
bool fillTreeCheckTable(DWORD mainPid, DWORD targetPid, const SelfIdentity &self, ProcessTable *table,
                        std::string *err);
// Table for narrow window-branch resolution/capture: main/helper anchors, window owner
// anchor, its full descendant tree, plus every raw playing PID tree.
bool fillBranchTable(DWORD mainPid, DWORD anchorPid, const std::vector<uint32_t> &rawPids,
                     const SelfIdentity &self, ProcessTable *table, std::string *err);
// Table for polling branch lineage: anchors, full target ancestor chain and target tree.
bool fillBranchCheckTable(DWORD mainPid, DWORD anchorPid, DWORD targetPid, const SelfIdentity &self,
                          ProcessTable *table, std::string *err);

bool findParentProcessId(DWORD pid, DWORD *parentPid);
DWORD windowsBuildNumber();

// True while process handle (opened with SYNCHRONIZE) has not been signaled.
bool processRunning(HANDLE hProcess);
bool getProcessCreationSerial(HANDLE hProcess, uint64_t *serial);
bool writeAllToHandle(HANDLE h, const void *data, size_t len);

} // namespace bma
