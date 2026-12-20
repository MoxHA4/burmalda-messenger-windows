// Portable discovery/capture policy for the Burmalda Windows audio helper.
// See policy.h for the contract. Pure C++17 (no Windows headers) so the exact same
// code runs in the Windows PE and in Linux host red/green tests.
#include "policy.h"

#include "sha256.h"

#include <algorithm>
#include <cstddef>
#include <unordered_set>

namespace bma {
namespace {

const std::unordered_set<std::string> &forbiddenAppNames() {
    // Executable basenames (lowercase) that are never selectable as an app playback
    // source: OS/system/shell components, generic shared hosts, script/tool hosts,
    // narrator/accessibility speech, and generic Electron/WebView2 runtime binaries.
    // Third-party packaged apps (their own exe name) remain eligible.
    static const std::unordered_set<std::string> kNames = {
        // Kernel / OS core / session infrastructure
        "system", "idle", "registry", "memcompression", "secure system",
        "smss.exe", "csrss.exe", "wininit.exe", "services.exe", "lsass.exe", "winlogon.exe",
        "fontdrvhost.exe", "dwm.exe", "logonui.exe", "userinit.exe", "consent.exe",
        // Shell / system UI hosts
        "explorer.exe", "sihost.exe", "taskhostw.exe", "taskhost.exe", "conhost.exe",
        "openconsole.exe", "ctfmon.exe", "systemsettings.exe", "taskmgr.exe",
        "shellexperiencehost.exe", "startmenuexperiencehost.exe", "searchhost.exe",
        "searchapp.exe", "searchui.exe", "lockapp.exe", "widgets.exe", "widgetservice.exe",
        "textinputhost.exe", "gamebar.exe", "gamebarftserver.exe", "xboxgamebar.exe",
        // Generic shared hosts / runtimes
        "svchost.exe", "dllhost.exe", "runtimebroker.exe", "applicationframehost.exe",
        "wwahost.exe", "webviewhost.exe", "backgroundtaskhost.exe",
        "msedgewebview2.exe", "electron.exe",
        // System services / tools
        "audiodg.exe", "spoolsv.exe", "wmiprvse.exe", "wmpnetwk.exe", "searchindexer.exe",
        "searchprotocolhost.exe", "searchfilterhost.exe", "msmpeng.exe", "nissrv.exe",
        "mpcmdrun.exe", "smartscreen.exe", "securityhealthservice.exe",
        "securityhealthsystray.exe", "wuauclt.exe", "usocoreworker.exe", "mousocoreworker.exe",
        "rundll32.exe", "regsvr32.exe", "msiexec.exe",
        // Scripting / generic tool hosts
        "cmd.exe", "powershell.exe", "pwsh.exe", "wscript.exe", "cscript.exe", "mshta.exe",
        // Narrator / speech / accessibility
        "narrator.exe", "speechruntime.exe", "speechux.exe", "sapisvr.exe", "voiceaccess.exe",
        "magnify.exe", "osk.exe",
    };
    return kNames;
}

bool parseDecimal(const std::string &s, uint64_t maxValue, uint64_t *out) {
    if (s.empty()) return false;
    if (s.size() > 1 && s[0] == '0') return false;
    uint64_t value = 0;
    for (char ch : s) {
        if (ch < '0' || ch > '9') return false;
        const uint64_t digit = static_cast<uint64_t>(ch - '0');
        if (value > (maxValue - digit) / 10) return false;
        value = value * 10 + digit;
    }
    *out = value;
    return true;
}

std::string jsonEscape(const std::string &s) {
    std::string out;
    out.reserve(s.size() + 8);
    static const char kHex[] = "0123456789abcdef";
    for (unsigned char c : s) {
        switch (c) {
        case '\\': out += "\\\\"; break;
        case '"': out += "\\\""; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                out += "\\u00";
                out.push_back(kHex[(c >> 4) & 0xf]);
                out.push_back(kHex[c & 0xf]);
            } else {
                out.push_back(static_cast<char>(c));
            }
        }
    }
    return out;
}

bool isSameExecutable(const ProcessTable &table, uint32_t pid, const std::string &appKey) {
    auto it = table.records.find(pid);
    return it != table.records.end() && it->second.appKey == appKey;
}

// Builds and verifies the exact anchor -> ... -> target lineage. Every member must be
// identified, same-user/session, same executable identity as the anchor, outside
// %SystemRoot%, not forbidden, not Burmalda's own tree, and strictly older than its
// child (real birth order; equality/PID-reuse/uncertainty fails closed).
bool buildBranchChain(const ProcessTable &table, uint32_t anchorPid, uint64_t anchorSerial,
                      const std::string &anchorAppKey, uint32_t targetPid, uint64_t targetSerial,
                      const std::string &targetAppKey, const PolicyContext &ctx,
                      std::vector<ProcessRecord> *outChain, std::string *outReason) {
    auto fail = [&](const char *reason) {
        if (outReason) *outReason = reason;
        return false;
    };
    if (!outChain) return fail("invalid-argument");
    outChain->clear();
    if (anchorPid <= 4 || targetPid <= 4 || anchorPid == targetPid || anchorSerial == 0 ||
        targetSerial == 0 || !isValidAppKey(anchorAppKey) || !isValidAppKey(targetAppKey)) {
        return fail("invalid-request");
    }
    if (anchorAppKey != targetAppKey) return fail("target-identity-mismatch");
    std::string err;
    if (!validatePolicyContext(table, ctx, &err)) return fail(err.c_str());
    if (table.parent.find(anchorPid) == table.parent.end() ||
        table.parent.find(targetPid) == table.parent.end()) {
        return fail("branch-lineage-invalid");
    }
    if (table.exited.count(anchorPid) != 0 || table.exited.count(targetPid) != 0) {
        return fail("branch-lineage-invalid");
    }
    auto ait = table.records.find(anchorPid);
    auto tit = table.records.find(targetPid);
    if (ait == table.records.end() || tit == table.records.end() ||
        ait->second.pid != anchorPid || tit->second.pid != targetPid ||
        !ait->second.identityKnown || !tit->second.identityKnown) {
        return fail("branch-lineage-invalid");
    }
    if (ait->second.serial != anchorSerial || ait->second.appKey != anchorAppKey) {
        return fail("anchor-identity-mismatch");
    }
    if (tit->second.serial != targetSerial || tit->second.appKey != targetAppKey) {
        return fail("target-identity-mismatch");
    }

    const std::vector<uint32_t> ownVec = collectOwnTree(table, ctx);
    const std::unordered_set<uint32_t> own(ownVec.begin(), ownVec.end());

    const std::vector<uint32_t> anc = ancestorsOf(table, targetPid);
    std::vector<uint32_t> rev; // target .. anchor
    rev.push_back(targetPid);
    bool foundAnchor = false;
    for (uint32_t a : anc) {
        rev.push_back(a);
        if (a == anchorPid) {
            foundAnchor = true;
            break;
        }
    }
    if (!foundAnchor || rev.size() < 2 || rev.back() != anchorPid) return fail("branch-lineage-invalid");
    std::reverse(rev.begin(), rev.end()); // anchor .. target
    std::vector<ProcessRecord> chain;
    for (uint32_t pid : rev) {
        if (pid <= 4 || own.count(pid) != 0) return fail("branch-lineage-invalid");
        if (table.exited.count(pid) != 0) return fail("branch-lineage-invalid");
        auto it = table.records.find(pid);
        if (it == table.records.end() || it->second.pid != pid || !it->second.identityKnown ||
            it->second.app.empty() || it->second.normalizedPath.empty() ||
            !isValidAppKey(it->second.appKey)) {
            return fail("branch-lineage-invalid");
        }
        const ProcessRecord &r = it->second;
        if (!r.sameUser || !r.sameSession) return fail("branch-lineage-invalid");
        if (r.appKey != anchorAppKey) return fail("branch-lineage-invalid");
        if (isForbiddenAppName(r.app) || isUnderWindowsDir(r.normalizedPath, ctx.windowsDir)) {
            return fail("branch-lineage-invalid");
        }
        chain.push_back(r);
    }
    if (chain.front().pid != anchorPid || chain.back().pid != targetPid) return fail("branch-lineage-invalid");
    for (size_t i = 0; i + 1 < chain.size(); ++i) {
        if (chain[i].serial >= chain[i + 1].serial) return fail("branch-lineage-invalid");
    }
    *outChain = chain;
    if (outReason) outReason->clear();
    return true;
}

} // namespace

std::string toLowerAscii(std::string s) {
    for (char &c : s) {
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    return s;
}

std::string baseNameFromPath(const std::string &path) {
    const size_t pos = path.find_last_of("\\/");
    return pos == std::string::npos ? path : path.substr(pos + 1);
}

bool isForbiddenAppName(const std::string &app) {
    return forbiddenAppNames().count(toLowerAscii(app)) != 0;
}

bool isUnderWindowsDir(const std::string &normalizedPath, const std::string &normalizedWindowsDir) {
    if (normalizedWindowsDir.empty()) return true; // fail closed: unknown system root
    std::string prefix = normalizedWindowsDir;
    if (prefix.back() != '\\') prefix.push_back('\\');
    return normalizedPath.size() >= prefix.size() && normalizedPath.compare(0, prefix.size(), prefix) == 0;
}

std::vector<uint32_t> descendantsOf(const ProcessTable &table, uint32_t root) {
    std::vector<uint32_t> out;
    if (root == 0) return out;
    std::unordered_map<uint32_t, std::vector<uint32_t>> children;
    for (const auto &kv : table.parent) {
        if (kv.first == kv.second) continue; // degenerate self-parent
        children[kv.second].push_back(kv.first);
    }
    std::unordered_set<uint32_t> visited;
    visited.insert(root);
    std::vector<uint32_t> queue;
    queue.push_back(root);
    for (size_t i = 0; i < queue.size(); ++i) {
        auto it = children.find(queue[i]);
        if (it == children.end()) continue;
        for (uint32_t child : it->second) {
            if (visited.insert(child).second) {
                out.push_back(child);
                queue.push_back(child);
            }
        }
    }
    std::sort(out.begin(), out.end());
    return out;
}

std::vector<uint32_t> ancestorsOf(const ProcessTable &table, uint32_t pid) {
    std::vector<uint32_t> out;
    std::unordered_set<uint32_t> visited;
    visited.insert(pid);
    uint32_t cur = pid;
    for (size_t depth = 0; depth < 4096; ++depth) {
        auto it = table.parent.find(cur);
        if (it == table.parent.end()) break;
        const uint32_t parent = it->second;
        if (parent == 0 || parent == 4) break;
        if (!visited.insert(parent).second) break;
        out.push_back(parent);
        cur = parent;
    }
    return out;
}

std::vector<uint32_t> collectOwnTree(const ProcessTable &table, const PolicyContext &ctx) {
    std::unordered_set<uint32_t> set;
    const uint32_t roots[2] = {ctx.mainPid, ctx.helperPid};
    for (uint32_t root : roots) {
        if (root == 0) continue;
        set.insert(root);
        for (uint32_t pid : descendantsOf(table, root)) set.insert(pid);
        for (uint32_t pid : ancestorsOf(table, root)) set.insert(pid);
    }
    std::vector<uint32_t> out(set.begin(), set.end());
    std::sort(out.begin(), out.end());
    return out;
}

bool validatePolicyContext(const ProcessTable &table, const PolicyContext &ctx, std::string *error) {
    auto fail = [&](const char *code) {
        if (error) *error = code;
        return false;
    };
    if (ctx.mainPid == 0 || ctx.mainPid <= 4) return fail("invalid-main-pid");
    if (ctx.helperPid == 0 || ctx.helperPid == ctx.mainPid) return fail("invalid-helper-pid");
    if (ctx.windowsDir.empty() || ctx.windowsDir.back() != '\\') return fail("invalid-windows-dir");
    if (table.parent.find(ctx.mainPid) == table.parent.end()) return fail("main-not-in-snapshot");
    if (table.parent.find(ctx.helperPid) == table.parent.end()) return fail("helper-not-in-snapshot");

    auto mit = table.records.find(ctx.mainPid);
    if (mit == table.records.end() || mit->second.pid != ctx.mainPid || !mit->second.identityKnown) {
        return fail("main-unidentified");
    }
    if (!mit->second.sameUser) return fail("main-different-user");
    if (!mit->second.sameSession) return fail("main-different-session");

    auto hit = table.records.find(ctx.helperPid);
    if (hit == table.records.end() || hit->second.pid != ctx.helperPid || !hit->second.identityKnown) {
        return fail("helper-unidentified");
    }
    if (!hit->second.sameUser) return fail("helper-different-user");
    if (!hit->second.sameSession) return fail("helper-different-session");
    if (error) error->clear();
    return true;
}

PolicyResult selectPlaybackCandidates(const std::vector<uint32_t> &rawPlayingPids,
                                      const ProcessTable &table, const PolicyContext &ctx) {
    PolicyResult res;
    std::string err;
    if (!validatePolicyContext(table, ctx, &err)) {
        res.ok = false;
        res.error = err;
        return res;
    }

    const std::vector<uint32_t> ownVec = collectOwnTree(table, ctx);
    const std::unordered_set<uint32_t> own(ownVec.begin(), ownVec.end());

    std::unordered_set<uint32_t> seenRaw;
    std::unordered_set<uint32_t> eligible;
    std::vector<ProcessRecord> eligibleRecords;
    for (uint32_t pid : rawPlayingPids) {
        if (!seenRaw.insert(pid).second) continue;
        if (pid <= 4) continue;
        if (own.count(pid) != 0) continue; // helper/main, their descendants and ancestors
        if (table.parent.find(pid) == table.parent.end()) continue; // unobservable/unidentified
        auto rit = table.records.find(pid);
        if (rit == table.records.end()) continue; // unidentified
        const ProcessRecord &rec = rit->second;
        if (rec.pid != pid || !rec.identityKnown) continue;
        if (!rec.sameUser || !rec.sameSession) continue;
        if (rec.app.empty() || rec.appKey.empty() || rec.normalizedPath.empty()) continue;
        if (isForbiddenAppName(rec.app)) continue;
        if (isUnderWindowsDir(rec.normalizedPath, ctx.windowsDir)) continue;
        eligible.insert(pid);
        eligibleRecords.push_back(rec);
    }

    for (const ProcessRecord &rec : eligibleRecords) {
        // Fail closed on ambiguous trees: every descendant must be fully identifiable,
        // same user/session, not system/generic-host/narrator, and not in our own tree.
        const TreeCheck tc = checkTreeForForbiddenDescendant(table, rec.pid, ctx);
        if (!tc.ok) continue;

        // Collapse a same-executable child session into a same-executable ancestor that
        // is itself a playing, eligible candidate. Never promote a non-playing ancestor:
        // only PIDs already in `eligible` can absorb a child.
        bool collapsedIntoPlayingAncestor = false;
        for (uint32_t anc : ancestorsOf(table, rec.pid)) {
            if (eligible.count(anc) != 0 && isSameExecutable(table, anc, rec.appKey)) {
                collapsedIntoPlayingAncestor = true;
                break;
            }
        }
        if (collapsedIntoPlayingAncestor) continue;
        res.candidates.push_back(rec);
    }

    std::sort(res.candidates.begin(), res.candidates.end(),
              [](const ProcessRecord &a, const ProcessRecord &b) { return a.pid < b.pid; });
    res.ok = true;
    return res;
}

TreeCheck checkTreeForForbiddenDescendant(const ProcessTable &table, uint32_t targetPid,
                                          const PolicyContext &ctx) {
    TreeCheck check;
    std::string err;
    if (!validatePolicyContext(table, ctx, &err)) {
        check.ok = false;
        check.reason = err;
        return check;
    }
    if (table.parent.find(targetPid) == table.parent.end()) {
        check.ok = false;
        check.reason = "target-not-in-snapshot";
        return check;
    }
    if (table.exited.count(targetPid) != 0) {
        check.ok = false;
        check.reason = "target-unidentified";
        return check;
    }
    auto targetIt = table.records.find(targetPid);
    if (targetIt == table.records.end() || targetIt->second.pid != targetPid ||
        !targetIt->second.identityKnown || targetIt->second.appKey.empty() ||
        !isValidAppKey(targetIt->second.appKey)) {
        check.ok = false;
        check.reason = "target-unidentified";
        return check;
    }
    const std::string targetAppKey = targetIt->second.appKey;
    const std::vector<uint32_t> ownVec = collectOwnTree(table, ctx);
    const std::unordered_set<uint32_t> own(ownVec.begin(), ownVec.end());
    const std::vector<uint32_t> desc = descendantsOf(table, targetPid);
    for (uint32_t pid : desc) {
        const char *reason = nullptr;
        if (pid <= 4) {
            reason = "system";
        } else if (table.exited.count(pid) != 0) {
            continue; // observed exiting between snapshot and probe; no longer a tree member
        } else {
            auto it = table.records.find(pid);
            if (it == table.records.end() || it->second.pid != pid || !it->second.identityKnown) {
                reason = "unidentified";
            } else {
                const ProcessRecord &r = it->second;
                if (!r.sameUser || !r.sameSession) {
                    reason = "user-or-session";
                } else if (isUnderWindowsDir(r.normalizedPath, ctx.windowsDir)) {
                    reason = "system";
                } else if (isForbiddenAppName(r.app)) {
                    reason = "forbidden-app";
                } else if (own.count(pid) != 0) {
                    reason = "own-tree";
                } else if (r.appKey != targetAppKey) {
                    // INCLUDE_TARGET_PROCESS_TREE would capture every descendant; a
                    // different (or missing) executable would widen authorization.
                    reason = "different-app";
                }
            }
        }
        if (reason) {
            check.ok = false;
            check.forbiddenPid = pid;
            check.reason = reason;
            return check;
        }
    }
    return check;
}

CaptureCheck verifyCaptureTarget(uint32_t targetPid, uint64_t serial, const std::string &appKey,
                                 const ProcessRecord &pinned, const std::vector<uint32_t> &rawPids,
                                 const ProcessTable &freshTable, const PolicyContext &ctx) {
    CaptureCheck out;
    if (!isValidAppKey(appKey) || targetPid <= 4 || serial == 0) {
        out.reason = !isValidAppKey(appKey) ? "invalid-appkey" : "invalid-request";
        return out;
    }
    if (pinned.pid != targetPid || !pinned.identityKnown || pinned.serial != serial ||
        pinned.appKey != appKey || pinned.app.empty()) {
        out.reason = "pinned-identity-mismatch";
        return out;
    }
    auto freshRec = freshTable.records.find(targetPid);
    if (freshRec == freshTable.records.end() || freshRec->second.pid != targetPid ||
        !freshRec->second.identityKnown || freshRec->second.serial != serial ||
        freshRec->second.appKey != appKey) {
        out.reason = "target-identity-mismatch";
        return out;
    }

    const PolicyResult fresh = selectPlaybackCandidates(rawPids, freshTable, ctx);
    if (!fresh.ok) {
        out.reason = "discovery-failed:" + fresh.error;
        return out;
    }
    bool found = false;
    for (const ProcessRecord &cand : fresh.candidates) {
        if (cand.pid != targetPid) continue;
        found = true;
        if (cand.serial != serial || cand.appKey != appKey) {
            out.reason = "target-identity-mismatch";
            return out;
        }
        break;
    }
    if (!found) {
        out.reason = "target-not-eligible";
        return out;
    }
    const TreeCheck tc = checkTreeForForbiddenDescendant(freshTable, targetPid, ctx);
    if (!tc.ok) {
        out.reason = "ambiguous-tree:" + tc.reason;
        return out;
    }
    out.ok = true;
    return out;
}

OwnerCheck verifyWindowOwner(uint32_t ownerPid, const ProcessTable &table, const PolicyContext &ctx) {
    OwnerCheck out;
    std::string err;
    if (!validatePolicyContext(table, ctx, &err)) {
        out.reason = err;
        return out;
    }
    if (ownerPid <= 4 || ownerPid == ctx.mainPid || ownerPid == ctx.helperPid) {
        out.reason = "invalid-owner";
        return out;
    }
    if (table.parent.find(ownerPid) == table.parent.end() || table.exited.count(ownerPid) != 0) {
        out.reason = "owner-unidentified";
        return out;
    }
    auto it = table.records.find(ownerPid);
    if (it == table.records.end() || it->second.pid != ownerPid || !it->second.identityKnown ||
        it->second.app.empty() || !isValidAppKey(it->second.appKey) || it->second.normalizedPath.empty()) {
        out.reason = "owner-unidentified";
        return out;
    }
    const ProcessRecord &rec = it->second;
    const std::vector<uint32_t> ownVec = collectOwnTree(table, ctx);
    if (std::find(ownVec.begin(), ownVec.end(), ownerPid) != ownVec.end()) {
        out.reason = "owner-own-tree";
        return out;
    }
    if (!rec.sameUser || !rec.sameSession) {
        out.reason = "owner-user-or-session";
        return out;
    }
    if (isForbiddenAppName(rec.app)) {
        out.reason = "owner-forbidden-app";
        return out;
    }
    if (isUnderWindowsDir(rec.normalizedPath, ctx.windowsDir)) {
        out.reason = "owner-system";
        return out;
    }
    const TreeCheck tc = checkTreeForForbiddenDescendant(table, ownerPid, ctx);
    if (!tc.ok) {
        out.reason = "owner-ambiguous-tree:" + tc.reason;
        return out;
    }
    out.ok = true;
    out.record = rec;
    return out;
}

CaptureCheck verifyCaptureOwnerTarget(uint32_t targetPid, uint64_t serial, const std::string &appKey,
                                      const ProcessRecord &pinned, const ProcessTable &freshTable,
                                      const PolicyContext &ctx) {
    CaptureCheck out;
    if (!isValidAppKey(appKey) || targetPid <= 4 || serial == 0) {
        out.reason = !isValidAppKey(appKey) ? "invalid-appkey" : "invalid-request";
        return out;
    }
    if (pinned.pid != targetPid || !pinned.identityKnown || pinned.serial != serial ||
        pinned.appKey != appKey || pinned.app.empty()) {
        out.reason = "pinned-identity-mismatch";
        return out;
    }
    if (!pinned.sameUser || !pinned.sameSession || isForbiddenAppName(pinned.app) ||
        isUnderWindowsDir(pinned.normalizedPath, ctx.windowsDir)) {
        out.reason = "target-not-eligible";
        return out;
    }
    auto freshRec = freshTable.records.find(targetPid);
    if (freshRec == freshTable.records.end() || freshRec->second.pid != targetPid ||
        !freshRec->second.identityKnown || freshRec->second.serial != serial ||
        freshRec->second.appKey != appKey) {
        out.reason = "target-identity-mismatch";
        return out;
    }
    const OwnerCheck owner = verifyWindowOwner(targetPid, freshTable, ctx);
    if (!owner.ok) {
        out.reason = owner.reason;
        return out;
    }
    out.ok = true;
    return out;
}

BranchCheck resolveWindowBranch(uint32_t anchorPid, const std::vector<uint32_t> &rawPlayingPids,
                                const ProcessTable &table, const PolicyContext &ctx) {
    BranchCheck out;
    std::string err;
    if (!validatePolicyContext(table, ctx, &err)) {
        out.reason = err;
        return out;
    }
    const OwnerCheck owner = verifyWindowOwner(anchorPid, table, ctx);
    if (owner.ok) {
        out.reason = "owner-clean-root"; // never replace the existing whole-root owner path
        return out;
    }
    if (owner.reason != "owner-ambiguous-tree:different-app") {
        out.reason = "owner-rejected";
        return out;
    }
    auto anchorIt = table.records.find(anchorPid);
    if (anchorIt == table.records.end() || !anchorIt->second.identityKnown) {
        out.reason = "owner-rejected";
        return out;
    }
    const ProcessRecord anchor = anchorIt->second;

    const PolicyResult standard = selectPlaybackCandidates(rawPlayingPids, table, ctx);
    if (!standard.ok) {
        out.reason = "discovery-failed";
        return out;
    }
    std::vector<BranchCheck> qualifying;
    for (const ProcessRecord &candidate : standard.candidates) {
        if (candidate.pid == anchorPid) continue;
        std::vector<ProcessRecord> chain;
        std::string why;
        if (!buildBranchChain(table, anchorPid, anchor.serial, anchor.appKey, candidate.pid,
                              candidate.serial, candidate.appKey, ctx, &chain, &why)) {
            continue;
        }
        BranchCheck one;
        one.ok = true;
        one.anchor = anchor;
        one.target = candidate;
        one.chain = std::move(chain);
        qualifying.push_back(std::move(one));
    }
    if (qualifying.empty()) {
        out.reason = "no-branch-candidate";
        return out;
    }
    if (qualifying.size() > 1) {
        out.reason = "ambiguous-branch";
        return out;
    }
    BranchCheck chosen = qualifying.front();
    chosen.ok = true;
    return chosen;
}

CaptureCheck verifyWindowBranchTarget(uint32_t anchorPid, uint64_t anchorSerial, const std::string &anchorAppKey,
                                      const ProcessRecord &pinnedAnchor,
                                      uint32_t targetPid, uint64_t targetSerial, const std::string &targetAppKey,
                                      const ProcessRecord &pinnedTarget, const std::vector<uint32_t> &rawPids,
                                      const ProcessTable &freshTable, const PolicyContext &ctx,
                                      std::vector<ProcessRecord> *pinnedChain) {
    CaptureCheck out;
    if (!isValidAppKey(anchorAppKey) || !isValidAppKey(targetAppKey)) {
        out.reason = "invalid-appkey";
        return out;
    }
    if (anchorPid <= 4 || targetPid <= 4 || anchorPid == targetPid || anchorSerial == 0 || targetSerial == 0) {
        out.reason = "invalid-request";
        return out;
    }
    if (anchorAppKey != targetAppKey) {
        out.reason = "target-identity-mismatch";
        return out;
    }
    if (pinnedAnchor.pid != anchorPid || !pinnedAnchor.identityKnown || pinnedAnchor.serial != anchorSerial ||
        pinnedAnchor.appKey != anchorAppKey || pinnedAnchor.app.empty() ||
        !pinnedAnchor.sameUser || !pinnedAnchor.sameSession ||
        isForbiddenAppName(pinnedAnchor.app) ||
        isUnderWindowsDir(pinnedAnchor.normalizedPath, ctx.windowsDir)) {
        out.reason = "pinned-identity-mismatch";
        return out;
    }
    if (pinnedTarget.pid != targetPid || !pinnedTarget.identityKnown || pinnedTarget.serial != targetSerial ||
        pinnedTarget.appKey != targetAppKey || pinnedTarget.app.empty() ||
        !pinnedTarget.sameUser || !pinnedTarget.sameSession ||
        isForbiddenAppName(pinnedTarget.app) ||
        isUnderWindowsDir(pinnedTarget.normalizedPath, ctx.windowsDir)) {
        out.reason = "pinned-identity-mismatch";
        return out;
    }

    std::vector<ProcessRecord> chain;
    std::string why;
    if (!buildBranchChain(freshTable, anchorPid, anchorSerial, anchorAppKey, targetPid, targetSerial,
                          targetAppKey, ctx, &chain, &why)) {
        out.reason = (why == "anchor-identity-mismatch" || why == "target-identity-mismatch")
                         ? why
                         : "branch-lineage-invalid";
        return out;
    }

    const OwnerCheck owner = verifyWindowOwner(anchorPid, freshTable, ctx);
    if (owner.ok) {
        out.reason = "owner-clean-root";
        return out;
    }
    if (owner.reason != "owner-ambiguous-tree:different-app") {
        out.reason = "owner-rejected";
        return out;
    }

    const BranchCheck branch = resolveWindowBranch(anchorPid, rawPids, freshTable, ctx);
    if (!branch.ok) {
        out.reason = branch.reason;
        return out;
    }
    if (branch.target.pid != targetPid || branch.target.serial != targetSerial ||
        branch.target.appKey != targetAppKey) {
        out.reason = "target-identity-mismatch";
        return out;
    }

    // Unchanged full targeted branch eligibility (fresh admitted session + pinned
    // identity + unambiguous target subtree) before any capture.
    const CaptureCheck targeted = verifyCaptureTarget(targetPid, targetSerial, targetAppKey, pinnedTarget,
                                                      rawPids, freshTable, ctx);
    if (!targeted.ok) {
        out.reason = targeted.reason;
        return out;
    }
    if (pinnedChain) *pinnedChain = chain;
    out.ok = true;
    return out;
}

bool verifyBranchLineage(const ProcessTable &table, uint32_t anchorPid, uint64_t anchorSerial,
                         const std::string &anchorAppKey, uint32_t targetPid, uint64_t targetSerial,
                         const std::string &targetAppKey, const PolicyContext &ctx,
                         std::vector<ProcessRecord> *chain, std::string *reason) {
    std::string why;
    std::vector<ProcessRecord> built;
    if (!buildBranchChain(table, anchorPid, anchorSerial, anchorAppKey, targetPid, targetSerial,
                          targetAppKey, ctx, &built, &why)) {
        if (reason) *reason = why;
        return false;
    }
    const TreeCheck tree = checkTreeForForbiddenDescendant(table, targetPid, ctx);
    if (!tree.ok) {
        if (reason) *reason = "branch-subtree-invalid:" + tree.reason;
        return false;
    }
    if (chain) *chain = std::move(built);
    if (reason) reason->clear();
    return true;
}

int captureExitCodeForStop(int stopCode) {
    switch (stopCode) {
    case 2: return 0; // normal target exit after BMA1 streaming
    case 5: return 5;
    case 6:
    case 7: return 3;
    case 1:
    case 3:
    case 4:
    case 8:
    case 9: return 4;
    default: return 1;
    }
}

bool parsePidArg(const std::string &s, uint32_t *out) {
    uint64_t v = 0;
    if (!out || !parseDecimal(s, 0xffffffffull, &v) || v == 0) return false;
    *out = static_cast<uint32_t>(v);
    return true;
}

bool parseSerialArg(const std::string &s, uint64_t *out) {
    uint64_t v = 0;
    if (!out || !parseDecimal(s, 0xffffffffffffffffull, &v) || v == 0) return false;
    *out = v;
    return true;
}

bool parseHwndArg(const std::string &s, uint64_t *out) {
    uint64_t v = 0;
    if (!out || !parseDecimal(s, 0xffffffffffffffffull, &v) || v == 0) return false;
    *out = v;
    return true;
}

bool isValidAppKey(const std::string &s) {
    if (s.size() != 64) return false;
    for (char c : s) {
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
    }
    return true;
}

std::string formatSerial(uint64_t serial) { return std::to_string(serial); }

std::string formatOwnerJson(const ProcessRecord &rec) {
    std::string out = "{\"pid\":";
    out += std::to_string(rec.pid);
    out += ",\"serial\":\"";
    out += formatSerial(rec.serial);
    out += "\",\"appKey\":\"";
    out += jsonEscape(rec.appKey);
    out += "\",\"app\":\"";
    out += jsonEscape(rec.app);
    out += "\"}";
    return out;
}

std::string formatBranchJson(const ProcessRecord &anchor, const ProcessRecord &target) {
    std::string out = "{\"anchor\":";
    out += formatOwnerJson(anchor);
    out += ",\"target\":";
    out += formatOwnerJson(target);
    out += "}";
    return out;
}

std::string formatListJson(const std::vector<ProcessRecord> &candidates) {
    std::string out = "[";
    bool first = true;
    for (const ProcessRecord &rec : candidates) {
        if (!first) out += ",";
        first = false;
        out += "{\"pid\":";
        out += std::to_string(rec.pid);
        out += ",\"serial\":\"";
        out += formatSerial(rec.serial);
        out += "\",\"appKey\":\"";
        out += jsonEscape(rec.appKey);
        out += "\",\"app\":\"";
        out += jsonEscape(rec.app);
        out += "\"}";
    }
    out += "]";
    return out;
}

} // namespace bma
