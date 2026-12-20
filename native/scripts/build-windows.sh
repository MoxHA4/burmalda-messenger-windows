#!/usr/bin/env bash
# Deterministic, isolated cross-build of native/build/burmalda-audio.exe (PE32+ x64).
# No sudo, no system install, no network. Toolchain paths are configurable:
#   --toolchain DIR   extracted mingw-w64 root (default: $BURMALDA_TOOLCHAIN_ROOT,
#                     then $ROOT/.toolchain/root)
#   --src DIR         source directory (default: $BURMALDA_NATIVE_SRC or $ROOT/src)
#   --out FILE        output PE (default: $BURMALDA_NATIVE_OUT or $ROOT/build/burmalda-audio.exe)
#   --cxx FILE        compiler override (default: $BURMALDA_NATIVE_CXX or <toolchain>/usr/bin/x86_64-w64-mingw32-g++-win32)
# Flags are fixed; -Wl,--no-insert-timestamp and -ffile-prefix-map make two builds byte-identical.
set -euo pipefail

ROOT="${BURMALDA_NATIVE_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
SRC="${BURMALDA_NATIVE_SRC:-$ROOT/src}"
OUT="${BURMALDA_NATIVE_OUT:-$ROOT/build/burmalda-audio.exe}"
TC="${BURMALDA_TOOLCHAIN_ROOT:-}"
CXX="${BURMALDA_NATIVE_CXX:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --toolchain) [ $# -ge 2 ] || { echo "missing value for --toolchain" >&2; exit 64; }; TC="$2"; shift 2 ;;
    --src)       [ $# -ge 2 ] || { echo "missing value for --src" >&2; exit 64; }; SRC="$2"; shift 2 ;;
    --out)       [ $# -ge 2 ] || { echo "missing value for --out" >&2; exit 64; }; OUT="$2"; shift 2 ;;
    --cxx)       [ $# -ge 2 ] || { echo "missing value for --cxx" >&2; exit 64; }; CXX="$2"; shift 2 ;;
    -h|--help)   sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 64 ;;
  esac
done

if [ -z "$TC" ]; then
  for candidate in "$ROOT/.toolchain/root"; do
    if [ -x "$candidate/usr/bin/x86_64-w64-mingw32-g++-win32" ]; then TC="$candidate"; break; fi
  done
fi
[ -n "$TC" ] || { echo "missing extracted mingw-w64 toolchain; pass --toolchain DIR or BURMALDA_TOOLCHAIN_ROOT" >&2; exit 1; }
if [ -z "$CXX" ]; then CXX="$TC/usr/bin/x86_64-w64-mingw32-g++-win32"; fi
[ -x "$CXX" ] || { echo "compiler not executable: $CXX" >&2; exit 1; }
[ -d "$SRC" ] || { echo "source directory missing: $SRC" >&2; exit 1; }
mkdir -p "$(dirname "$OUT")"

CXXFLAGS=(
  -O2 -std=c++17 -Wall -Wextra -Werror
  -DUNICODE -D_UNICODE -D_WIN32_WINNT=0x0A00 -DWINVER=0x0A00
  -static-libgcc -static-libstdc++
  -Wl,--no-insert-timestamp
  -ffile-prefix-map="$ROOT"=.
)
SOURCES=(
  "$SRC/main.cpp"
  "$SRC/policy.cpp"
  "$SRC/sha256.cpp"
  "$SRC/win_util.cpp"
  "$SRC/win_discovery.cpp"
  "$SRC/win_capture.cpp"
  "$SRC/win_window.cpp"
  "$SRC/win_com_guids.cpp"
)
LIBS=(-lmmdevapi -lole32 -luuid -ladvapi32 -lshell32)

echo "+ $CXX ${CXXFLAGS[*]} -o $OUT ${SOURCES[*]} ${LIBS[*]}"
"$CXX" "${CXXFLAGS[@]}" -o "$OUT" "${SOURCES[@]}" "${LIBS[@]}"
