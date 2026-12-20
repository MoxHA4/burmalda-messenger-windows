#include "win_util.h"

#include "sha256.h"

#include <tlhelp32.h>

#include <algorithm>
#include <cstring>

namespace bma {
namespace {

bool getTokenUserSid(HANDLE token, std::vector<BYTE> *out) {
    if (!token || !out) return false;
    DWORD need = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &need);
    if (need == 0) return false;
    std::vector<BYTE> buf(need);
    if (!GetTokenInformation(token, TokenUser, buf.data(), need, &need)) return false;
    const TOKEN_USER *tu = reinterpret_cast<const TOKEN_USER *>(buf.data());
    if (!tu->User.Sid || !IsValidSid(tu->User.Sid)) return false;
    const DWORD len = GetLengthSid(tu->User.Sid);
    if (len == 0) return false;
    out->assign(reinterpret_cast<const BYTE *>(tu->User.Sid),
                reinterpret_cast<const BYTE *>(tu->User.Sid) + len);
    return true;
}

std::wstring normalizeWide(const std::wstring &input, bool trailingSlash) {
    if (input.empty()) return std::wstring();
    std::wstring p = input;
    // Unify extended-length prefixes so the same image always hashes identically.
    if (p.rfind(L"\\\\?\\UNC\\", 0) == 0) {
        p = L"\\\\" + p.substr(8);
    } else if (p.rfind(L"\\\\?\\", 0) == 0 || p.rfind(L"\\??\\", 0) == 0) {
        p = p.substr(4);
    }
    for (wchar_t &c : p) {
        if (c == L'/') c = L'\\';
    }
    // Expand 8.3 short names when the path currently exists; ignore failures.
    {
        std::vector<wchar_t> longBuf(32768);
        const DWORD n = GetLongPathNameW(p.c_str(), longBuf.data(), static_cast<DWORD>(longBuf.size()));
        if (n > 0 && n < longBuf.size()) p.assign(longBuf.data(), n);
    }
    std::wstring q;
    q.reserve(p.size());
    for (size_t i = 0; i < p.size(); ++i) {
        const wchar_t c = p[i];
        if (c == L'\\' && !q.empty() && q.back() == L'\\') {
            if (q.size() == 1 && i == 1) q.push_back(c); // preserve leading UNC double backslash
            continue;
        }
        q.push_back(c);
    }
    if (q.empty()) return std::wstring();
    const int need = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, q.data(), static_cast<int>(q.size()),
                                   nullptr, 0, nullptr, nullptr, 0);
    if (need <= 0) return std::wstring();
    std::wstring lower(static_cast<size_t>(need), L'\0');
    const int got = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, q.data(), static_cast<int>(q.size()),
                                  lower.data(), need, nullptr, nullptr, 0);
    if (got <= 0) return std::wstring();
    lower.resize(static_cast<size_t>(got));
    if (trailingSlash && lower.back() != L'\\') lower.push_back(L'\\');
    return lower;
}

} // namespace

std::string wideToUtf8(const std::wstring &w) {
    if (w.empty()) return std::string();
    const int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w.data(), static_cast<int>(w.size()),
                                      nullptr, 0, nullptr, nullptr);
    if (n <= 0) return std::string();
    std::string s(static_cast<size_t>(n), '\0');
    const int m = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, w.data(), static_cast<int>(w.size()),
                                      &s[0], n, nullptr, nullptr);
    if (m != n) return std::string();
    return s;
}

std::string normalizeWin32Path(const std::wstring &fullPath) {
    return wideToUtf8(normalizeWide(fullPath, false));
}

std::string normalizeWindowsDir(const std::wstring &dir) {
    return wideToUtf8(normalizeWide(dir, true));
}

std::string appKeyFromNormalizedPath(const std::string &normalizedUtf8) {
    return sha256Hex(normalizedUtf8);
}

uint64_t fileTimeToUint64(const FILETIME &ft) {
    return (static_cast<uint64_t>(ft.dwHighDateTime) << 32) | static_cast<uint64_t>(ft.dwLowDateTime);
}

bool queryProcessImagePath(HANDLE hProcess, std::wstring *outPath) {
    if (!hProcess || !outPath) return false;
    DWORD size = 1024;
    for (int attempt = 0; attempt < 8; ++attempt) {
        std::vector<wchar_t> buf(size);
        DWORD n = size;
        if (QueryFullProcessImageNameW(hProcess, 0, buf.data(), &n)) {
            if (n == 0 || n > buf.size()) return false;
            outPath->assign(buf.data(), n);
            return !outPath->empty();
        }
        const DWORD le = GetLastError();
        if (le == ERROR_INSUFFICIENT_BUFFER) {
            if (n > size && n <= 131072) {
                size = n;
            } else {
                size *= 2;
            }
            if (size > 131072) return false;
            continue;
        }
        return false;
    }
    return false;
}

bool initSelfIdentity(SelfIdentity *self, std::string *err) {
    auto fail = [&](const char *code) {
        if (err) *err = code;
        return false;
    };
    if (!self) return fail("self-null");
    *self = SelfIdentity{};
    self->pid = GetCurrentProcessId();
    DWORD sid = 0;
    if (!ProcessIdToSessionId(self->pid, &sid) || sid == 0) return fail("session-unavailable");
    self->sessionId = sid;

    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return fail("token-unavailable");
    const bool sidOk = getTokenUserSid(token, &self->userSid);
    CloseHandle(token);
    if (!sidOk) return fail("user-sid-unavailable");

    std::vector<wchar_t> wd(1024);
    UINT n = GetWindowsDirectoryW(wd.data(), static_cast<UINT>(wd.size()));
    if (n == 0) return fail("windows-dir-unavailable");
    if (n >= wd.size()) {
        wd.resize(static_cast<size_t>(n) + 1);
        n = GetWindowsDirectoryW(wd.data(), static_cast<UINT>(wd.size()));
        if (n == 0 || n >= wd.size()) return fail("windows-dir-unavailable");
    }
    self->windowsDir = normalizeWindowsDir(std::wstring(wd.data(), n));
    if (self->windowsDir.empty() || self->windowsDir.back() != '\\') return fail("windows-dir-unavailable");
    if (err) err->clear();
    return true;
}

bool gatherProcessRecord(HANDLE hProcess, DWORD pid, const SelfIdentity &self, ProcessRecord *rec) {
    if (!hProcess || !rec) return false;
    *rec = ProcessRecord{};
    rec->pid = pid;

    // Prefer the waitable handle state; fall back to exit code if SYNCHRONIZE is absent.
    const DWORD wait = WaitForSingleObject(hProcess, 0);
    if (wait == WAIT_OBJECT_0) return false;
    if (wait != WAIT_TIMEOUT) {
        DWORD code = 0;
        if (!GetExitCodeProcess(hProcess, &code) || code != STILL_ACTIVE) return false;
    }

    FILETIME creation{}, exitTime{}, kernelTime{}, userTime{};
    if (!GetProcessTimes(hProcess, &creation, &exitTime, &kernelTime, &userTime)) return false;
    rec->serial = fileTimeToUint64(creation);
    if (rec->serial == 0) return false;

    std::wstring fullPath;
    if (!queryProcessImagePath(hProcess, &fullPath)) return false;
    const size_t sep = fullPath.find_last_of(L"\\/");
    const std::wstring base = (sep == std::wstring::npos) ? fullPath : fullPath.substr(sep + 1);
    if (base.empty()) return false;
    rec->app = wideToUtf8(base);
    if (rec->app.empty()) return false;
    rec->normalizedPath = normalizeWin32Path(fullPath);
    if (rec->normalizedPath.empty()) return false;
    rec->appKey = appKeyFromNormalizedPath(rec->normalizedPath);
    if (!isValidAppKey(rec->appKey)) return false;

    DWORD sid = 0;
    if (!ProcessIdToSessionId(pid, &sid)) return false;
    rec->sameSession = (sid != 0 && sid == self.sessionId);

    bool userOk = false;
    HANDLE token = nullptr;
    if (OpenProcessToken(hProcess, TOKEN_QUERY, &token)) {
        std::vector<BYTE> sidBytes;
        if (getTokenUserSid(token, &sidBytes) && sidBytes.size() == self.userSid.size() &&
            !self.userSid.empty()) {
            userOk = EqualSid(reinterpret_cast<PSID>(const_cast<BYTE *>(self.userSid.data())),
                              reinterpret_cast<PSID>(sidBytes.data())) != FALSE;
        }
        CloseHandle(token);
    }
    rec->sameUser = userOk;
    rec->identityKnown = true;
    return true;
}

void populateProcessRecord(ProcessTable *table, DWORD pid, const SelfIdentity &self) {
    if (!table || pid == 0) return;
    if (table->records.find(pid) != table->records.end()) return;
    HANDLE h = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) {
        // ERROR_INVALID_PARAMETER: the process object is gone (exited after the snapshot).
        // Access denied / other failures stay "missing" -> reported as unidentified.
        if (GetLastError() == ERROR_INVALID_PARAMETER) table->exited.insert(pid);
        return;
    }
    ProcessRecord rec;
    const bool gathered = gatherProcessRecord(h, pid, self, &rec); // rec filled even if identityKnown=false
    if (!gathered && WaitForSingleObject(h, 0) == WAIT_OBJECT_0) {
        // Exited between the snapshot and this probe: absent from the live tree, not
        // an unidentifiable live descendant.
        table->exited.insert(pid);
        CloseHandle(h);
        return;
    }
    CloseHandle(h);
    table->records[pid] = rec;
}

void populateDescendantRecords(ProcessTable *table, DWORD rootPid, const SelfIdentity &self) {
    if (!table) return;
    const std::vector<uint32_t> desc = descendantsOf(*table, rootPid);
    for (uint32_t pid : desc) populateProcessRecord(table, pid, self);
}

bool createProcessTable(ProcessTable *table, std::string *err) {
    if (!table) return false;
    *table = ProcessTable{};
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) {
        if (err) *err = "snapshot-failed";
        return false;
    }
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            table->parent[pe.th32ProcessID] = pe.th32ParentProcessID;
        } while (Process32NextW(snap, &pe));
    } else {
        const DWORD le = GetLastError();
        if (le != ERROR_NO_MORE_FILES) {
            CloseHandle(snap);
            if (err) *err = "snapshot-enum-failed";
            return false;
        }
    }
    CloseHandle(snap);
    if (err) err->clear();
    return true;
}

bool fillDiscoveryTable(DWORD mainPid, const std::vector<uint32_t> &rawPids, const SelfIdentity &self,
                        ProcessTable *table, std::string *err) {
    if (!createProcessTable(table, err)) return false;
    populateProcessRecord(table, self.pid, self); // helper anchor
    populateProcessRecord(table, mainPid, self);  // Burmalda main anchor
    std::vector<uint32_t> descendants;
    for (uint32_t pid : rawPids) {
        populateProcessRecord(table, pid, self);
        const std::vector<uint32_t> d = descendantsOf(*table, pid);
        descendants.insert(descendants.end(), d.begin(), d.end());
    }
    for (uint32_t pid : descendants) populateProcessRecord(table, pid, self);
    return true;
}

bool fillTreeCheckTable(DWORD mainPid, DWORD targetPid, const SelfIdentity &self, ProcessTable *table,
                        std::string *err) {
    if (!createProcessTable(table, err)) return false;
    populateProcessRecord(table, self.pid, self);
    populateProcessRecord(table, mainPid, self);
    populateProcessRecord(table, targetPid, self);
    populateDescendantRecords(table, targetPid, self);
    return true;
}

bool fillBranchTable(DWORD mainPid, DWORD anchorPid, const std::vector<uint32_t> &rawPids,
                     const SelfIdentity &self, ProcessTable *table, std::string *err) {
    if (!createProcessTable(table, err)) return false;
    populateProcessRecord(table, self.pid, self);
    populateProcessRecord(table, mainPid, self);
    populateProcessRecord(table, anchorPid, self);
    populateDescendantRecords(table, anchorPid, self);
    std::vector<uint32_t> descendants;
    for (uint32_t pid : rawPids) {
        populateProcessRecord(table, pid, self);
        const std::vector<uint32_t> d = descendantsOf(*table, pid);
        descendants.insert(descendants.end(), d.begin(), d.end());
    }
    for (uint32_t pid : descendants) populateProcessRecord(table, pid, self);
    return true;
}

bool fillBranchCheckTable(DWORD mainPid, DWORD anchorPid, DWORD targetPid, const SelfIdentity &self,
                          ProcessTable *table, std::string *err) {
    if (!createProcessTable(table, err)) return false;
    populateProcessRecord(table, self.pid, self);
    populateProcessRecord(table, mainPid, self);
    for (uint32_t pid : ancestorsOf(*table, targetPid)) populateProcessRecord(table, pid, self);
    populateProcessRecord(table, anchorPid, self);
    populateProcessRecord(table, targetPid, self);
    populateDescendantRecords(table, targetPid, self);
    return true;
}

bool findParentProcessId(DWORD pid, DWORD *parentPid) {
    if (!parentPid) return false;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return false;
    PROCESSENTRY32W pe{};
    pe.dwSize = sizeof(pe);
    bool found = false;
    if (Process32FirstW(snap, &pe)) {
        do {
            if (pe.th32ProcessID == pid) {
                *parentPid = pe.th32ParentProcessID;
                found = true;
                break;
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    return found;
}

DWORD windowsBuildNumber() {
    wchar_t buf[64] = {};
    DWORD bytes = sizeof(buf);
    const LONG rc = RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
                                 L"CurrentBuildNumber", RRF_RT_REG_SZ, nullptr, buf, &bytes);
    if (rc != ERROR_SUCCESS) return 0;
    buf[63] = L'\0';
    return static_cast<DWORD>(wcstoul(buf, nullptr, 10));
}

bool processRunning(HANDLE hProcess) {
    if (!hProcess || hProcess == INVALID_HANDLE_VALUE) return false;
    return WaitForSingleObject(hProcess, 0) == WAIT_TIMEOUT;
}

bool getProcessCreationSerial(HANDLE hProcess, uint64_t *serial) {
    if (!hProcess || !serial) return false;
    FILETIME creation{}, exitTime{}, kernelTime{}, userTime{};
    if (!GetProcessTimes(hProcess, &creation, &exitTime, &kernelTime, &userTime)) return false;
    const uint64_t s = fileTimeToUint64(creation);
    if (s == 0) return false;
    *serial = s;
    return true;
}

bool writeAllToHandle(HANDLE h, const void *data, size_t len) {
    if (!h || h == INVALID_HANDLE_VALUE) return false;
    const uint8_t *p = static_cast<const uint8_t *>(data);
    size_t left = len;
    while (left > 0) {
        const DWORD chunk = static_cast<DWORD>(left > (1u << 20) ? (1u << 20) : left);
        DWORD written = 0;
        if (!WriteFile(h, p, chunk, &written, nullptr)) return false;
        if (written == 0) return false;
        p += written;
        left -= written;
    }
    return true;
}

} // namespace bma
