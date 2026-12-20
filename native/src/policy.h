// Portable discovery/capture policy for the Burmalda Windows audio helper.
//
// No Windows headers here: the exact same policy code is compiled into the Windows
// helper and into Linux host tests (red/green). The Windows layer only gathers facts
// (process table, creation FILETIME, normalized image path, SHA-256 appKey, user SID,
// session, active render session PIDs) and performs WASAPI/process-loopback I/O.
#pragma once

#include <cstdint>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace bma {

struct ProcessRecord {
    uint32_t pid = 0;
    uint64_t serial = 0;         // process creation FILETIME (100 ns ticks since 1601, UTC)
    std::string app;             // executable basename without path (UTF-8, original case)
    std::string appKey;          // 64 lowercase hex = SHA256(normalized full path)
    std::string normalizedPath;  // normalized lowercase image path (UTF-8, backslashes)
    bool identityKnown = false;  // alive + image path/basename + creation time + session known
    bool sameUser = false;       // token user SID equals helper's user SID
    bool sameSession = false;    // same non-zero Windows session as helper
};

struct ProcessTable {
    // pid -> parent pid for every process in one Toolhelp snapshot.
    std::unordered_map<uint32_t, uint32_t> parent;
    // pid -> facts. Discovery fills raw playing PIDs, the anchors, and descendants of
    // raw PIDs. A missing record for a descendant means "unidentified" -> forbidden.
    std::unordered_map<uint32_t, ProcessRecord> records;
    // PIDs present in the snapshot whose process object no longer exists when probed
    // (OpenProcess -> ERROR_INVALID_PARAMETER). Treated as exited/absent, not as an
    // unidentifiable live descendant; traversal continues through them to their children.
    std::unordered_set<uint32_t> exited;
};

struct PolicyContext {
    uint32_t mainPid = 0;    // Burmalda Electron main PID (anchor whose own tree is never listed)
    uint32_t helperPid = 0;  // this helper's PID
    std::string windowsDir;  // normalized lowercase Windows dir with trailing backslash
};

struct PolicyResult {
    bool ok = true;
    std::string error; // stable code when ok == false (discovery failure)
    std::vector<ProcessRecord> candidates;
};

struct TreeCheck {
    bool ok = true;
    uint32_t forbiddenPid = 0;
    std::string reason;
};

struct CaptureCheck {
    bool ok = false;
    std::string reason;
};

struct OwnerCheck {
    bool ok = false;
    std::string reason;
    ProcessRecord record;
};

// Narrow alternate branch for window grants whose legacy whole-root owner check is
// refused specifically for a different-app descendant. The HWND owner remains the
// anchor identity; only the verified same-executable strict-descendant branch with an
// actual admitted active session may be captured.
struct BranchCheck {
    bool ok = false;
    std::string reason;
    ProcessRecord anchor;
    ProcessRecord target;
    std::vector<ProcessRecord> chain; // anchor -> ... -> target
};

// --- small helpers (pure) ---
std::string toLowerAscii(std::string s);
std::string baseNameFromPath(const std::string &path);
bool isForbiddenAppName(const std::string &app);
bool isUnderWindowsDir(const std::string &normalizedPath, const std::string &normalizedWindowsDir);
std::vector<uint32_t> descendantsOf(const ProcessTable &table, uint32_t root);
std::vector<uint32_t> ancestorsOf(const ProcessTable &table, uint32_t pid);
std::vector<uint32_t> collectOwnTree(const ProcessTable &table, const PolicyContext &ctx);

// --- discovery ---
// Selects currently playing, eligible render PIDs from raw active render session PIDs.
// Applies: own tree (main/helper + descendants + ancestors) exclusion, system path and
// forbidden-name filtering (system/generic shared hosts/narrator), same-user/session,
// unidentified rejection, forbidden/ambiguous descendant rejection, and same-executable
// child-session collapse into a *playing* ancestor (never promotes a non-playing ancestor).
// Returns ok=false (discovery failure) when the anchor context is invalid.
PolicyResult selectPlaybackCandidates(const std::vector<uint32_t> &rawPlayingPids,
                                      const ProcessTable &table,
                                      const PolicyContext &ctx);

// --- capture ---
// True only if no descendant of targetPid is forbidden (unidentified, other user/session,
// system path/name, generic shared host, narrator, own tree). Also fails closed when the
// target or anchors cannot be observed in the snapshot.
TreeCheck checkTreeForForbiddenDescendant(const ProcessTable &table, uint32_t targetPid,
                                          const PolicyContext &ctx);

// Verifies a capture request against a fresh enumeration and pinned facts.
CaptureCheck verifyCaptureTarget(uint32_t targetPid, uint64_t serial, const std::string &appKey,
                                 const ProcessRecord &pinned, const std::vector<uint32_t> &rawPids,
                                 const ProcessTable &freshTable, const PolicyContext &ctx);

// Verifies an application window owner PID (resolved from a trusted HWND by the
// Windows layer) against the current process table: valid Burmalda anchors, not in
// Burmalda's own tree, identified same-user/session process, not a forbidden shared/
// system host, outside %SystemRoot%, and a fully unambiguous same-app descendant tree.
OwnerCheck verifyWindowOwner(uint32_t ownerPid, const ProcessTable &table, const PolicyContext &ctx);

// Verifies a silent-start owner-tree capture request (no currently-playing enumeration
// required) against the pinned identity and a fresh process table. The target must be
// an eligible, identified, non-own-tree process with the exact serial + appKey and an
// unambiguous same-app descendant tree.
CaptureCheck verifyCaptureOwnerTarget(uint32_t targetPid, uint64_t serial, const std::string &appKey,
                                      const ProcessRecord &pinned, const ProcessTable &freshTable,
                                      const PolicyContext &ctx);

// Resolves the single narrow capture branch for a window anchor whose legacy owner
// check fails specifically with owner-ambiguous-tree:different-app. A branch target
// must be a currently-playing standard eligible candidate, a strict descendant of the
// anchor through a fully verified same-executable same-user/session lineage with strict
// parent-before-child creation times, and unambiguous (at most one candidate).
BranchCheck resolveWindowBranch(uint32_t anchorPid, const std::vector<uint32_t> &rawPlayingPids,
                                const ProcessTable &table, const PolicyContext &ctx);

// Verifies a pinned branch capture request: pinned anchor/target identity, fresh anchor
// still rejected specifically for different-app (never replaces a clean root), fresh
// single verified branch, unchanged full targeted eligibility, and returns the pinned
// anchor->target chain for polling revalidation.
CaptureCheck verifyWindowBranchTarget(uint32_t anchorPid, uint64_t anchorSerial, const std::string &anchorAppKey,
                                      const ProcessRecord &pinnedAnchor,
                                      uint32_t targetPid, uint64_t targetSerial, const std::string &targetAppKey,
                                      const ProcessRecord &pinnedTarget, const std::vector<uint32_t> &rawPids,
                                      const ProcessTable &freshTable, const PolicyContext &ctx,
                                      std::vector<ProcessRecord> *pinnedChain = nullptr);

// Revalidates branch lineage and selected target subtree against a fresh table during
// polling (no playing enumeration). Exact pinned chain comparison is done by the caller.
bool verifyBranchLineage(const ProcessTable &table, uint32_t anchorPid, uint64_t anchorSerial,
                         const std::string &anchorAppKey, uint32_t targetPid, uint64_t targetSerial,
                         const std::string &targetAppKey, const PolicyContext &ctx,
                         std::vector<ProcessRecord> *chain, std::string *reason);

// Exit status for a post-BMA1 capture loop stop reason. Only a normal target exit
// after streaming (stop code 2) is a clean 0; every other stop fails closed non-zero.
int captureExitCodeForStop(int stopCode);

// --- CLI helpers / output formatting ---
bool parsePidArg(const std::string &s, uint32_t *out);
bool parseSerialArg(const std::string &s, uint64_t *out);
bool parseHwndArg(const std::string &s, uint64_t *out);
bool isValidAppKey(const std::string &s);
std::string formatSerial(uint64_t serial);
// Compact UTF-8 JSON array, no trailing newline, fields in order pid,serial,appKey,app.
std::string formatListJson(const std::vector<ProcessRecord> &candidates);
// Compact UTF-8 JSON object with the same fields for a verified window owner.
std::string formatOwnerJson(const ProcessRecord &record);
// Compact UTF-8 JSON object {"anchor":{...},"target":{...}} for a verified branch.
std::string formatBranchJson(const ProcessRecord &anchor, const ProcessRecord &target);

bool validatePolicyContext(const ProcessTable &table, const PolicyContext &ctx, std::string *error);

} // namespace bma
