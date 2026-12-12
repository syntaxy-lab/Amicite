#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
FPK_SRC_DIR="$REPO_ROOT/deploy/fnos/fpk"
OUT_DIR="$REPO_ROOT"
CACHE_DIR="$REPO_ROOT/.cache/fnpack"
FNPACK_VERSION="${FNPACK_VERSION:-1.3.4}"

find "$FPK_SRC_DIR" -name '.DS_Store' -delete
chmod +x "$FPK_SRC_DIR"/cmd/*
bash "$SCRIPT_DIR/bump-version.sh" --sync-manifest
mkdir -p "$OUT_DIR" "$CACHE_DIR"

resolve_fnpack() {
  if [ -n "${FNPACK_BIN:-}" ] && [ -x "${FNPACK_BIN}" ]; then
    printf '%s' "$FNPACK_BIN"
    return
  fi
  if command -v fnpack >/dev/null 2>&1; then
    command -v fnpack
    return
  fi

  local os arch bin_path url
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) arch="amd64" ;;
    arm64|aarch64) arch="arm64" ;;
    *)
      echo "[fnos-fpk] Unsupported architecture: $arch" >&2
      exit 1
      ;;
  esac

  bin_path="$CACHE_DIR/fnpack-${FNPACK_VERSION}-${os}-${arch}"
  if [ ! -x "$bin_path" ]; then
    url="https://static2.fnnas.com/fnpack/fnpack-${FNPACK_VERSION}-${os}-${arch}"
    echo "[fnos-fpk] Downloading fnpack from $url ..." >&2
    curl -fSL "$url" -o "$bin_path"
    chmod +x "$bin_path"
    if [ "$os" = "darwin" ]; then
      xattr -d com.apple.quarantine "$bin_path" 2>/dev/null || true
    fi
  fi
  printf '%s' "$bin_path"
}

FNPACK="$(resolve_fnpack)"
SIGN_ARGS=()
if [ -n "${FNOS_CERT:-}" ] && [ -n "${FNOS_KEY:-}" ]; then
  SIGN_ARGS=(--cert "$FNOS_CERT" --key "$FNOS_KEY")
elif [ "${FNOS_SIGN:-0}" != "1" ]; then
  SIGN_ARGS=(--nosign)
fi

rm -f "$OUT_DIR"/amicite*.fpk
(
  cd "$OUT_DIR"
  "$FNPACK" build -d "$FPK_SRC_DIR" "${SIGN_ARGS[@]}"
)

echo "[fnos-fpk] Built FPK package(s) in $OUT_DIR:"
ls -lh "$OUT_DIR"/amicite*.fpk
