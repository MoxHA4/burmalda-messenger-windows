#include "win_window.h"

#include "policy.h"
#include "win_discovery.h"

namespace bma {

bool windowOwnedBy(HWND hwnd, uint32_t pid) {
    if (!hwnd || !IsWindow(hwnd)) return false;
    DWORD owner = 0;
    const DWORD tid = GetWindowThreadProcessId(hwnd, &owner);
    return tid != 0 && owner != 0 && owner == pid;
}

bool resolveWindowOwner(DWORD mainPid, const std::string &hwndArg, const SelfIdentity &self,
                        ProcessRecord *out, std::string *reason) {
    auto fail = [&](const char *code) {
        if (reason) *reason = code;
        return false;
    };
    if (!out) return fail("invalid-argument");
    uint64_t raw = 0;
    if (!parseHwndArg(hwndArg, &raw)) return fail("invalid-hwnd");
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(raw));
    if (!IsWindow(hwnd)) return fail("window-not-found");
    DWORD ownerPid = 0;
    const DWORD tid = GetWindowThreadProcessId(hwnd, &ownerPid);
    if (tid == 0 || ownerPid == 0 || ownerPid <= 4) return fail("window-owner-unavailable");
    if (ownerPid == mainPid || ownerPid == self.pid) return fail("owner-not-eligible");

    ProcessTable table;
    std::string err;
    if (!fillTreeCheckTable(mainPid, ownerPid, self, &table, &err)) return fail(err.c_str());
    PolicyContext ctx;
    ctx.mainPid = mainPid;
    ctx.helperPid = self.pid;
    ctx.windowsDir = self.windowsDir;
    const OwnerCheck check = verifyWindowOwner(ownerPid, table, ctx);
    if (!check.ok) return fail(check.reason.c_str());
    if (!windowOwnedBy(hwnd, ownerPid)) return fail("owner-changed");
    *out = check.record;
    if (reason) reason->clear();
    return true;
}

namespace {
bool branchChainEqual(const std::vector<ProcessRecord> &a, const std::vector<ProcessRecord> &b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (a[i].pid != b[i].pid || a[i].serial != b[i].serial || a[i].appKey != b[i].appKey) return false;
    }
    return true;
}
} // namespace

bool resolveWindowBranch(DWORD mainPid, const std::string &hwndArg, const SelfIdentity &self,
                         ProcessRecord *anchorOut, ProcessRecord *targetOut, std::string *reason) {
    auto fail = [&](const std::string &code) {
        if (reason) *reason = code;
        return false;
    };
    if (!anchorOut || !targetOut) return fail("invalid-argument");
    uint64_t rawHwnd = 0;
    if (!parseHwndArg(hwndArg, &rawHwnd)) return fail("invalid-hwnd");
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(rawHwnd));
    if (!IsWindow(hwnd)) return fail("window-not-found");
    DWORD anchorPid = 0;
    const DWORD tid = GetWindowThreadProcessId(hwnd, &anchorPid);
    if (tid == 0 || anchorPid == 0 || anchorPid <= 4) return fail("window-owner-unavailable");
    if (anchorPid == mainPid || anchorPid == self.pid) return fail("owner-not-eligible");
    if (!windowOwnedBy(hwnd, anchorPid)) return fail("owner-changed");

    PolicyContext ctx;
    ctx.mainPid = mainPid;
    ctx.helperPid = self.pid;
    ctx.windowsDir = self.windowsDir;

    std::vector<uint32_t> rawA;
    std::string err;
    if (!enumeratePlayingRenderPids(&rawA, &err)) return fail("discovery-failed:" + err);
    ProcessTable tableA;
    if (!fillBranchTable(mainPid, anchorPid, rawA, self, &tableA, &err)) return fail(err);
    const BranchCheck checkA = resolveWindowBranch(anchorPid, rawA, tableA, ctx);
    if (!checkA.ok) return fail(checkA.reason);
    if (!windowOwnedBy(hwnd, anchorPid)) return fail("owner-changed");

    // Fresh snapshot + fresh session enumeration pins lineage/identity across two
    // independent observations; any drift fails closed.
    std::vector<uint32_t> rawB;
    if (!enumeratePlayingRenderPids(&rawB, &err)) return fail("discovery-failed:" + err);
    ProcessTable tableB;
    if (!fillBranchTable(mainPid, anchorPid, rawB, self, &tableB, &err)) return fail(err);
    const BranchCheck checkB = resolveWindowBranch(anchorPid, rawB, tableB, ctx);
    if (!checkB.ok) return fail(checkB.reason);
    if (checkA.anchor.pid != checkB.anchor.pid || checkA.anchor.serial != checkB.anchor.serial ||
        checkA.anchor.appKey != checkB.anchor.appKey) {
        return fail("anchor-identity-mismatch");
    }
    if (checkA.target.pid != checkB.target.pid || checkA.target.serial != checkB.target.serial ||
        checkA.target.appKey != checkB.target.appKey) {
        return fail("target-identity-mismatch");
    }
    if (!branchChainEqual(checkA.chain, checkB.chain)) return fail("branch-lineage-changed");
    if (!windowOwnedBy(hwnd, anchorPid)) return fail("owner-changed");

    *anchorOut = checkB.anchor;
    *targetOut = checkB.target;
    if (reason) reason->clear();
    return true;
}

} // namespace bma
