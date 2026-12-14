#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
FPK_SRC_DIR="$REPO_ROOT/deploy/fnos/fpk"
OUT_DIR="$REPO_ROOT"
CACHE_DIR="$REPO_ROOT/.cache/fnpack"
FNPACK_VERSION="${FNPACK_VERSION:-1.3.4}"

# Pinned SHA-256 digests for verified fnpack releases
pinned_fnpack_sha256() {
  local key="$1"
  case "$key" in
    1.3.4-darwin-arm64)
      printf '7ebe7f98fd4ace4be29991a4c5c7637de265740d6f19db2177d351e5ed307e6f'
      ;;
    *)
      printf ''
      ;;
  esac
}

compute_sha256() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target" | awk '{print tolower($1)}'
  else
    node -e '
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      const digest = crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex");
      process.stdout.write(digest);
    ' "$target"
  fi
}

verify_fnpack_binary() {
  local file_path="$1"
  local os="$2"
  local expected_sha="$3"

  node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    const osName = process.argv[2];
    const stat = fs.statSync(file);
    if (stat.size < 65536) {
      console.error(`[fnos-fpk] Binary too small (${stat.size} bytes): ${file}`);
      process.exit(1);
    }
    const fd = fs.openSync(file, "r");
    const hdr = Buffer.alloc(4);
    fs.readSync(fd, hdr, 0, 4, 0);
    fs.closeSync(fd);
    const hex = hdr.toString("hex");
    if (osName === "darwin") {
      const validMachO = new Set(["cffaedfe", "cefaedfe", "feedfacf", "feedface", "cafebabe"]);
      if (!validMachO.has(hex)) {
        console.error(`[fnos-fpk] Invalid Mach-O magic (${hex}) in ${file}`);
        process.exit(1);
      }
    } else if (osName === "linux") {
      if (hex !== "7f454c46") {
        console.error(`[fnos-fpk] Invalid ELF magic (${hex}) in ${file}`);
        process.exit(1);
      }
    }
  ' "$file_path" "$os"

  local actual_sha
  actual_sha="$(compute_sha256 "$file_path")"
  if [ -n "$expected_sha" ]; then
    local norm_expected
    norm_expected="$(printf '%s' "$expected_sha" | tr '[:upper:]' '[:lower:]')"
    if [ "$actual_sha" != "$norm_expected" ]; then
      echo "[fnos-fpk] SHA-256 mismatch for $file_path: expected $norm_expected, got $actual_sha" >&2
      exit 1
    fi
  elif [ "${FNPACK_REQUIRE_SHA256:-0}" = "1" ]; then
    echo "[fnos-fpk] Missing pinned SHA-256 for $(basename "$file_path") (actual: $actual_sha) while FNPACK_REQUIRE_SHA256=1" >&2
    exit 1
  else
    echo "[fnos-fpk] Verified binary header for $(basename "$file_path") (sha256=$actual_sha; set FNPACK_SHA256 to pin)" >&2
  fi
}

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

  local os arch bin_path tmp_path url expected_sha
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

  expected_sha="${FNPACK_SHA256:-$(pinned_fnpack_sha256 "${FNPACK_VERSION}-${os}-${arch}")}"
  bin_path="$CACHE_DIR/fnpack-${FNPACK_VERSION}-${os}-${arch}"
  if [ ! -x "$bin_path" ]; then
    url="https://static2.fnnas.com/fnpack/fnpack-${FNPACK_VERSION}-${os}-${arch}"
    tmp_path="${bin_path}.tmp.$$"
    echo "[fnos-fpk] Downloading fnpack from $url ..." >&2
    curl --proto '=https' --tlsv1.2 -fSL "$url" -o "$tmp_path"
    verify_fnpack_binary "$tmp_path" "$os" "$expected_sha"
    chmod +x "$tmp_path"
    if [ "$os" = "darwin" ]; then
      xattr -d com.apple.quarantine "$tmp_path" 2>/dev/null || true
    fi
    mv -f "$tmp_path" "$bin_path"
  else
    verify_fnpack_binary "$bin_path" "$os" "$expected_sha"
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
