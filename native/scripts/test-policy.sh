#!/usr/bin/env bash
# Host-native (Linux) red/green tests for the portable policy + SHA-256.
# Paths are configurable:
#   BURMALDA_NATIVE_ROOT       default: parent of this script
#   BURMALDA_NATIVE_SRC        default: $ROOT/src
#   BURMALDA_NATIVE_TESTS      default: $ROOT/tests
#   BURMALDA_NATIVE_TEST_OUT   default: $ROOT/build/tests/policy_test
#   BURMALDA_NATIVE_CXX        default: g++
set -euo pipefail
ROOT="${BURMALDA_NATIVE_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
SRC="${BURMALDA_NATIVE_SRC:-$ROOT/src}"
TESTS="${BURMALDA_NATIVE_TESTS:-$ROOT/tests}"
OUT="${BURMALDA_NATIVE_TEST_OUT:-$ROOT/build/tests/policy_test}"
CXX="${BURMALDA_NATIVE_CXX:-g++}"
mkdir -p "$(dirname "$OUT")"
"$CXX" -O2 -std=c++17 -Wall -Wextra -Werror \
    -ffile-prefix-map="$ROOT"=. \
    -o "$OUT" "$TESTS/policy_test.cpp" "$SRC/policy.cpp" "$SRC/sha256.cpp"
"$OUT"
