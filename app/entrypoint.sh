#!/bin/sh
set -u
cd /opt/amicite || exit 1
DATA_DIR="${WX_DATA:-/data}"
mkdir -p "$DATA_DIR" "$DATA_DIR/accounts" "$DATA_DIR/media_cache"

LEGACY_SHARE_DATA="/legacy-fpk-share/data"
MIGRATE_MARKER="$DATA_DIR/.legacy_fpk_migrated"
if [ ! -e "$MIGRATE_MARKER" ] && [ -f "$LEGACY_SHARE_DATA/meta.db" ]; then
  HAS_EXISTING_ACCOUNTS="$(find "$DATA_DIR/accounts" -maxdepth 1 -type f -name '*.db' 2>/dev/null | head -n 1 || true)"
  HAS_LEGACY_ACCOUNTS="$(find "$LEGACY_SHARE_DATA/accounts" -maxdepth 1 -type f -name '*.db' 2>/dev/null | head -n 1 || true)"
  SHOULD_MIGRATE="0"
  if [ -z "$HAS_EXISTING_ACCOUNTS" ]; then
    if [ -n "$HAS_LEGACY_ACCOUNTS" ]; then
      SHOULD_MIGRATE="1"
    else
      SHOULD_MIGRATE="$(node --no-warnings=ExperimentalWarning -e '
        const fs = require("node:fs");
        const { DatabaseSync } = require("node:sqlite");
        const dataMeta = process.argv[1];
        const legacyMeta = process.argv[2];
        function countAccounts(dbPath, missingOrEmptyValue, errorValue) {
          if (!fs.existsSync(dbPath)) return missingOrEmptyValue;
          let db = null;
          try {
            if (fs.statSync(dbPath).size === 0) return missingOrEmptyValue;
            db = new DatabaseSync(dbPath, { readOnly: true });
            const tbl = db.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get("table", "accounts");
            if (!tbl) return missingOrEmptyValue;
            const row = db.prepare("SELECT COUNT(*) AS cnt FROM accounts").get();
            return Number((row && row.cnt) || 0);
          } catch {
            return errorValue;
          } finally {
            try { if (db) db.close(); } catch {}
          }
        }
        const dataCount = countAccounts(dataMeta, 0, -1);
        const legacyCount = countAccounts(legacyMeta, 0, 0);
        process.stdout.write(dataCount === 0 && legacyCount > 0 ? "1" : "0");
      ' "$DATA_DIR/meta.db" "$LEGACY_SHARE_DATA/meta.db" 2>/dev/null || echo "0")"
    fi
  fi
  if [ "$SHOULD_MIGRATE" = "1" ]; then
    echo "[entrypoint] migrating legacy FPK data from $LEGACY_SHARE_DATA to $DATA_DIR..."
    if node -e '
      const fs = require("node:fs");
      fs.cpSync(process.argv[1], process.argv[2], {
        recursive: true,
        force: false,
        errorOnExist: false,
        preserveTimestamps: true
      });
    ' "$LEGACY_SHARE_DATA" "$DATA_DIR"; then
      printf 'migrated_at=%s\nsource=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)" "$LEGACY_SHARE_DATA" > "$MIGRATE_MARKER"
      echo "[entrypoint] legacy FPK data migration completed ($MIGRATE_MARKER)"
    else
      echo "[entrypoint] WARNING: legacy FPK data migration failed; continuing startup without overwriting" >&2
    fi
  fi
fi

IMAGE_PKG_VERSION="$(node -e 'try{const p=require("/opt/amicite/package.json");process.stdout.write(String(p.version||"").trim())}catch{}' 2>/dev/null || true)"
IMAGE_VERSION="${IMAGE_PKG_VERSION:-${AMICITE_VERSION:-}}"
IMAGE_VCS_REF="${AMICITE_VCS_REF:-dev}"
IMAGE_BUILD_DATE="${AMICITE_BUILD_DATE:-unknown}"
IMAGE_WEB="${WX_WEB:-web}"

# Protocol keeps log files open. Rotate with copytruncate under the entrypoint's
# original uid, once per container rather than once per hot-update restart.
if [ -d /var/apps/WxBackup/var/log2 ]; then
  (
    while true; do
      logrotate -s /run/amicite-logrotate.status /etc/amicite-logrotate.conf
      sleep 60
    done
  ) &
  rotate_pid=$!
  trap 'kill "$rotate_pid" 2>/dev/null || true' EXIT
fi

child_pid=""
trap 'if [ -n "$child_pid" ]; then kill -TERM "$child_pid" 2>/dev/null || true; wait "$child_pid" 2>/dev/null || true; fi; exit 0' TERM INT

while true; do
  ENTRY_JS="/opt/amicite/dist/index.js"
  export WX_WEB="$IMAGE_WEB"
  export AMICITE_VERSION="$IMAGE_VERSION"
  export AMICITE_VCS_REF="$IMAGE_VCS_REF"
  export AMICITE_BUILD_DATE="$IMAGE_BUILD_DATE"
  export AMICITE_UPDATE_ACTIVE="0"
  export AMICITE_UPDATE_DIGEST=""

  UPDATE_DIR="$DATA_DIR/app_update"
  if [ -f "$UPDATE_DIR/dist/index.js" ] && [ -f "$UPDATE_DIR/meta.json" ]; then
    USE_UPDATE="$(node -e '
      const fs = require("node:fs");
      function parseSemver(v) {
        const m = String(v || "").trim().replace(/^v/i, "").split("+")[0].match(/^(\d+)\.(\d+)\.(\d+)$/);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
      }
      function cmpSemver(a, b) {
        if (!a || !b) return 0;
        for (let i = 0; i < 3; i += 1) {
          if (a[i] !== b[i]) return a[i] - b[i];
        }
        return 0;
      }
      try {
        const meta = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const imgVer = parseSemver(process.argv[2]);
        let updVerStr = String(meta.version || "").trim();
        try {
          const pkg = JSON.parse(fs.readFileSync(process.argv[4], "utf8"));
          if (pkg && pkg.version) updVerStr = String(pkg.version).trim();
        } catch {}
        const updVer = parseSemver(updVerStr);
        if (imgVer && updVer) {
          const verDiff = cmpSemver(updVer, imgVer);
          if (verDiff <= 0) {
            process.stdout.write("{\"use\":false,\"purge\":true}");
            process.exit(0);
          }
        }
        const imgMs = Date.parse(process.argv[3] || "");
        const updMs = Date.parse(meta.build_date || "");
        if (!Number.isNaN(updMs) && (Number.isNaN(imgMs) || updMs > imgMs)) {
          process.stdout.write(JSON.stringify({
            use: true,
            version: updVerStr || meta.version || "",
            vcs_ref: meta.vcs_ref || "",
            build_date: meta.build_date || "",
            digest: meta.digest || ""
          }));
          process.exit(0);
        }
      } catch {}
      process.stdout.write("{\"use\":false,\"purge\":true}");
    ' "$UPDATE_DIR/meta.json" "$IMAGE_VERSION" "$IMAGE_BUILD_DATE" "$UPDATE_DIR/package.json" 2>/dev/null || echo '{"use":false}')"

    IS_PURGE="$(node -e 'try{console.log(JSON.parse(process.argv[1]).purge?"1":"0")}catch{console.log("0")}' "$USE_UPDATE")"
    if [ "$IS_PURGE" = "1" ]; then
      echo "[entrypoint] removing superseded hot-update bundle ($UPDATE_DIR) in favor of image v${IMAGE_VERSION}"
      rm -rf "$UPDATE_DIR" "$DATA_DIR/app_update.old" "$DATA_DIR/app_update.tmp" "$DATA_DIR/app_update.staging" 2>/dev/null || true
    fi

    IS_USE="$(node -e 'try{console.log(JSON.parse(process.argv[1]).use?"1":"0")}catch{console.log("0")}' "$USE_UPDATE")"
    if [ "$IS_USE" = "1" ]; then
      if [ ! -e "$UPDATE_DIR/node_modules" ] && [ -d "/opt/amicite/node_modules" ]; then
        ln -sfn /opt/amicite/node_modules "$UPDATE_DIR/node_modules"
      fi
      ENTRY_JS="$UPDATE_DIR/dist/index.js"
      if [ -d "$UPDATE_DIR/web" ]; then
        export WX_WEB="$UPDATE_DIR/web"
      fi
      UPD_VERSION="$(node -e 'console.log(JSON.parse(process.argv[1]).version||"")' "$USE_UPDATE")"
      if [ -n "$UPD_VERSION" ]; then
        export AMICITE_VERSION="$UPD_VERSION"
      fi
      export AMICITE_VCS_REF="$(node -e 'console.log(JSON.parse(process.argv[1]).vcs_ref||"")' "$USE_UPDATE")"
      export AMICITE_BUILD_DATE="$(node -e 'console.log(JSON.parse(process.argv[1]).build_date||"")' "$USE_UPDATE")"
      export AMICITE_UPDATE_DIGEST="$(node -e 'console.log(JSON.parse(process.argv[1]).digest||"")' "$USE_UPDATE")"
      export AMICITE_UPDATE_ACTIVE="1"
    fi
  fi

  DROP_USER=""
  if [ "$(id -u)" = "0" ] && [ "${AMICITE_RUN_AS_ROOT:-0}" != "1" ] && command -v su-exec >/dev/null 2>&1; then
    chown node:node "$DATA_DIR" "$DATA_DIR/accounts" "$DATA_DIR/media_cache" 2>/dev/null || true
    if ! su-exec node:node sh -c '
      for path in "$@"; do
        if [ -e "$path" ] && [ ! -w "$path" ]; then exit 1; fi
      done
      exit 0
    ' _ "$DATA_DIR"/meta.db* "$DATA_DIR"/accounts/*.db "$DATA_DIR/media_cache" "$UPDATE_DIR" "$MIGRATE_MARKER" 2>/dev/null; then
      chown -R node:node "$DATA_DIR" 2>/dev/null || true
    fi
    if su-exec node:node sh -c 'test -w "$1"' _ "$DATA_DIR" 2>/dev/null; then
      if [ ! -S /var/run/docker.sock ]; then
        if [ ! -d /protocol-shares ] || su-exec node:node sh -c 'test -r /protocol-shares && test -w /protocol-shares' 2>/dev/null; then
          DROP_USER="node:node"
        fi
      elif su-exec node:node sh -c 'test -r /var/run/docker.sock && test -w /var/run/docker.sock' 2>/dev/null; then
        DROP_USER="node:node"
      else
        SOCK_GID="$(stat -c '%g' /var/run/docker.sock 2>/dev/null || echo "")"
        if [ -n "$SOCK_GID" ] && su-exec "node:${SOCK_GID}" sh -c 'test -r /var/run/docker.sock && test -w /var/run/docker.sock && test -w "$1"' _ "$DATA_DIR" 2>/dev/null; then
          DROP_USER="node:${SOCK_GID}"
        fi
      fi
    fi
  fi

  if [ -n "$DROP_USER" ]; then
    echo "[entrypoint] starting amicite business service as $DROP_USER ($ENTRY_JS, v${AMICITE_VERSION})"
    su-exec "$DROP_USER" node --no-warnings=ExperimentalWarning "$ENTRY_JS" &
  else
    if [ "$(id -u)" = "0" ] && [ "${AMICITE_RUN_AS_ROOT:-0}" != "1" ]; then
      echo "[entrypoint] WARNING: privilege drop to node user failed (data dir / protocol-shares / docker.sock permission check), running as root. Check volume ownership/permissions." >&2
    fi
    echo "[entrypoint] starting amicite business service ($ENTRY_JS, v${AMICITE_VERSION})"
    node --no-warnings=ExperimentalWarning "$ENTRY_JS" &
  fi
  child_pid="$!"
  wait "$child_pid"
  rc="$?"
  child_pid=""

  if [ "$rc" -eq 42 ]; then
    echo "[entrypoint] self-update restart requested (exit 42), relaunching..."
    continue
  fi
  exit "$rc"
done
