/* Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/* sdbox - Windows AppContainer launcher for the ScienceDiscovery runner.
 *
 * bwrap-shaped CLI:
 *   sdbox --profile NAME [--ro DIR]... [--rw DIR]... [--env K=V]... [--cwd DIR]
 *         [--no-network | --network none|open] [--timeout-ms N] [--probe]
 *         -- COMMAND [ARGS...]
 *
 * The launcher never runs the command itself: it creates a per-launch
 * AppContainer profile (the runner passes a unique NAME per execution; the
 * probe keeps its own fixed name), grants the container SID explicit ACEs only
 * on the requested roots, starts the command with
 * PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES inside a kill-on-close Job
 * Object, waits for it, and on exit revokes the ACEs this launch added and
 * deletes the profile it created. Nothing a launch granted survives it.
 *
 * Build: zig cc -target x86_64-windows-gnu sdbox.c -o sdbox.exe -luserenv -ladvapi32 -lshell32
 */
#define UNICODE
#define _UNICODE
#undef _WIN32_WINNT
#undef NTDDI_VERSION
#define _WIN32_WINNT 0x0A00
#define NTDDI_VERSION 0x0A000000
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <aclapi.h>
#include <sddl.h>
#include <shellapi.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

#define SDBOX_EXIT_TIMEOUT 124
#define SDBOX_EXIT_SPAWN 125
#define SDBOX_EXIT_USAGE 2

/* Upper bound on the ACE placements one launch can record: each --ro/--rw can
 * contribute at most two (resolved target + link itself). */
#define SDBOX_MAX_GRANT_RECORDS 256

typedef struct {
  const wchar_t *profile;
  const wchar_t **ro;
  int roCount;
  const wchar_t **rw;
  int rwCount;
  const wchar_t **env;
  int envCount;
  const wchar_t *cwd;
  const wchar_t *timeoutMs;
  int networkOpen;
  int networkNone;
  int probe;
  int probeChild;
  const wchar_t **command;
  int commandCount;
} Options;

static void errln(const wchar_t *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  fwprintf(stderr, L"sdbox: ");
  vfwprintf(stderr, fmt, ap);
  fwprintf(stderr, L"\n");
  va_end(ap);
}

static void usage(void) {
  fwprintf(stderr,
    L"usage: sdbox --profile NAME [--ro DIR]... [--rw DIR]... [--env K=V]... [--cwd DIR]\n"
    L"             [--no-network | --network none|open] [--timeout-ms N] [--probe]\n"
    L"             -- COMMAND [ARGS...]\n");
}

/* ---- ACL grants --------------------------------------------------------- */

/* Resolve a path through junction/symlink reparse points to its final target.
 * SetNamedSecurityInfoW on a junction sets the DACL on the link itself, not on
 * the target tree, so a granted root that is a junction (uv's managed Python
 * installs link cpython-3.12-windows-x86_64-none -> cpython-3.12.16-...) leaves
 * every file behind the link inaccessible inside the container: the interpreter
 * dies with STATUS_DLL_NOT_FOUND (0xC0000135) loading python312.dll. The grant
 * and its revoke therefore apply to the resolved target. Returns a copy of the
 * input when the path cannot be opened; the grant then fails on its own. */
static wchar_t *final_path(const wchar_t *path) {
  HANDLE h = CreateFileW(path, 0,
                         FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                         NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  if (h == INVALID_HANDLE_VALUE) return _wcsdup(path);
  DWORD need = GetFinalPathNameByHandleW(h, NULL, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (need == 0) { CloseHandle(h); return _wcsdup(path); }
  wchar_t *buf = (wchar_t *)malloc(((size_t)need + 1) * sizeof(wchar_t));
  if (!buf) { CloseHandle(h); return NULL; }
  DWORD got = GetFinalPathNameByHandleW(h, buf, need + 1, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  CloseHandle(h);
  if (got == 0 || got > need) { free(buf); return _wcsdup(path); }
  /* Strip the \\?\ prefix GetFinalPathNameByHandle adds; a UNC target keeps
   * its \\server\share form instead of the \\?\UNC\ spelling. */
  const wchar_t *out = buf;
  wchar_t *result;
  if (wcsncmp(buf, L"\\\\?\\UNC\\", 8) == 0) {
    size_t rest = wcslen(buf + 8);
    result = (wchar_t *)malloc((rest + 3) * sizeof(wchar_t));
    if (!result) { free(buf); return NULL; }
    result[0] = L'\\'; result[1] = L'\\';
    memcpy(result + 2, buf + 8, (rest + 1) * sizeof(wchar_t));
  } else {
    if (wcsncmp(buf, L"\\\\?\\", 4) == 0) out += 4;
    result = _wcsdup(out);
  }
  free(buf);
  return result;
}

static HRESULT grant_one(const wchar_t *path, PSID sid, DWORD accessMask) {
  PACL oldDacl = NULL;
  PSECURITY_DESCRIPTOR sd = NULL;
  DWORD err = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                    NULL, NULL, &oldDacl, NULL, &sd);
  if (err != ERROR_SUCCESS) return HRESULT_FROM_WIN32(err);

  DWORD attrs = GetFileAttributesW(path);
  if (attrs == INVALID_FILE_ATTRIBUTES) {
    LocalFree(sd);
    return HRESULT_FROM_WIN32(GetLastError());
  }
  EXPLICIT_ACCESS_W ea;
  ZeroMemory(&ea, sizeof(ea));
  ea.grfAccessPermissions = accessMask;
  ea.grfAccessMode = SET_ACCESS; /* idempotent: replaces only this trustee's ACEs */
  ea.grfInheritance = (attrs & FILE_ATTRIBUTE_DIRECTORY) ? (SUB_CONTAINERS_AND_OBJECTS_INHERIT) : NO_INHERITANCE;
  BuildTrusteeWithSidW(&ea.Trustee, sid);

  PACL newDacl = NULL;
  err = SetEntriesInAclW(1, &ea, oldDacl, &newDacl);
  if (err != ERROR_SUCCESS) {
    LocalFree(sd);
    return HRESULT_FROM_WIN32(err);
  }
  err = SetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                              NULL, NULL, newDacl, NULL);
  LocalFree(newDacl);
  LocalFree(sd);
  return HRESULT_FROM_WIN32(err);
}

/* One ACE placement made by this launch: the path the ACE was actually
 * written on, captured at grant time. Revoke applies it verbatim — it must
 * never re-resolve a junction/symlink, because the link may have been
 * retargeted or removed between grant and cleanup (review F11), and a second
 * final_path() would then revoke the new target (or fall back to the link)
 * and leave the explicit AppContainer ACE on the old target tree forever. */
typedef struct {
  wchar_t *path;
} GrantRecord;

static void grant_record_free(GrantRecord *record) {
  free(record->path);
  record->path = NULL;
}

static void revoke_one(const wchar_t *path, PSID sid);

/* Grant `path`, recording every concrete path that received an ACE in
 * `records` (up to `maxRecords`) and its count in `recordCount`. Every ACE
 * placed by this call must be recorded: the caller revokes exactly what the
 * records name, so an unrecorded ACE would outlive the launch (review P1).
 * Returns E_OUTOFMEMORY when a record path cannot be allocated or the budget
 * is exhausted before any ACE was written; returns the grant HRESULT when
 * the ACE itself failed. On failure the caller revokes the records already
 * accumulated. */
static HRESULT grant_path(const wchar_t *path, PSID sid, DWORD accessMask,
                          GrantRecord *records, int maxRecords, int *recordCount) {
  wchar_t *target = final_path(path);
  if (!target) return E_OUTOFMEMORY;
  int count = 0;
  HRESULT hr;
  if (_wcsicmp(target, path) == 0) {
    /* One record slot must be available BEFORE the ACE is written. */
    if (maxRecords < 1) { free(target); return E_OUTOFMEMORY; }
    hr = grant_one(target, sid, accessMask);
    if (SUCCEEDED(hr)) {
      records[count].path = target;
      target = NULL;
      count++;
    }
  } else {
    /* The grant has to reach the target tree behind a junction/symlink; the
     * link itself may also need its own ACE (its directory listing is checked
     * before the reparse point is followed). Try the target first. If its
     * DACL is not writable by us (a system-managed install such as Program
     * Files, whose default ACL already lets an AppContainer read it), fall
     * back to the link path so the grant still succeeds.
     *
     * Two record slots are reserved up front (target + link) so neither
     * ACE can be written without a record to revoke it later. */
    if (maxRecords < 2) { free(target); return E_OUTOFMEMORY; }
    hr = grant_one(target, sid, accessMask);
    if (SUCCEEDED(hr)) {
      records[count].path = target;
      target = NULL;
      count++;
      if (SUCCEEDED(grant_one(path, sid, accessMask))) {
        records[count].path = _wcsdup(path);
        if (!records[count].path) {
          /* ACE was written but its record could not be allocated: undo it
           * here and report a hard failure (never leave it unrecorded). */
          revoke_one(path, sid);
          *recordCount = count;
          return E_OUTOFMEMORY;
        }
        count++;
      }
    } else {
      hr = grant_one(path, sid, accessMask);
      if (SUCCEEDED(hr)) {
        records[count].path = _wcsdup(path);
        if (!records[count].path) {
          revoke_one(path, sid);
          *recordCount = count;
          return E_OUTOFMEMORY;
        }
        count++;
      }
    }
  }
  free(target);
  *recordCount = count;
  return hr;
}

static void revoke_grants_recorded(GrantRecord *records, int count, PSID sid) {
  for (int k = 0; k < count; k++) {
    if (records[k].path) revoke_one(records[k].path, sid);
    grant_record_free(&records[k]);
  }
}

/* ---- AppContainer profile SID ------------------------------------------- */

/* Remove every explicit ACE this SID holds on the path. Applies to the exact
 * path only: an ACE placed on the root with inheritance is propagated away by
 * Windows when the explicit root ACE is removed, so the whole subtree loses
 * the grant. Best effort: a path that disappeared before cleanup is fine. */
static void revoke_one(const wchar_t *path, PSID sid) {
  PACL oldDacl = NULL;
  PSECURITY_DESCRIPTOR sd = NULL;
  DWORD err = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                                    NULL, NULL, &oldDacl, NULL, &sd);
  if (err != ERROR_SUCCESS) return;
  EXPLICIT_ACCESS_W ea;
  ZeroMemory(&ea, sizeof(ea));
  ea.grfAccessPermissions = 0;
  ea.grfAccessMode = REVOKE_ACCESS;
  ea.grfInheritance = NO_INHERITANCE;
  BuildTrusteeWithSidW(&ea.Trustee, sid);
  PACL newDacl = NULL;
  err = SetEntriesInAclW(1, &ea, oldDacl, &newDacl);
  if (err == ERROR_SUCCESS) {
    SetNamedSecurityInfoW((LPWSTR)path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                          NULL, NULL, newDacl, NULL);
    LocalFree(newDacl);
  }
  LocalFree(sd);
}

static HRESULT ensure_profile(const wchar_t *name, PSID *outSid, int *created) {
  PSID sid = NULL;
  HRESULT hr = CreateAppContainerProfile(name, name, L"ScienceDiscovery sandbox",
                                         NULL, 0, &sid);
  *created = 0;
  if (SUCCEEDED(hr)) {
    *created = 1;
    *outSid = sid;
    return S_OK;
  }
  if (hr == HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)) {
    hr = DeriveAppContainerSidFromAppContainerName(name, &sid);
    if (SUCCEEDED(hr)) {
      *outSid = sid;
      return S_OK;
    }
  }
  return hr;
}

/* ---- capabilities -------------------------------------------------------- */

#define MAX_CAPS 4
static SID_AND_ATTRIBUTES g_caps[MAX_CAPS];
static int g_capCount = 0;

static int add_capability(const wchar_t *sidString) {
  if (g_capCount >= MAX_CAPS) return 0;
  PSID sid = NULL;
  if (!ConvertStringSidToSidW(sidString, &sid)) return 0;
  g_caps[g_capCount].Sid = sid;
  g_caps[g_capCount].Attributes = SE_GROUP_ENABLED;
  g_capCount++;
  return 1;
}

/* ---- command line quoting ------------------------------------------------ */

static void append(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *s) {
  size_t n = wcslen(s);
  if (*len + n + 1 > *cap) {
    size_t nc = (*cap ? *cap : 256);
    while (nc < *len + n + 1) nc *= 2;
    wchar_t *nb = (wchar_t *)realloc(*buf, nc * sizeof(wchar_t));
    if (!nb) { fwprintf(stderr, L"sdbox: out of memory\n"); exit(SDBOX_EXIT_SPAWN); }
    *buf = nb;
    *cap = nc;
  }
  memcpy(*buf + *len, s, (n + 1) * sizeof(wchar_t));
  *len += n;
}

static void append_quoted(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *arg) {
  const wchar_t *p = arg;
  int needQuote = (*arg == L'\0');
  for (; *p; p++) {
    if (*p == L' ' || *p == L'\t' || *p == L'"') { needQuote = 1; break; }
  }
  if (!needQuote) { append(buf, len, cap, arg); return; }
  append(buf, len, cap, L"\"");
  int backslashes = 0;
  for (p = arg; *p; p++) {
    if (*p == L'\\') {
      backslashes++;
    } else if (*p == L'"') {
      for (int i = 0; i <= backslashes * 2; i++) append(buf, len, cap, L"\\");
      append(buf, len, cap, L"\"");
      backslashes = 0;
    } else {
      for (int i = 0; i < backslashes; i++) append(buf, len, cap, L"\\");
      backslashes = 0;
      wchar_t tmp[2] = { *p, L'\0' };
      append(buf, len, cap, tmp);
    }
  }
  for (int i = 0; i < backslashes * 2; i++) append(buf, len, cap, L"\\");
  append(buf, len, cap, L"\"");
}

static wchar_t *build_command_line(const wchar_t *exe, const wchar_t **args, int count) {
  wchar_t *buf = NULL;
  size_t len = 0, cap = 0;
  append_quoted(&buf, &len, &cap, exe);
  for (int i = 0; i < count; i++) {
    append(&buf, &len, &cap, L" ");
    append_quoted(&buf, &len, &cap, args[i]);
  }
  return buf ? buf : _wcsdup(L"");
}

static wchar_t *self_path(void) {
  DWORD n = 1024;
  wchar_t *buf = (wchar_t *)malloc(n * sizeof(wchar_t));
  if (!buf) return NULL;
  for (;;) {
    DWORD got = GetModuleFileNameW(NULL, buf, n);
    if (got == 0) { free(buf); return NULL; }
    if (got < n - 1) return buf;
    n *= 2;
    wchar_t *nb = (wchar_t *)realloc(buf, n * sizeof(wchar_t));
    if (!nb) { free(buf); return NULL; }
    buf = nb;
  }
}

/* ---- environment block --------------------------------------------------- */

static int env_cmp(const void *a, const void *b) {
  return _wcsicmp(*(const wchar_t *const *)a, *(const wchar_t *const *)b);
}

/* Length up to the first '=' (or the whole string when there is none). */
static size_t env_name_len(const wchar_t *entry) {
  const wchar_t *eq = wcschr(entry, L'=');
  return eq ? (size_t)(eq - entry) : wcslen(entry);
}

static int env_same_name(const wchar_t *a, const wchar_t *b) {
  size_t la = env_name_len(a), lb = env_name_len(b);
  return la == lb && _wcsnicmp(a, b, la) == 0;
}

/* A --env entry of the same name replaces a kept host variable: the caller's
 * value (for example a TEMP inside the granted roots) must not sit beside the
 * host's, or Windows picks whichever duplicate it sees first. */
static int env_overridden(const Options *o, const wchar_t *name) {
  for (int i = 0; i < o->envCount; i++) {
    if (env_same_name(o->env[i], name)) return 1;
  }
  return 0;
}

static wchar_t *build_environment_block(const Options *o) {
  /* Never inherit the parent environment: the runner's own variables include
   * service credentials. Keep the Windows variables a process and the
   * AppContainer loader need to start (TEMP/TMP/LOCALAPPDATA/USERPROFILE are
   * required: without them CreateProcessW fails with ERROR_ENVVAR_NOT_FOUND),
   * then apply every --env entry the caller passed. Knowing a path does not
   * grant access to it; ACLs still decide. */
  static const wchar_t *keep[] = {
    L"SYSTEMROOT", L"WINDIR", L"SYSTEMDRIVE", L"COMSPEC", L"PATHEXT", L"OS",
    L"NUMBER_OF_PROCESSORS", L"PROCESSOR_ARCHITECTURE",
    L"TEMP", L"TMP", L"LOCALAPPDATA", L"APPDATA", L"USERPROFILE", L"USERNAME",
  };
  size_t cap = 64, n = 0;
  const wchar_t **entries = (const wchar_t **)malloc(cap * sizeof(wchar_t *));
  size_t *owned = (size_t *)calloc(64, sizeof(size_t));
  int ownedCount = 0;
  size_t ownedCap = 64;
  wchar_t *block = NULL;
  if (!entries || !owned) { free(entries); free(owned); return NULL; }
  /* Allocation failures fail closed: returning NULL here makes wmain refuse to
   * spawn (CreateProcessW with a NULL environment block would inherit the
   * Runner's own environment). Dropping one variable or a failed realloc must
   * never narrow the block into something CreateProcessW accepts. */
  for (size_t i = 0; i < sizeof(keep) / sizeof(keep[0]); i++) {
    if (env_overridden(o, keep[i])) continue;
    wchar_t tmp[1024];
    DWORD got = GetEnvironmentVariableW(keep[i], tmp, 1024);
    if (got > 0 && got < 1023) {
      size_t l = wcslen(keep[i]) + 1 + got + 1;
      wchar_t *e = (wchar_t *)malloc(l * sizeof(wchar_t));
      if (!e) goto fail;
      _snwprintf(e, l, L"%s=%s", keep[i], tmp);
      if (n == cap) {
        cap *= 2;
        const wchar_t **grown = (const wchar_t **)realloc(entries, cap * sizeof(wchar_t *));
        if (!grown) { free(e); goto fail; }
        entries = grown;
      }
      if ((size_t)ownedCount >= ownedCap) {
        ownedCap *= 2;
        size_t *grownOwned = (size_t *)realloc(owned, ownedCap * sizeof(size_t));
        if (!grownOwned) { free(e); goto fail; }
        owned = grownOwned;
      }
      owned[ownedCount++] = (size_t)e;
      entries[n++] = e;
    }
  }
  for (int i = 0; i < o->envCount; i++) {
    /* For repeated --env names the last entry on the command line wins. */
    int later = 0;
    for (int j = i + 1; j < o->envCount; j++) {
      if (env_same_name(o->env[i], o->env[j])) { later = 1; break; }
    }
    if (later) continue;
    if (n == cap) {
      cap *= 2;
      const wchar_t **grown = (const wchar_t **)realloc(entries, cap * sizeof(wchar_t *));
      if (!grown) goto fail;
      entries = grown;
    }
    entries[n++] = o->env[i];
  }
  qsort(entries, n, sizeof(wchar_t *), env_cmp);
  size_t total = 1;
  for (size_t i = 0; i < n; i++) total += wcslen(entries[i]) + 1;
  block = (wchar_t *)malloc((total + 1) * sizeof(wchar_t));
  if (!block) goto fail;
  wchar_t *p = block;
  for (size_t i = 0; i < n; i++) {
    size_t l = wcslen(entries[i]) + 1;
    memcpy(p, entries[i], l * sizeof(wchar_t));
    p += l;
  }
  *p = L'\0';
fail:
  for (int i = 0; i < ownedCount; i++) free((void *)owned[i]);
  free(owned);
  free(entries);
  return block;
}

/* ---- process creation ---------------------------------------------------- */

typedef struct {
  HANDLE process;
  HANDLE thread;
  DWORD pid;
} Child;

static HRESULT spawn_in_container(PSID appSid, const wchar_t *commandLine,
                                  const wchar_t *cwd, wchar_t *envBlock, HANDLE job,
                                  Child *out, wchar_t *why, size_t whyLen, int *mitigated) {
  if (!envBlock) {
    /* CreateProcessW treats NULL lpEnvironment as "inherit the caller's
     * environment": never let a failed allocation fall through to that. */
    _snwprintf(why, whyLen, L"environment block is missing; refusing to inherit the parent environment");
    return E_INVALIDARG;
  }
  SECURITY_CAPABILITIES sc;
  ZeroMemory(&sc, sizeof(sc));
  sc.AppContainerSid = appSid;
  /* A zero-length capability array must be NULL: a non-NULL pointer with
   * CapabilityCount 0 makes CreateProcessW fail with ERROR_INVALID_PARAMETER. */
  sc.Capabilities = g_capCount ? g_caps : NULL;
  sc.CapabilityCount = (DWORD)g_capCount;

  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(NULL, 2, 0, &attrSize);
  LPPROC_THREAD_ATTRIBUTE_LIST attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)HeapAlloc(GetProcessHeap(), 0, attrSize);
  if (!attrs) return E_OUTOFMEMORY;
  if (!InitializeProcThreadAttributeList(attrs, 2, 0, &attrSize)) {
    DWORD e = GetLastError();
    HeapFree(GetProcessHeap(), 0, attrs);
    _snwprintf(why, whyLen, L"attribute list init failed (%lu)", (unsigned long)e);
    return HRESULT_FROM_WIN32(e);
  }
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &sc, sizeof(sc), NULL, NULL)) {
    DWORD e = GetLastError();
    DeleteProcThreadAttributeList(attrs);
    HeapFree(GetProcessHeap(), 0, attrs);
    _snwprintf(why, whyLen, L"security capabilities attribute failed (%lu)", (unsigned long)e);
    return HRESULT_FROM_WIN32(e);
  }
  /* Mitigation policy applied at creation: no remote image loads. Two
   * policies are deliberately NOT enabled, and each one breaks the sandbox
   * for a reason this comment records:
   *
   *  - Microsoft-signed-only: the sandbox must run user-installed interpreters
   *    such as micromamba's python.exe, which are not Microsoft-signed.
   *
   *  - WIN32K_SYSTEM_CALL_DISABLE: it was enabled until it was measured to
   *    break the Python runtime itself. With it on, any extension module that
   *    links a C library with its own initialiser — `_ssl` and `_hashlib`
   *    (OpenSSL), `_ctypes` (libffi) — fails to load with
   *    STATUS_DLL_INIT_FAILED (0xC0000142), while pure extensions
   *    (`_socket`, `_decimal`, `pyexpat`) load fine. The files were readable
   *    and the ACLs were correct; the failure is the library's own startup
   *    running into the disabled call. `import ssl` therefore raised inside
   *    the sandbox, and the frozen `sd-services.exe` — which imports ssl while
   *    booting — died before reaching Python at all. Switching only this
   *    policy off, with IMAGE_LOAD_NO_REMOTE left on, made all of them load
   *    (native/sdbox/escape-check.mjs pins that, so it cannot come back
   *    unnoticed). The win32k filter is hardening for GUI/render processes;
   *    a headless candidate gains nothing from it that is worth a sandbox
   *    where `import ssl` fails. */
  DWORD64 mitigation = 0;
  mitigation |= (DWORD64)PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_REMOTE_ALWAYS_ON;
  BOOL mitOk = UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY,
                                         &mitigation, sizeof(mitigation), NULL, NULL);
  if (mitOk) {
    *mitigated = 1;
  } else {
    *mitigated = 0;
    errln(L"warning: mitigation policy attribute unsupported (%lu); continuing", (unsigned long)GetLastError());
  }

  STARTUPINFOEXW siex;
  ZeroMemory(&siex, sizeof(siex));
  siex.StartupInfo.cb = sizeof(siex);
  siex.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  siex.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
  siex.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
  siex.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
  siex.lpAttributeList = attrs;

  PROCESS_INFORMATION pi;
  ZeroMemory(&pi, sizeof(pi));
  wchar_t *cmd = _wcsdup(commandLine);
  DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
  BOOL ok = CreateProcessW(NULL, cmd, NULL, NULL, TRUE, flags, envBlock, cwd, &siex.StartupInfo, &pi);
  DWORD e = ok ? 0 : GetLastError();
  free(cmd);
  DeleteProcThreadAttributeList(attrs);
  HeapFree(GetProcessHeap(), 0, attrs);
  if (!ok) {
    _snwprintf(why, whyLen, L"CreateProcessW failed (%lu)", (unsigned long)e);
    return HRESULT_FROM_WIN32(e);
  }
  if (job) {
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
      DWORD je = GetLastError();
      TerminateProcess(pi.hProcess, SDBOX_EXIT_SPAWN);
      CloseHandle(pi.hThread);
      CloseHandle(pi.hProcess);
      _snwprintf(why, whyLen, L"AssignProcessToJobObject failed (%lu)", (unsigned long)je);
      return HRESULT_FROM_WIN32(je);
    }
  }
  ResumeThread(pi.hThread);
  CloseHandle(pi.hThread);
  out->process = pi.hProcess;
  out->thread = NULL;
  out->pid = pi.dwProcessId;
  return S_OK;
}

static DWORD wait_child(HANDLE process, HANDLE job, DWORD timeoutMs, int timeoutGiven) {
  DWORD wait = WaitForSingleObject(process, timeoutGiven ? timeoutMs : INFINITE);
  if (wait == WAIT_TIMEOUT) {
    TerminateJobObject(job, SDBOX_EXIT_TIMEOUT);
    WaitForSingleObject(process, 5000);
    return SDBOX_EXIT_TIMEOUT;
  }
  DWORD code = SDBOX_EXIT_SPAWN;
  GetExitCodeProcess(process, &code);
  return code;
}

/* ---- probe --------------------------------------------------------------- */

static int probe_child(void) {
  HANDLE token = NULL;
  DWORD isAC = 0, retLen = 0;
  int inContainer = 0;
  if (OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
    if (GetTokenInformation(token, TokenIsAppContainer, &isAC, sizeof(isAC), &retLen) && isAC) inContainer = 1;
    CloseHandle(token);
  }
  wprintf(L"sdbox-probe-child in-appcontainer=%d\n", inContainer);
  fflush(stdout);
  return inContainer ? 0 : 2;
}

static int run_probe(void) {  const wchar_t *probeName = L"sciencediscovery.sdbox.probe";
  PSID sid = NULL;
  int created = 0;
  HRESULT hr = ensure_profile(probeName, &sid, &created);
  if (FAILED(hr)) {
    wprintf(L"appcontainer=fail:profile-create-0x%08lx\n", (unsigned long)hr);
    return 1;
  }
  /* The probe prunes the environment exactly like a real launch: spawn never
   * accepts a NULL block (it would inherit the caller's environment). */
  Options probeOptions;
  ZeroMemory(&probeOptions, sizeof(probeOptions));
  wchar_t *probeEnv = build_environment_block(&probeOptions);
  if (!probeEnv) {
    wprintf(L"appcontainer=fail:environment\n");
    if (created) DeleteAppContainerProfile(probeName);
    FreeSid(sid);
    return 1;
  }
  /* A self-copy keeps the probe from adding an ACE to the installed sdbox.exe
   * (or anything in the repository); the copy is deleted afterwards. */
  wchar_t tempDir[MAX_PATH];
  wchar_t tempFile[MAX_PATH];
  if (!GetTempPathW(MAX_PATH, tempDir) || !GetTempFileNameW(tempDir, L"sdb", 0, tempFile)) {
    wprintf(L"appcontainer=fail:temp-copy\n");
    free(probeEnv);
    if (created) DeleteAppContainerProfile(probeName);
    FreeSid(sid);
    return 1;
  }
  wchar_t *self = self_path();
  if (!self || !CopyFileW(self, tempFile, FALSE)) {
    wprintf(L"appcontainer=fail:self-copy\n");
    DeleteFileW(tempFile);
    free(self);
    free(probeEnv);
    if (created) DeleteAppContainerProfile(probeName);
    FreeSid(sid);
    return 1;
  }
  /* Review F14: the probe's temp file can resolve to a different final path —
   * on the hosted Windows runner GetTempPathW() returns the 8.3 spelling
   * (C:\Users\RUNNER~1\...) while final_path() expands it to the long path —
   * and a junction TEMP does the same. grant_path() reserves two record slots
   * for exactly that case (resolved target + link) before writing any ACE, so
   * a one-slot call would fail with E_OUTOFMEMORY before granting. Reserve
   * two slots and revoke every recorded entry. */
  GrantRecord probeRecords[2];
  ZeroMemory(probeRecords, sizeof(probeRecords));
  int probeRecordCount = 0;
  hr = grant_path(tempFile, sid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
                  probeRecords, 2, &probeRecordCount);
  if (FAILED(hr)) {
    wprintf(L"appcontainer=fail:acl-0x%08lx\n", (unsigned long)hr);
    DeleteFileW(tempFile);
    free(self);
    free(probeEnv);
    if (created) DeleteAppContainerProfile(probeName);
    FreeSid(sid);
    return 1;
  }
  const wchar_t *args[] = { L"--probe-child" };
  wchar_t *cmdline = build_command_line(tempFile, args, 1);
  HANDLE job = CreateJobObjectW(NULL, NULL);
  if (job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION li;
    ZeroMemory(&li, sizeof(li));
    li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof(li));
  }
  Child child;
  ZeroMemory(&child, sizeof(child));
  wchar_t why[256] = L"";
  int mitigated = 0;
  hr = spawn_in_container(sid, cmdline, NULL, probeEnv, job, &child, why, 256, &mitigated);
  free(cmdline);
  free(self);
  free(probeEnv);
  int ok = 0;
  if (SUCCEEDED(hr)) {
    DWORD code = wait_child(child.process, job, 30000, 1);
    ok = (code == 0);
    CloseHandle(child.process);
    if (!ok) wprintf(L"appcontainer=fail:child-exit-%lu\n", (unsigned long)code);
  } else {
    wprintf(L"appcontainer=fail:%ls\n", why);
  }
  DeleteFileW(tempFile);
  revoke_grants_recorded(probeRecords, probeRecordCount, sid);
  if (job) CloseHandle(job);
  if (created) DeleteAppContainerProfile(probeName);
  FreeSid(sid);
  if (ok) {
    wprintf(L"appcontainer=ok\n");
    return 0;
  }
  return 1;
}

/* ---- main ---------------------------------------------------------------- */

static int parse_wcs(const wchar_t *s, Options *o) {
  if (wcscmp(s, L"--") == 0) return -1;
  if (wcscmp(s, L"--ro") == 0) return 1;
  if (wcscmp(s, L"--rw") == 0) return 2;
  if (wcscmp(s, L"--env") == 0) return 3;
  if (wcscmp(s, L"--cwd") == 0) return 4;
  if (wcscmp(s, L"--profile") == 0) return 5;
  if (wcscmp(s, L"--timeout-ms") == 0) return 6;
  if (wcscmp(s, L"--network") == 0) return 7;
  if (wcscmp(s, L"--no-network") == 0) return 8;
  if (wcscmp(s, L"--probe") == 0) return 9;
  if (wcscmp(s, L"--probe-child") == 0) return 10;
  return 0;
}

int wmain(int argc, wchar_t **argv) {
  Options o;
  ZeroMemory(&o, sizeof(o));
  /* A caller that omits --profile still gets a unique profile per launch, so
   * no two executions can share a derived SID by accident. */
  wchar_t defaultProfile[96];
  _snwprintf(defaultProfile, 96, L"sciencediscovery-agent-%lu-%llx",
             (unsigned long)GetCurrentProcessId(), (unsigned long long)GetTickCount64());
  o.profile = defaultProfile;
  o.ro = (const wchar_t **)calloc(argc, sizeof(wchar_t *));
  o.rw = (const wchar_t **)calloc(argc, sizeof(wchar_t *));
  o.env = (const wchar_t **)calloc(argc, sizeof(wchar_t *));
  o.command = (const wchar_t **)calloc(argc, sizeof(wchar_t *));
  if (!o.ro || !o.rw || !o.env || !o.command) return SDBOX_EXIT_SPAWN;

  int i = 1;
  for (; i < argc; i++) {
    const wchar_t *a = argv[i];
    if (wcscmp(a, L"--") == 0) { i++; break; }
    int kind = parse_wcs(a, &o);
    if (kind == 0) {
      errln(L"unknown option: %ls", a);
      usage();
      return SDBOX_EXIT_USAGE;
    }
    if (kind < 0) { i++; break; }
    if (kind == 1 || kind == 2 || kind == 3 || kind == 4 || kind == 5 || kind == 6 || kind == 7) {
      if (i + 1 >= argc) { errln(L"option %ls needs a value", a); return SDBOX_EXIT_USAGE; }
      const wchar_t *v = argv[++i];
      if (kind == 1) o.ro[o.roCount++] = v;
      else if (kind == 2) o.rw[o.rwCount++] = v;
      else if (kind == 3) o.env[o.envCount++] = v;
      else if (kind == 4) o.cwd = v;
      else if (kind == 5) o.profile = v;
      else if (kind == 6) o.timeoutMs = v;
      else if (kind == 7) {
        if (wcscmp(v, L"open") == 0) o.networkOpen = 1;
        else if (wcscmp(v, L"none") == 0) o.networkNone = 1;
        else { errln(L"--network must be none or open"); return SDBOX_EXIT_USAGE; }
      }
      continue;
    }
    if (kind == 8) { o.networkNone = 1; continue; }
    if (kind == 9) { o.probe = 1; continue; }
    if (kind == 10) { o.probeChild = 1; continue; }
  }
  for (; i < argc; i++) o.command[o.commandCount++] = argv[i];

  if (o.probeChild) return probe_child();
  if (o.probe) return run_probe();

  if (o.commandCount == 0) { errln(L"missing command after --"); usage(); return SDBOX_EXIT_USAGE; }
  if (!o.cwd) {
    errln(L"--cwd is required");
    return SDBOX_EXIT_USAGE;
  }

  /* Every ACE this launch writes must fit in the grant-record table (review
   * P1): each root can consume two slots (resolved target + link itself), so
   * reject an oversized root list before any ACE, profile or child exists. */
  if ((long)o.roCount + (long)o.rwCount > SDBOX_MAX_GRANT_RECORDS / 2) {
    errln(L"too many --ro/--rw roots (%d + %d); the grant record limit is %d roots",
          o.roCount, o.rwCount, SDBOX_MAX_GRANT_RECORDS / 2);
    return SDBOX_EXIT_USAGE;
  }

  /* Network: zero capabilities unless the caller explicitly opts into open. */
  if (o.networkOpen && !o.networkNone) {
    if (!add_capability(L"S-1-15-3-1")) { /* internetClient */
      errln(L"failed to build internetClient capability");
      return SDBOX_EXIT_SPAWN;
    }
  }

  PSID sid = NULL;
  int created = 0;
  HRESULT hr = ensure_profile(o.profile, &sid, &created);
  if (FAILED(hr)) {
    errln(L"AppContainer profile '%ls' failed: 0x%08lx", o.profile, (unsigned long)hr);
    return SDBOX_EXIT_SPAWN;
  }

  /* Every ACE written by this launch is recorded at grant time; cleanup
   * revokes exactly those recorded paths (review F11) — never a re-resolved
   * junction. */
  GrantRecord grantRecords[SDBOX_MAX_GRANT_RECORDS];
  ZeroMemory(grantRecords, sizeof(grantRecords));
  int grantRecordCount = 0;
  for (int k = 0; k < o.roCount; k++) {
    int added = 0;
    hr = grant_path(o.ro[k], sid, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
                    grantRecords + grantRecordCount, SDBOX_MAX_GRANT_RECORDS - grantRecordCount, &added);
    grantRecordCount += added;
    if (FAILED(hr)) {
      errln(L"--ro %ls failed: 0x%08lx", o.ro[k], (unsigned long)hr);
      revoke_grants_recorded(grantRecords, grantRecordCount, sid);
      if (created) DeleteAppContainerProfile(o.profile);
      FreeSid(sid);
      return SDBOX_EXIT_SPAWN;
    }
  }
  for (int k = 0; k < o.rwCount; k++) {
    int added = 0;
    hr = grant_path(o.rw[k], sid, FILE_ALL_ACCESS,
                    grantRecords + grantRecordCount, SDBOX_MAX_GRANT_RECORDS - grantRecordCount, &added);
    grantRecordCount += added;
    if (FAILED(hr)) {
      errln(L"--rw %ls failed: 0x%08lx", o.rw[k], (unsigned long)hr);
      revoke_grants_recorded(grantRecords, grantRecordCount, sid);
      if (created) DeleteAppContainerProfile(o.profile);
      FreeSid(sid);
      return SDBOX_EXIT_SPAWN;
    }
  }

  wchar_t *cmdline = build_command_line(o.command[0], o.command + 1, o.commandCount - 1);
  wchar_t *envBlock = build_environment_block(&o);
  if (!envBlock) {
    /* Fail closed: a NULL block would make CreateProcessW inherit the
     * Runner's environment (review F17). */
    errln(L"failed to build the sandbox environment block");
    free(cmdline);
    revoke_grants_recorded(grantRecords, grantRecordCount, sid);
    if (created) DeleteAppContainerProfile(o.profile);
    FreeSid(sid);
    return SDBOX_EXIT_SPAWN;
  }

  HANDLE job = CreateJobObjectW(NULL, NULL);
  if (!job) {
    errln(L"CreateJobObjectW failed (%lu)", (unsigned long)GetLastError());
    free(cmdline); free(envBlock);
    revoke_grants_recorded(grantRecords, grantRecordCount, sid);
    if (created) DeleteAppContainerProfile(o.profile);
    FreeSid(sid);
    return SDBOX_EXIT_SPAWN;
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION li;
  ZeroMemory(&li, sizeof(li));
  li.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &li, sizeof(li))) {
    errln(L"SetInformationJobObject failed (%lu)", (unsigned long)GetLastError());
    CloseHandle(job);
    free(cmdline); free(envBlock);
    revoke_grants_recorded(grantRecords, grantRecordCount, sid);
    if (created) DeleteAppContainerProfile(o.profile);
    FreeSid(sid);
    return SDBOX_EXIT_SPAWN;
  }

  Child child;
  ZeroMemory(&child, sizeof(child));
  wchar_t why[256] = L"";
  int mitigated = 0;
  hr = spawn_in_container(sid, cmdline, o.cwd, envBlock, job, &child, why, 256, &mitigated);
  free(cmdline);
  free(envBlock);
  if (FAILED(hr)) {
    errln(L"cannot start sandboxed process: %ls", why);
    CloseHandle(job);
    revoke_grants_recorded(grantRecords, grantRecordCount, sid);
    if (created) DeleteAppContainerProfile(o.profile);
    FreeSid(sid);
    return SDBOX_EXIT_SPAWN;
  }

  int timeoutGiven = 0;
  DWORD timeoutMs = 0;
  if (o.timeoutMs) {
    wchar_t *end = NULL;
    unsigned long long v = wcstoull(o.timeoutMs, &end, 10);
    if (end && *end == L'\0' && v > 0) { timeoutGiven = 1; timeoutMs = (DWORD)v; }
  }
  DWORD code = wait_child(child.process, job, timeoutMs, timeoutGiven);
  CloseHandle(child.process);
  CloseHandle(job);
  /* Cleanup belongs to the launch: the child tree is gone (kill-on-close), so
   * the SID loses its ACEs and its profile disappears before sdbox exits. */
  revoke_grants_recorded(grantRecords, grantRecordCount, sid);
  if (created) DeleteAppContainerProfile(o.profile);
  FreeSid(sid);
  return (int)code;
}
