// Host-native (Linux) red/green tests for the portable Burmalda audio policy.
// They do not exercise Windows WASAPI; they pin the exact filtering/collapse/tree/
// verification contract that the Windows layer feeds with process facts.
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <string>
#include <unordered_set>
#include <vector>

#include "../src/policy.h"
#include "../src/sha256.h"

namespace {

using namespace bma;

int g_checks = 0;
int g_failures = 0;

void check(bool cond, const std::string &what) {
    ++g_checks;
    if (!cond) {
        std::fprintf(stderr, "FAIL: %s\n", what.c_str());
        ++g_failures;
    } else {
        std::printf("ok: %s\n", what.c_str());
    }
}

constexpr uint32_t kMain = 500;
constexpr uint32_t kHelper = 900;
constexpr uint32_t kLauncher = 200;

void addProcess(ProcessTable &t, uint32_t pid, uint32_t ppid, const std::string &app,
                const std::string &normalizedPath, bool identityKnown = true, bool sameUser = true,
                bool sameSession = true, bool addRecord = true, bool addParent = true) {
    if (addParent) t.parent[pid] = ppid;
    if (!addRecord) return;
    ProcessRecord r;
    r.pid = pid;
    r.serial = 133170000000000000ULL + pid;
    r.app = app;
    r.normalizedPath = normalizedPath;
    r.appKey = sha256Hex(normalizedPath);
    r.identityKnown = identityKnown;
    r.sameUser = sameUser;
    r.sameSession = sameSession;
    t.records[pid] = r;
}

struct Fixture {
    ProcessTable table;
    PolicyContext ctx;
    std::vector<uint32_t> raw;
};

Fixture makeFixture() {
    Fixture f;
    f.ctx.mainPid = kMain;
    f.ctx.helperPid = kHelper;
    f.ctx.windowsDir = "c:\\windows\\";

    // Own tree anchors: Burmalda main, helper, their ancestors and children.
    addProcess(f.table, kMain, kLauncher, "electron.exe", "c:\\apps\\burmalda\\electron.exe");
    addProcess(f.table, kHelper, kMain, "burmalda-audio.exe", "c:\\apps\\burmalda\\resources\\burmalda-audio.exe");
    addProcess(f.table, kLauncher, 0, "explorer.exe", "c:\\windows\\explorer.exe");
    addProcess(f.table, 700, kMain, "electron.exe", "c:\\apps\\burmalda\\electron.exe");
    addProcess(f.table, 701, kHelper, "helperchild.exe", "c:\\apps\\helper\\helperchild.exe");

    addProcess(f.table, 300, kLauncher, "shellparent.exe", "c:\\apps\\shell\\shellparent.exe");

    // 1000 playing Player.exe with same-exe playing child 1012 -> collapse into 1000.
    addProcess(f.table, 1000, 300, "Player.exe", "c:\\apps\\player\\player.exe");
    addProcess(f.table, 1012, 1000, "Player.exe", "c:\\apps\\player\\player.exe");

    // Sibling Player.exe (playing, different branch) and a child under a NON-playing
    // same-exe ancestor 1100: 1014 must stay, 1100 must never be promoted.
    addProcess(f.table, 1013, kLauncher, "Player.exe", "c:\\apps\\player\\player.exe");
    addProcess(f.table, 1100, kLauncher, "Player.exe", "c:\\apps\\player\\player.exe");
    addProcess(f.table, 1014, 1100, "Player.exe", "c:\\apps\\player\\player.exe");

    // Filtered classes.
    addProcess(f.table, 1015, kLauncher, "syspath.exe", "c:\\windows\\system32\\syspath.exe");
    addProcess(f.table, 1016, kLauncher, "RuntimeBroker.exe", "c:\\program files\\windowsapps\\runtimebroker.exe");
    addProcess(f.table, 1017, kLauncher, "Narrator.exe", "c:\\program files\\narrator\\narrator.exe");
    addProcess(f.table, 1018, kLauncher, "diffuser.exe", "c:\\apps\\diff\\diffuser.exe", true, false, true);
    addProcess(f.table, 1019, kLauncher, "diffsession.exe", "c:\\apps\\diffsession\\diffsession.exe", true, true, false);
    addProcess(f.table, 1020, kLauncher, "unid.exe", "c:\\apps\\unid\\unid.exe", false, true, true);
    f.table.parent[1021] = kLauncher; // no record -> unidentified
    addProcess(f.table, 1022, kLauncher, "orphan.exe", "c:\\apps\\orphan\\orphan.exe", true, true, true, true, false);

    // Ambiguous trees: forbidden descendant 1025 / unidentified descendant 1027.
    addProcess(f.table, 1024, kLauncher, "goodtree.exe", "c:\\apps\\goodtree\\goodtree.exe");
    addProcess(f.table, 1025, 1024, "svchost.exe", "c:\\windows\\system32\\svchost.exe");
    addProcess(f.table, 1026, kLauncher, "goodtree2.exe", "c:\\apps\\goodtree2\\goodtree2.exe");
    f.table.parent[1027] = 1026;

    // Valid app names with JSON-hostile and non-ASCII basenames.
    addProcess(f.table, 1030, kLauncher, "Tone\"Quoted\t.exe", "c:\\apps\\weird\\tone.exe");
    addProcess(f.table, 1032, kLauncher, "ToneПлеер.exe", "c:\\apps\\unicode\\toneплеер.exe");

    f.raw = {1000, 1012, 1013, 1014, 1015, 1016, 1017, 1018, 1019, 1020, 1021,
             1022, 1024, 1026, 1030, 1032, 700, 701, 200, 500, 900,
             1000, 1012, 4, 999999};
    return f;
}

std::vector<uint32_t> candidatePids(const PolicyResult &r) {
    std::vector<uint32_t> pids;
    for (const ProcessRecord &rec : r.candidates) pids.push_back(rec.pid);
    return pids;
}

std::string pidsToString(const std::vector<uint32_t> &pids) {
    std::string s = "[";
    for (size_t i = 0; i < pids.size(); ++i) {
        if (i) s += ",";
        s += std::to_string(pids[i]);
    }
    return s + "]";
}

void testSha256() {
    check(sha256Hex("") == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", "sha256 empty");
    check(sha256Hex("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "sha256 abc");
    check(sha256Hex("The quick brown fox jumps over the lazy dog") ==
              "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592",
          "sha256 fox");
    std::string million(1000000, 'a');
    check(sha256Hex(million) == "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
          "sha256 one million a");
    check(sha256Hex("c:\\apps\\player\\player.exe") ==
              "8df0545f229ec2f0e77fbcfabca46e55c40bc06e322eec7cf64541328732fe33",
          "sha256 normalized player path");
    check(sha256Hex("c:\\apps\\öä app\\tone player.exe") ==
              "eb2e7edf04c9a55b3bca06ebade7291dcdeba39aa175aae176d3c57ec62c1296",
          "sha256 normalized utf-8 path");
    check(isValidAppKey(sha256Hex("x")), "appKey is 64 lower hex");
}

void testHelpers() {
    check(baseNameFromPath("C:\\Program Files\\App\\Player.exe") == "Player.exe", "basename backslash path");
    check(baseNameFromPath("C:/Program Files/App/Player.exe") == "Player.exe", "basename slash path");
    check(baseNameFromPath("Player.exe") == "Player.exe", "basename bare");
    check(baseNameFromPath("") == "", "basename empty");

    check(isForbiddenAppName("RuntimeBroker.exe"), "RuntimeBroker forbidden");
    check(isForbiddenAppName("SVCHOST.EXE"), "svchost forbidden case-insensitive");
    check(isForbiddenAppName("msedgewebview2.exe"), "WebView2 host forbidden");
    check(isForbiddenAppName("electron.exe"), "generic electron host forbidden");
    check(isForbiddenAppName("Narrator.exe"), "Narrator forbidden");
    check(isForbiddenAppName("SpeechRuntime.exe"), "SpeechRuntime forbidden");
    check(isForbiddenAppName("explorer.exe"), "explorer forbidden");
    check(isForbiddenAppName("ApplicationFrameHost.exe"), "ApplicationFrameHost forbidden");
    check(!isForbiddenAppName("Player.exe"), "Player allowed");
    check(!isForbiddenAppName("chrome.exe"), "chrome allowed");
    check(!isForbiddenAppName("msedge.exe"), "msedge allowed");
    check(!isForbiddenAppName("Discord.exe"), "Discord allowed");

    check(isUnderWindowsDir("c:\\windows\\system32\\x.exe", "c:\\windows\\"), "under windows dir");
    check(isUnderWindowsDir("c:\\windows\\system32\\x.exe", "c:\\windows"), "under windows dir no trailing slash");
    check(!isUnderWindowsDir("c:\\windows.old\\x.exe", "c:\\windows\\"), "windows.old not under windows");
    check(!isUnderWindowsDir("c:\\apps\\x.exe", "c:\\windows\\"), "apps not under windows");
    check(isUnderWindowsDir("c:\\apps\\x.exe", ""), "empty windows dir fails closed");

    check(isValidAppKey(std::string(64, 'a')), "appkey 64 a");
    check(!isValidAppKey(std::string(64, 'A')), "appkey uppercase rejected");
    check(!isValidAppKey(std::string(63, 'a')), "appkey short rejected");
    check(!isValidAppKey(std::string(65, 'a')), "appkey long rejected");
    check(!isValidAppKey(std::string(64, 'g')), "appkey non-hex rejected");

    uint32_t pid = 0;
    check(parsePidArg("1234", &pid) && pid == 1234, "parse pid");
    check(parsePidArg("4294967295", &pid) && pid == 4294967295u, "parse max pid");
    check(!parsePidArg("0", &pid), "reject pid 0");
    check(!parsePidArg("04", &pid), "reject leading zero pid");
    check(!parsePidArg("4294967296", &pid), "reject pid overflow");
    check(!parsePidArg("-1", &pid), "reject negative pid");
    check(!parsePidArg(" 12", &pid), "reject whitespace pid");
    check(!parsePidArg("12x", &pid), "reject trailing pid");

    uint64_t serial = 0;
    check(parseSerialArg("133170000000000000", &serial) && serial == 133170000000000000ull, "parse serial");
    check(parseSerialArg("18446744073709551615", &serial) && serial == 18446744073709551615ull, "parse max serial");
    check(!parseSerialArg("18446744073709551616", &serial), "reject serial overflow");
    check(!parseSerialArg("0", &serial), "reject serial 0");
    check(!parseSerialArg("0123", &serial), "reject leading zero serial");
    check(!parseSerialArg("", &serial), "reject empty serial");
}

void testDiscoveryPolicy() {
    Fixture f = makeFixture();
    PolicyResult r = selectPlaybackCandidates(f.raw, f.table, f.ctx);
    check(r.ok, "discovery ok with valid anchor");
    std::vector<uint32_t> got = candidatePids(r);
    std::vector<uint32_t> want = {1000, 1013, 1014, 1030, 1032};
    check(got == want, "discovery exact eligible/collapsed set: got=" + pidsToString(got));

    std::unordered_set<uint32_t> pids(got.begin(), got.end());
    check(!pids.count(1012), "same-exe playing child 1012 collapsed into playing parent 1000");
    check(pids.count(1000), "playing parent 1000 kept");
    check(!pids.count(1100), "non-playing same-exe ancestor 1100 not promoted/listed");
    check(pids.count(1014), "playing child 1014 under non-playing ancestor kept");
    check(pids.count(1013), "same-exe sibling branch 1013 kept");
    check(!pids.count(1007), "absent pid ignored");
    check(!pids.count(700) && !pids.count(701), "own main/helper descendants excluded");
    check(!pids.count(200) && !pids.count(500) && !pids.count(900), "own ancestors/anchors excluded");
    check(!pids.count(1015), "system-dir exe excluded");
    check(!pids.count(1016), "generic shared host excluded");
    check(!pids.count(1017), "narrator excluded");
    check(!pids.count(1018), "different user excluded");
    check(!pids.count(1019), "different session excluded");
    check(!pids.count(1020), "unidentified identity excluded");
    check(!pids.count(1021), "missing record excluded");
    check(!pids.count(1022), "missing snapshot parent excluded");
    check(!pids.count(1024), "candidate with forbidden descendant excluded");
    check(!pids.count(1026), "candidate with unidentified descendant excluded");
    check(!pids.count(4), "system pid 4 excluded");
    check(!pids.count(999999), "unknown pid excluded");

    // 1013 and 1014 share exe path with 1000 but are not descendants of 1000.
    for (const ProcessRecord &rec : r.candidates) {
        check(rec.appKey.size() == 64, "candidate appKey 64 chars");
    }

    PolicyResult again = selectPlaybackCandidates(f.raw, f.table, f.ctx);
    check(again.ok && candidatePids(again) == got, "discovery deterministic");
    PolicyResult empty = selectPlaybackCandidates({}, f.table, f.ctx);
    check(empty.ok && empty.candidates.empty(), "empty raw list -> ok + []");

    // Every excluded class individually, with only that PID raw, to prove each filter bites.
    auto single = [&](uint32_t pid) {
        PolicyResult s = selectPlaybackCandidates({pid}, f.table, f.ctx);
        return s.ok && s.candidates.empty();
    };
    check(single(1015), "single system-dir pid filtered");
    check(single(1016), "single generic-host pid filtered");
    check(single(1017), "single narrator pid filtered");
    check(single(1018), "single other-user pid filtered");
    check(single(1019), "single other-session pid filtered");
    check(single(1020), "single unidentified pid filtered");
    check(single(1021), "single missing-record pid filtered");
    check(single(1022), "single missing-parent pid filtered");
    check(single(1024), "single ambiguous-tree pid filtered");
    check(single(700), "single own descendant pid filtered");
    check(single(kMain), "main pid filtered");
    check(single(kHelper), "helper pid filtered");
    check(single(kLauncher), "own ancestor pid filtered");

    // If only the same-exe child is playing, it stays the target; the non-playing parent
    // is never promoted/listed (capture then targets the actually-playing child).
    {
        PolicyResult rChild = selectPlaybackCandidates({1012}, f.table, f.ctx);
        check(rChild.ok && candidatePids(rChild) == std::vector<uint32_t>({1012}),
              "playing same-exe child kept when ancestor is not playing (no promotion)");
    }

    // Same-exe collapse only applies to an ancestor that is itself a playing candidate.
    ProcessTable t2 = f.table;
    // Make 1100 playing too: then 1014 collapses into 1100.
    std::vector<uint32_t> raw2 = {1100, 1014};
    PolicyResult r2 = selectPlaybackCandidates(raw2, t2, f.ctx);
    check(r2.ok && candidatePids(r2) == std::vector<uint32_t>({1100}), "playing same-exe ancestor absorbs child");

    // Different-exe playing child stays selectable; the parent is excluded because its
    // process tree contains a different executable (INCLUDE_TARGET_PROCESS_TREE).
    addProcess(t2, 1200, kLauncher, "Other.exe", "c:\\apps\\other\\other.exe");
    addProcess(t2, 1201, 1200, "Player.exe", "c:\\apps\\player\\player.exe");
    PolicyResult r3 = selectPlaybackCandidates({1200, 1201}, t2, f.ctx);
    check(r3.ok && candidatePids(r3) == std::vector<uint32_t>({1201}),
          "different-exe playing child kept, parent with foreign child excluded");
}

void testAnchors() {
    Fixture f = makeFixture();

    {
        ProcessTable t = f.table;
        t.parent.erase(kMain);
        t.records.erase(kMain);
        PolicyResult r = selectPlaybackCandidates(f.raw, t, f.ctx);
        check(!r.ok && r.error == "main-not-in-snapshot", "anchor: main missing -> discovery failure");
    }
    {
        ProcessTable t = f.table;
        t.records[kMain].identityKnown = false;
        PolicyResult r = selectPlaybackCandidates(f.raw, t, f.ctx);
        check(!r.ok && r.error == "main-unidentified", "anchor: main unidentified");
    }
    {
        ProcessTable t = f.table;
        t.records[kMain].sameUser = false;
        PolicyResult r = selectPlaybackCandidates(f.raw, t, f.ctx);
        check(!r.ok && r.error == "main-different-user", "anchor: main different user");
    }
    {
        ProcessTable t = f.table;
        t.records[kMain].sameSession = false;
        PolicyResult r = selectPlaybackCandidates(f.raw, t, f.ctx);
        check(!r.ok && r.error == "main-different-session", "anchor: main different session");
    }
    {
        ProcessTable t = f.table;
        t.parent.erase(kHelper);
        PolicyResult r = selectPlaybackCandidates(f.raw, t, f.ctx);
        check(!r.ok && r.error == "helper-not-in-snapshot", "anchor: helper missing");
    }
    {
        ProcessTable t = f.table;
        t.records.erase(kHelper);
        PolicyResult r = selectPlaybackCandidates(f.raw, t, f.ctx);
        check(!r.ok && r.error == "helper-unidentified", "anchor: helper record missing");
    }
    {
        PolicyContext c = f.ctx;
        c.windowsDir = "";
        PolicyResult r = selectPlaybackCandidates(f.raw, f.table, c);
        check(!r.ok && r.error == "invalid-windows-dir", "anchor: empty windows dir");
    }
    {
        PolicyContext c = f.ctx;
        c.mainPid = c.helperPid;
        PolicyResult r = selectPlaybackCandidates(f.raw, f.table, c);
        check(!r.ok && r.error == "invalid-helper-pid", "anchor: main == helper");
    }
    {
        PolicyContext c = f.ctx;
        c.mainPid = 0;
        PolicyResult r = selectPlaybackCandidates(f.raw, f.table, c);
        check(!r.ok && r.error == "invalid-main-pid", "anchor: main pid 0");
    }
    {
        PolicyContext c = f.ctx;
        c.mainPid = 4;
        PolicyResult r = selectPlaybackCandidates(f.raw, f.table, c);
        check(!r.ok && r.error == "invalid-main-pid", "anchor: main pid 4");
    }
}

void testTreeChecks() {
    Fixture f = makeFixture();
    {
        TreeCheck tc = checkTreeForForbiddenDescendant(f.table, 1000, f.ctx);
        check(tc.ok, "tree: allowed same-exe child is fine");
    }
    {
        TreeCheck tc = checkTreeForForbiddenDescendant(f.table, 1024, f.ctx);
        check(!tc.ok && tc.forbiddenPid == 1025 && tc.reason == "system",
              "tree: system-dir descendant forbidden (got " + tc.reason + ")");
    }
    {
        TreeCheck tc = checkTreeForForbiddenDescendant(f.table, 1026, f.ctx);
        check(!tc.ok && tc.forbiddenPid == 1027 && tc.reason == "unidentified",
              "tree: unidentified descendant forbidden");
    }
    {
        TreeCheck tc = checkTreeForForbiddenDescendant(f.table, 999999, f.ctx);
        check(!tc.ok && tc.reason == "target-not-in-snapshot", "tree: target absent -> fail closed");
    }
    for (int mode = 0; mode < 4; ++mode) {
        Fixture c = makeFixture();
        if (mode == 0) c.table.records[1012].sameUser = false;
        if (mode == 1) c.table.records[1012].sameSession = false;
        if (mode == 2) c.table.records[1012].identityKnown = false;
        if (mode == 3) c.table.records.erase(1012);
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        const char *want = mode <= 1 ? "user-or-session" : "unidentified";
        check(!tc.ok && tc.forbiddenPid == 1012 && tc.reason == want,
              std::string("tree: child rejected mode=") + std::to_string(mode));
    }
    {
        Fixture c = makeFixture();
        c.table.records[1012].normalizedPath = "c:\\windows\\temp\\x.exe";
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        check(!tc.ok && tc.forbiddenPid == 1012 && tc.reason == "system", "tree: descendant in Windows dir");
    }
    {
        Fixture c = makeFixture();
        c.table.records[1012].app = "RuntimeBroker.exe";
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        check(!tc.ok && tc.forbiddenPid == 1012 && tc.reason == "forbidden-app",
              "tree: generic shared host descendant forbidden");
    }
    {
        // A descendant observed exiting between snapshot and probe is skipped, not
        // treated as an unidentifiable live process.
        Fixture c = makeFixture();
        c.table.records.erase(1012);
        c.table.exited.insert(1012);
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        check(tc.ok, "tree: exited same-exe child is skipped, not forbidden");
        PolicyResult r = selectPlaybackCandidates({1000}, c.table, c.ctx);
        check(r.ok && candidatePids(r) == std::vector<uint32_t>({1000}),
              "discovery: target with exited same-exe child still selectable");
    }
    {
        // Traversal continues through an exited intermediate to a live grandchild; a
        // missing record for the live grandchild is still forbidden.
        Fixture c = makeFixture();
        addProcess(c.table, 1500, 1000, "Player.exe", "c:\\apps\\player\\player.exe");
        addProcess(c.table, 1501, 1500, "Player.exe", "c:\\apps\\player\\player.exe", true, true, true, false);
        c.table.records.erase(1500);
        c.table.exited.insert(1500);
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        check(!tc.ok && tc.forbiddenPid == 1501 && tc.reason == "unidentified",
              "tree: missing live grandchild behind exited intermediate still forbidden");
    }
    {
        // Target 1200 is an ancestor of Burmalda main/helper -> descendants are own tree.
        ProcessTable t;
        PolicyContext c;
        c.mainPid = kMain;
        c.helperPid = kHelper;
        c.windowsDir = "c:\\windows\\";
        addProcess(t, 1200, kLauncher, "goodlauncher.exe", "c:\\apps\\gl\\gl.exe");
        addProcess(t, kMain, 1200, "goodmain.exe", "c:\\apps\\gm\\gm.exe");
        addProcess(t, kHelper, kMain, "burmalda-audio.exe", "c:\\apps\\bma\\bma.exe");
        addProcess(t, kLauncher, 0, "shell.exe", "c:\\apps\\shell\\shell.exe");
        TreeCheck tc = checkTreeForForbiddenDescendant(t, 1200, c);
        check(!tc.ok && tc.forbiddenPid == kMain && tc.reason == "own-tree",
              "tree: own-tree descendant forbidden");
    }
    {
        // A normal different-app child (not currently playing) would still be captured by
        // INCLUDE_TARGET_PROCESS_TREE, so the tree must be rejected even though the child
        // itself passes every other eligibility check.
        Fixture c = makeFixture();
        addProcess(c.table, 1400, 1000, "OtherApp.exe", "c:\\apps\\other\\otherapp.exe");
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        check(!tc.ok && tc.forbiddenPid == 1400 && tc.reason == "different-app",
              "tree: different-app descendant forbidden");
        PolicyResult r = selectPlaybackCandidates({1000}, c.table, c.ctx);
        check(r.ok && r.candidates.empty(),
              "discovery: target with inactive different-app descendant excluded");
    }
    {
        // Same child while playing stays an independent source; the parent tree that
        // would include the child is still excluded.
        Fixture c = makeFixture();
        addProcess(c.table, 1400, 1000, "OtherApp.exe", "c:\\apps\\other\\otherapp.exe");
        PolicyResult r = selectPlaybackCandidates({1000, 1400}, c.table, c.ctx);
        bool has1000 = false;
        bool has1400 = false;
        for (const ProcessRecord &rec : r.candidates) {
            if (rec.pid == 1000) has1000 = true;
            if (rec.pid == 1400) has1400 = true;
        }
        check(r.ok && !has1000 && has1400,
              "discovery: active different-app child selectable, parent excluded");
    }
    {
        // Missing appKey on a descendant cannot prove same-executable membership.
        Fixture c = makeFixture();
        c.table.records[1012].appKey.clear();
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        check(!tc.ok && tc.forbiddenPid == 1012 && tc.reason == "different-app",
              "tree: descendant with missing appKey forbidden");
    }
    {
        // Runtime tree checks must identify the target itself; a missing or empty
        // target record is ambiguous and fails closed.
        Fixture c = makeFixture();
        c.table.records.erase(1000);
        TreeCheck tc = checkTreeForForbiddenDescendant(c.table, 1000, c.ctx);
        check(!tc.ok && tc.reason == "target-unidentified",
              "tree: missing target record fails closed");
        Fixture d = makeFixture();
        d.table.records[1000].appKey.clear();
        TreeCheck td = checkTreeForForbiddenDescendant(d.table, 1000, d.ctx);
        check(!td.ok && td.reason == "target-unidentified",
              "tree: target with missing appKey fails closed");
    }
}

void testVerifyCapture() {
    Fixture f = makeFixture();
    const ProcessRecord pinned = f.table.records.at(1000);

    {
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, pinned, f.raw, f.table, f.ctx);
        check(c.ok, "verify: valid target accepted");
    }
    {
        std::vector<uint32_t> raw;
        for (uint32_t p : f.raw) if (p != 1000) raw.push_back(p);
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, pinned, raw, f.table, f.ctx);
        check(!c.ok && c.reason == "target-not-eligible", "verify: target not in fresh enumeration");
    }
    {
        ProcessRecord childPinned = f.table.records.at(1012);
        CaptureCheck c = verifyCaptureTarget(1012, childPinned.serial, childPinned.appKey, childPinned,
                                             f.raw, f.table, f.ctx);
        check(!c.ok && c.reason == "target-not-eligible", "verify: collapsed child not accepted");
    }
    {
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial + 1, pinned.appKey, pinned, f.raw, f.table, f.ctx);
        check(!c.ok && c.reason == "pinned-identity-mismatch", "verify: wrong serial rejected");
    }
    {
        std::string otherKey(64, '0');
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, otherKey, pinned, f.raw, f.table, f.ctx);
        check(!c.ok && c.reason == "pinned-identity-mismatch", "verify: wrong appKey rejected");
    }
    {
        std::string upper = pinned.appKey;
        upper[0] = 'A';
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, upper, pinned, f.raw, f.table, f.ctx);
        check(!c.ok && c.reason == "invalid-appkey", "verify: malformed appKey rejected");
    }
    {
        ProcessRecord badPinned = pinned;
        badPinned.identityKnown = false;
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, badPinned, f.raw, f.table, f.ctx);
        check(!c.ok && c.reason == "pinned-identity-mismatch", "verify: unidentified pinned record rejected");
    }
    {
        // Fresh record for the same PID with different creation time (PID reuse/identity drift).
        Fixture g = makeFixture();
        g.table.records[1000].serial += 1;
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, pinned, g.raw, g.table, g.ctx);
        check(!c.ok && c.reason == "target-identity-mismatch", "verify: fresh serial mismatch rejected");
    }
    {
        // Fresh record with same serial but different path key.
        Fixture g = makeFixture();
        g.table.records[1000].appKey = std::string(64, 'b');
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, pinned, g.raw, g.table, g.ctx);
        check(!c.ok && c.reason == "target-identity-mismatch", "verify: fresh appKey mismatch rejected");
    }
    {
        Fixture g = makeFixture();
        g.table.parent.erase(kMain);
        g.table.records.erase(kMain);
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, pinned, g.raw, g.table, g.ctx);
        check(!c.ok && c.reason == "discovery-failed:main-not-in-snapshot", "verify: fresh discovery failure rejected");
    }
    {
        Fixture g = makeFixture();
        addProcess(g.table, 1040, 1000, "svchost.exe", "c:\\windows\\system32\\svchost.exe");
        g.raw.push_back(1040);
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, pinned, g.raw, g.table, g.ctx);
        check(!c.ok && c.reason == "target-not-eligible", "verify: target with new forbidden descendant refused");
    }
    {
        Fixture g = makeFixture();
        addProcess(g.table, 1041, 1000, "OtherApp.exe", "c:\\apps\\other\\otherapp.exe");
        CaptureCheck c = verifyCaptureTarget(1000, pinned.serial, pinned.appKey, pinned, g.raw, g.table, g.ctx);
        check(!c.ok && c.reason == "target-not-eligible",
              "verify: target with new different-app descendant refused");
    }
}

void testCaptureExitStatus() {
    check(captureExitCodeForStop(2) == 0,
          "capture exit: normal target-exit after streaming is clean 0");
    check(captureExitCodeForStop(1) == 4, "capture exit: parent-gone remains fail-closed 4");
    check(captureExitCodeForStop(3) == 4, "capture exit: identity-lost remains fail-closed 4");
    check(captureExitCodeForStop(4) == 4,
          "capture exit: ambiguous/forbidden tree remains fail-closed 4");
    check(captureExitCodeForStop(5) == 5, "capture exit: stdout broken pipe remains 5");
    check(captureExitCodeForStop(6) == 3, "capture exit: audio-error remains 3");
    check(captureExitCodeForStop(7) == 3, "capture exit: audio-wait failure remains 3");
    check(captureExitCodeForStop(8) == 4, "capture exit: window-owner loss fails closed 4");
    check(captureExitCodeForStop(0) != 0, "capture exit: unknown stop code fails closed");
    check(captureExitCodeForStop(99) != 0, "capture exit: invalid stop code fails closed");
}

void testJson() {
    check(formatListJson({}) == "[]", "json empty array");

    ProcessRecord r1;
    r1.pid = 7;
    r1.serial = 133170000000000001ull;
    r1.normalizedPath = "c:\\apps\\tone.exe";
    r1.appKey = sha256Hex(r1.normalizedPath);
    r1.app = "Tone\"A\\B\t.exe";
    r1.identityKnown = true;

    ProcessRecord r2;
    r2.pid = 8;
    r2.serial = 42;
    r2.normalizedPath = "c:\\apps\\плеер.exe";
    r2.appKey = sha256Hex(r2.normalizedPath);
    r2.app = "Плеер.exe";
    r2.identityKnown = true;

    std::vector<ProcessRecord> recs = {r1, r2};
    std::string got = formatListJson(recs);
    std::string want = "[{\"pid\":7,\"serial\":\"133170000000000001\",\"appKey\":\"" + r1.appKey +
                       "\",\"app\":\"Tone\\\"A\\\\B\\t.exe\"},{\"pid\":8,\"serial\":\"42\",\"appKey\":\"" +
                       r2.appKey + "\",\"app\":\"Плеер.exe\"}]";
    check(got == want, "json exact compact format/escaping/utf-8");
    check(got.find('\n') == std::string::npos && got.find('\r') == std::string::npos, "json has no newline");

    Fixture f = makeFixture();
    PolicyResult r = selectPlaybackCandidates(f.raw, f.table, f.ctx);
    std::string listed = formatListJson(r.candidates);
    check(listed.rfind("[{\"pid\":1000,\"serial\":\"133170000000001000\",\"appKey\":\"", 0) == 0,
          "json discovery starts with expected first object");
    size_t count = 0;
    size_t pos = 0;
    while ((pos = listed.find("\"pid\":", pos)) != std::string::npos) {
        ++count;
        pos += 6;
    }
    check(count == 5, "json discovery contains 5 objects");
    check(!listed.empty() && listed.back() == ']', "json discovery ends with ]");
}

void testWindowOwner() {
    Fixture f = makeFixture();
    {
        OwnerCheck o = verifyWindowOwner(1000, f.table, f.ctx);
        check(o.ok && o.record.pid == 1000 && o.record.app == "Player.exe",
              "owner: valid third-party window owner accepted");
    }
    {
        OwnerCheck o = verifyWindowOwner(1016, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-forbidden-app",
              "owner: shared host (RuntimeBroker) rejected");
    }
    {
        OwnerCheck o = verifyWindowOwner(700, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-own-tree",
              "owner: Burmalda descendant rejected");
    }
    {
        OwnerCheck o = verifyWindowOwner(1018, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-user-or-session",
              "owner: different user rejected");
    }
    {
        OwnerCheck o = verifyWindowOwner(1019, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-user-or-session",
              "owner: different session rejected");
    }
    {
        OwnerCheck o = verifyWindowOwner(1015, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-system",
              "owner: %SystemRoot% executable rejected");
    }
    {
        OwnerCheck o = verifyWindowOwner(1024, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-ambiguous-tree:system",
              "owner: forbidden descendant fails closed");
    }
    {
        OwnerCheck o = verifyWindowOwner(1021, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-unidentified",
              "owner: missing process record fails closed");
    }
    {
        Fixture g = makeFixture();
        addProcess(g.table, 1060, kLauncher, "film.exe", "c:\\apps\\film\\film.exe");
        addProcess(g.table, 1061, 1060, "other.exe", "c:\\apps\\other\\other.exe");
        OwnerCheck o = verifyWindowOwner(1060, g.table, g.ctx);
        check(!o.ok && o.reason == "owner-ambiguous-tree:different-app",
              "owner: different-app descendant fails closed");
    }
    {
        Fixture g = makeFixture();
        addProcess(g.table, 1062, kLauncher, "explorer.exe", "c:\\apps\\fake\\explorer.exe");
        OwnerCheck o = verifyWindowOwner(1062, g.table, g.ctx);
        check(!o.ok && o.reason == "owner-forbidden-app",
              "owner: forbidden basename rejected regardless of path");
    }
    {
        Fixture g = makeFixture();
        g.table.records.erase(kMain);
        OwnerCheck o = verifyWindowOwner(1000, g.table, g.ctx);
        check(!o.ok && o.reason == "main-unidentified",
              "owner: invalid Burmalda anchor fails closed");
    }
    {
        OwnerCheck o = verifyWindowOwner(kMain, f.table, f.ctx);
        check(!o.ok && o.reason == "invalid-owner", "owner: main PID itself rejected");
    }
    {
        OwnerCheck o = verifyWindowOwner(4, f.table, f.ctx);
        check(!o.ok && o.reason == "invalid-owner", "owner: system PID rejected");
    }
}

void testVerifyCaptureOwner() {
    Fixture f = makeFixture();
    const ProcessRecord pinned = f.table.records.at(1000);
    {
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, pinned.appKey, pinned, f.table, f.ctx);
        check(c.ok, "owner capture: verified live owner accepted without playing enumeration");
    }
    {
        ProcessRecord child = f.table.records.at(1012);
        CaptureCheck c = verifyCaptureOwnerTarget(1012, child.serial, child.appKey, child, f.table, f.ctx);
        check(c.ok, "owner capture: same-app child inside verified tree accepted");
    }
    {
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial + 1, pinned.appKey, pinned, f.table, f.ctx);
        check(!c.ok && c.reason == "pinned-identity-mismatch",
              "owner capture: wrong pinned serial rejected");
    }
    {
        std::string other(64, '0');
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, other, pinned, f.table, f.ctx);
        check(!c.ok && c.reason == "pinned-identity-mismatch",
              "owner capture: wrong pinned appKey rejected");
    }
    {
        Fixture g = makeFixture();
        g.table.records[1000].serial += 1;
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, pinned.appKey, pinned, g.table, g.ctx);
        check(!c.ok && c.reason == "target-identity-mismatch",
              "owner capture: fresh serial (PID reuse) rejected");
    }
    {
        Fixture g = makeFixture();
        g.table.records[1000].appKey = std::string(64, 'b');
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, pinned.appKey, pinned, g.table, g.ctx);
        check(!c.ok && c.reason == "target-identity-mismatch",
              "owner capture: fresh appKey mismatch rejected");
    }
    {
        Fixture g = makeFixture();
        g.table.records.erase(1000);
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, pinned.appKey, pinned, g.table, g.ctx);
        check(!c.ok && c.reason == "target-identity-mismatch",
              "owner capture: absent fresh target record rejected");
    }
    {
        Fixture g = makeFixture();
        addProcess(g.table, 1070, 1000, "svchost.exe", "c:\\windows\\system32\\svchost.exe");
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, pinned.appKey, pinned, g.table, g.ctx);
        check(!c.ok && c.reason == "owner-ambiguous-tree:system",
              "owner capture: late forbidden descendant fails closed");
    }
    {
        Fixture g = makeFixture();
        addProcess(g.table, 1071, 1000, "evil.exe", "c:\\apps\\evil\\evil.exe");
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, pinned.appKey, pinned, g.table, g.ctx);
        check(!c.ok && c.reason == "owner-ambiguous-tree:different-app",
              "owner capture: late different-app descendant fails closed");
    }
    {
        std::string upper = pinned.appKey;
        upper[0] = 'A';
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, upper, pinned, f.table, f.ctx);
        check(!c.ok && c.reason == "invalid-appkey", "owner capture: malformed appKey rejected");
    }
    {
        ProcessRecord forbiddenPinned = pinned;
        forbiddenPinned.app = "explorer.exe";
        CaptureCheck c = verifyCaptureOwnerTarget(1000, pinned.serial, pinned.appKey, forbiddenPinned, f.table, f.ctx);
        check(!c.ok && c.reason == "target-not-eligible", "owner capture: forbidden pinned app rejected");
    }
}

void testWindowBranch() {
    // Mixed Opera-like owner: legacy whole-root owner capture stays refused for
    // different-app descendant, while one verified same-executable strict descendant
    // with an actual admitted session qualifies as a narrow capture branch.
    Fixture f = makeFixture();
    addProcess(f.table, 1300, kLauncher, "opera.exe", "c:\\apps\\opera\\opera.exe");
    addProcess(f.table, 1301, 1300, "opera.exe", "c:\\apps\\opera\\opera.exe");
    addProcess(f.table, 1302, 1300, "opera_autoupdate.exe", "c:\\apps\\opera\\opera_autoupdate.exe");
    addProcess(f.table, 1304, kLauncher, "opera.exe", "c:\\apps\\opera\\opera.exe");
    addProcess(f.table, 1305, kLauncher, "opera.exe", "c:\\elsewhere\\opera.exe");
    addProcess(f.table, 1306, 1300, "opera.exe", "c:\\apps\\opera\\opera.exe");
    {
        OwnerCheck o = verifyWindowOwner(1300, f.table, f.ctx);
        check(!o.ok && o.reason == "owner-ambiguous-tree:different-app",
              "branch: legacy owner path still rejects mixed root");
    }
    {
        BranchCheck b = resolveWindowBranch(1300, {1301}, f.table, f.ctx);
        check(b.ok && b.anchor.pid == 1300 && b.target.pid == 1301 && b.chain.size() == 2 &&
                  b.chain.front().pid == 1300 && b.chain.back().pid == 1301,
              "branch: verified same-exe strict descendant qualifies");
    }
    {
        const ProcessRecord anchor = f.table.records.at(1300);
        const ProcessRecord target = f.table.records.at(1301);
        CaptureCheck c = verifyWindowBranchTarget(
            1300, anchor.serial, anchor.appKey, anchor,
            1301, target.serial, target.appKey, target, {1301}, f.table, f.ctx);
        check(c.ok, "branch: pinned target/anchor verified against fresh table+sessions");
    }
    {
        // Unrelated same basename and same-path sibling outside owner ancestry denied.
        BranchCheck base = resolveWindowBranch(1300, {1304}, f.table, f.ctx);
        check(!base.ok, "branch: same-path sibling outside owner ancestry denied");
        BranchCheck name = resolveWindowBranch(1300, {1305}, f.table, f.ctx);
        check(!name.ok, "branch: unrelated same basename outside owner ancestry denied");
    }
    {
        // No admitted active session -> denied.
        BranchCheck noSession = resolveWindowBranch(1300, {}, f.table, f.ctx);
        check(!noSession.ok, "branch: missing admitted active session denied");
        const ProcessRecord anchor = f.table.records.at(1300);
        const ProcessRecord target = f.table.records.at(1301);
        CaptureCheck c = verifyWindowBranchTarget(
            1300, anchor.serial, anchor.appKey, anchor,
            1301, target.serial, target.appKey, target, {}, f.table, f.ctx);
        check(!c.ok, "branch capture: missing admitted active session denied");
    }
    {
        // Two independent playing branches under the owner -> ambiguous, no duplicate.
        BranchCheck ambiguous = resolveWindowBranch(1300, {1301, 1306}, f.table, f.ctx);
        check(!ambiguous.ok && ambiguous.reason == "ambiguous-branch",
              "branch: two active branch candidates denied");
        const ProcessRecord anchor = f.table.records.at(1300);
        const ProcessRecord target = f.table.records.at(1301);
        CaptureCheck c = verifyWindowBranchTarget(
            1300, anchor.serial, anchor.appKey, anchor,
            1301, target.serial, target.appKey, target, {1301, 1306}, f.table, f.ctx);
        check(!c.ok, "branch capture: ambiguous active session denied");
    }
    {
        // Foreign descendant inside the candidate's own subtree denied by unchanged
        // targeted tree eligibility.
        Fixture g = makeFixture();
        addProcess(g.table, 1320, kLauncher, "opera.exe", "c:\\apps\\opera\\opera.exe");
        addProcess(g.table, 1321, 1320, "opera.exe", "c:\\apps\\opera\\opera.exe");
        addProcess(g.table, 1322, 1320, "opera_autoupdate.exe", "c:\\apps\\opera\\opera_autoupdate.exe");
        addProcess(g.table, 1323, 1321, "evil.exe", "c:\\apps\\evil\\evil.exe");
        BranchCheck b = resolveWindowBranch(1320, {1321}, g.table, g.ctx);
        check(!b.ok, "branch: foreign descendant in candidate subtree denied");
    }
    {
        // Stale/mismatched anchor or target identity denied.
        const ProcessRecord anchor = f.table.records.at(1300);
        const ProcessRecord target = f.table.records.at(1301);
        CaptureCheck c = verifyWindowBranchTarget(
            1300, anchor.serial + 1, anchor.appKey, anchor,
            1301, target.serial, target.appKey, target, {1301}, f.table, f.ctx);
        check(!c.ok, "branch capture: stale anchor serial denied");
        CaptureCheck c2 = verifyWindowBranchTarget(
            1300, anchor.serial, anchor.appKey, anchor,
            1301, target.serial + 1, target.appKey, target, {1301}, f.table, f.ctx);
        check(!c2.ok, "branch capture: stale target serial denied");
        ProcessRecord wrongAnchor = anchor;
        wrongAnchor.appKey = sha256Hex("c:\\apps\\other\\opera.exe");
        CaptureCheck c3 = verifyWindowBranchTarget(
            1300, anchor.serial, wrongAnchor.appKey, wrongAnchor,
            1301, target.serial, target.appKey, target, {1301}, f.table, f.ctx);
        check(!c3.ok, "branch capture: pinned appKey mismatch denied");
        Fixture fresh = f;
        fresh.table.records[1300].serial += 1;
        CaptureCheck c4 = verifyWindowBranchTarget(
            1300, anchor.serial, anchor.appKey, anchor,
            1301, target.serial, target.appKey, target, {1301}, fresh.table, fresh.ctx);
        check(!c4.ok, "branch capture: fresh anchor identity change denied");
    }
    {
        // Invalid birth order (parent younger than child) fails closed.
        Fixture h = makeFixture();
        addProcess(h.table, 1330, kLauncher, "opera.exe", "c:\\apps\\opera\\opera.exe");
        addProcess(h.table, 1331, 1330, "opera.exe", "c:\\apps\\opera\\opera.exe");
        addProcess(h.table, 1332, 1330, "opera_autoupdate.exe", "c:\\apps\\opera\\opera_autoupdate.exe");
        h.table.records[1331].serial = h.table.records[1330].serial - 10;
        BranchCheck b = resolveWindowBranch(1330, {1331}, h.table, h.ctx);
        check(!b.ok, "branch: invalid parent/child birth order denied");
    }
    {
        // Deeper lineage: intermediate parent reuse/birth-order violation denied.
        Fixture d = makeFixture();
        addProcess(d.table, 1400, kLauncher, "opera.exe", "c:\\apps\\opera\\opera.exe");
        addProcess(d.table, 1401, 1400, "opera.exe", "c:\\apps\\opera\\opera.exe");
        addProcess(d.table, 1402, 1401, "opera.exe", "c:\\apps\\opera\\opera.exe");
        addProcess(d.table, 1403, 1400, "opera_autoupdate.exe", "c:\\apps\\opera\\opera_autoupdate.exe");
        BranchCheck okDeep = resolveWindowBranch(1400, {1402}, d.table, d.ctx);
        check(okDeep.ok && okDeep.chain.size() == 3, "branch: verified multi-level same-exe lineage accepted");
        Fixture stale = d;
        stale.table.records[1401].serial = stale.table.records[1402].serial + 1;
        BranchCheck badDeep = resolveWindowBranch(1400, {1402}, stale.table, stale.ctx);
        check(!badDeep.ok, "branch: stale intermediate lineage birth order denied");
        Fixture broken = d;
        broken.table.parent[1402] = kLauncher;
        BranchCheck noLineage = resolveWindowBranch(1400, {1402}, broken.table, broken.ctx);
        check(!noLineage.ok, "branch: target outside anchor ancestry denied");
    }
    {
        // Clean root keeps existing whole-root behavior; branch path must refuse it.
        Fixture f2 = makeFixture();
        BranchCheck clean = resolveWindowBranch(1000, {1012}, f2.table, f2.ctx);
        check(!clean.ok && clean.reason == "owner-clean-root",
              "branch: clean root must use legacy owner path, branch refused");
        OwnerCheck still = verifyWindowOwner(1000, f2.table, f2.ctx);
        check(still.ok && still.record.pid == 1000, "branch: legacy clean-root owner check unchanged");
    }
    check(captureExitCodeForStop(9) == 4, "branch capture: lineage/anchor loss fails closed 4");
}

void testHwndAndOwnerJson() {
    uint64_t v = 0;
    check(parseHwndArg("12345", &v) && v == 12345, "hwnd arg: decimal accepted");
    check(parseHwndArg("18446744073709551615", &v) && v == 18446744073709551615ull,
          "hwnd arg: uint64 max accepted");
    for (const char *bad : {"", "0", "012", "0x10", "-1", "123abc", "18446744073709551616"}) {
        check(!parseHwndArg(bad, &v), std::string("hwnd arg rejected: ") + bad);
    }

    ProcessRecord r;
    r.pid = 7;
    r.serial = 133170000000000001ull;
    r.normalizedPath = "c:\\apps\\tone.exe";
    r.appKey = sha256Hex(r.normalizedPath);
    r.app = "Tone\"A\\B\t.exe";
    r.identityKnown = true;
    const std::string got = formatOwnerJson(r);
    const std::string want = "{\"pid\":7,\"serial\":\"133170000000000001\",\"appKey\":\"" + r.appKey +
                             "\",\"app\":\"Tone\\\"A\\\\B\\t.exe\"}";
    check(got == want, "json owner exact compact format/escaping");
    check(got.find('\n') == std::string::npos && got.find('\r') == std::string::npos,
          "json owner has no newline");
}

} // namespace

int main() {
    testSha256();
    testHelpers();
    testDiscoveryPolicy();
    testAnchors();
    testTreeChecks();
    testVerifyCapture();
    testCaptureExitStatus();
    testJson();
    testWindowOwner();
    testVerifyCaptureOwner();
    testWindowBranch();
    testHwndAndOwnerJson();

    if (g_failures) {
        std::fprintf(stderr, "POLICY_TEST_FAIL failures=%d checks=%d\n", g_failures, g_checks);
        return 1;
    }
    std::printf("POLICY_TEST_PASS checks=%d\n", g_checks);
    return 0;
}
