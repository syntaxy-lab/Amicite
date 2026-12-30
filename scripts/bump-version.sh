#!/usr/bin/env bash
set -euo pipefail

# 统一管理与校验项目版本号（app/package.json、app/client/package.json、lockfile、fnOS FPK manifest 与 releaseNotes.ts）
# 用法:
#   ./scripts/bump-version.sh [patch|minor|major|X.Y.Z]
#   ./scripts/bump-version.sh --sync-manifest
#   ./scripts/bump-version.sh --check

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

exec node - "$ROOT_DIR" "$@" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';

const [, , rootDir, arg = 'patch'] = process.argv;

const appPkgPath = path.join(rootDir, 'app/package.json');
const clientPkgPath = path.join(rootDir, 'app/client/package.json');
const appLockPath = path.join(rootDir, 'app/package-lock.json');
const clientLockPath = path.join(rootDir, 'app/client/package-lock.json');
const manifestPath = path.join(rootDir, 'deploy/fnos/fpk/manifest');
const composePath = path.join(rootDir, 'deploy/fnos/fpk/app/docker/docker-compose.yaml');
function pinnedCompose(version) {
  const raw = fs.readFileSync(composePath, 'utf8');
  const next = raw.replace(/amicite-allinone:[\w.-]+/g, 'amicite-allinone:' + version);
  if (next.split('amicite-allinone:' + version).length !== 3) throw new Error('FPK image settings missing');
  return { raw, next };
}
function updatePinnedCompose(version, updated) {
  const { raw, next } = pinnedCompose(version);
  if (raw === next) return;
  fs.writeFileSync(composePath, next);
  updated.push('deploy/fnos/fpk/app/docker/docker-compose.yaml');
}
const releaseNotesPath = path.join(rootDir, 'app/client/src/lib/releaseNotes.ts');

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonPreservingIndent(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function parseSemver(ver) {
  const m = String(ver).trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function readManifestVersion(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const m = raw.match(/^version\s*=\s*(.+)$/m);
  return m ? m[1].trim() : null;
}

function readLatestReleaseNoteVersion(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const m = raw.match(/RELEASE_NOTES[\s\S]*?version:\s*"([^"]+)"/);
  return m ? m[1].trim() : null;
}

function updatePackageVersion(filePath, nextVersion) {
  if (!fs.existsSync(filePath)) return false;
  const json = readJson(filePath);
  if (json.version === nextVersion) return false;
  json.version = nextVersion;
  writeJsonPreservingIndent(filePath, json);
  return true;
}

function updateLockfileVersion(filePath, nextVersion) {
  if (!fs.existsSync(filePath)) return false;
  const json = readJson(filePath);
  let changed = false;
  if (json.version !== nextVersion) {
    json.version = nextVersion;
    changed = true;
  }
  if (json.packages && json.packages[''] && json.packages[''].version !== nextVersion) {
    json.packages[''].version = nextVersion;
    changed = true;
  }
  if (changed) {
    writeJsonPreservingIndent(filePath, json);
  }
  return changed;
}

function updateManifestVersion(filePath, nextVersion) {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8');
  const next = raw.replace(/^(version\s*=\s*).*$/m, `$1${nextVersion}`);
  if (next === raw) return false;
  fs.writeFileSync(filePath, next, 'utf8');
  return true;
}

const currentVersion = String(readJson(appPkgPath).version || '').trim();
const parsed = parseSemver(currentVersion);
if (!parsed) {
  console.error(`Invalid current version in app/package.json: "${currentVersion}" (expected X.Y.Z)`);
  process.exit(1);
}

if (arg === '--check') {
  const mismatches = [];
  const { raw, next } = pinnedCompose(currentVersion);
  if (raw !== next) mismatches.push('FPK compose image tag');
  const clientVer = fs.existsSync(clientPkgPath) ? String(readJson(clientPkgPath).version || '').trim() : '(missing)';
  if (clientVer !== currentVersion) {
    mismatches.push(`app/client/package.json (${clientVer} !== ${currentVersion})`);
  }
  const manifestVer = readManifestVersion(manifestPath) ?? '(missing)';
  if (manifestVer !== currentVersion) {
    mismatches.push(`deploy/fnos/fpk/manifest (${manifestVer} !== ${currentVersion})`);
  }
  const releaseNoteVer = readLatestReleaseNoteVersion(releaseNotesPath) ?? '(missing)';
  if (releaseNoteVer !== currentVersion) {
    mismatches.push(`app/client/src/lib/releaseNotes.ts (${releaseNoteVer} !== ${currentVersion})`);
  }
  if (mismatches.length > 0) {
    console.error(`Version drift detected against app/package.json (${currentVersion}):\n  - ${mismatches.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(`Version check passed: ${currentVersion} aligned across package.json, client/package.json, FPK manifest, and releaseNotes.ts.`);
  process.exit(0);
}

if (arg === '--sync-manifest') {
  const updated = [];
  if (updatePackageVersion(clientPkgPath, currentVersion)) updated.push('app/client/package.json');
  if (updateLockfileVersion(appLockPath, currentVersion)) updated.push('app/package-lock.json');
  if (updateLockfileVersion(clientLockPath, currentVersion)) updated.push('app/client/package-lock.json');
  if (updateManifestVersion(manifestPath, currentVersion)) updated.push('deploy/fnos/fpk/manifest');
  updatePinnedCompose(currentVersion, updated);
  if (updated.length > 0) {
    console.log(`Synced version ${currentVersion} -> ${updated.join(', ')}`);
  } else {
    console.log(`Version ${currentVersion} already in sync across all files.`);
  }
  process.exit(0);
}

let nextVersion;
if (arg === 'patch') {
  nextVersion = `${parsed[0]}.${parsed[1]}.${parsed[2] + 1}`;
} else if (arg === 'minor') {
  nextVersion = `${parsed[0]}.${parsed[1] + 1}.0`;
} else if (arg === 'major') {
  nextVersion = `${parsed[0] + 1}.0.0`;
} else if (parseSemver(arg)) {
  nextVersion = arg.trim();
} else {
  console.error(`Unsupported version argument: "${arg}". Use patch | minor | major | X.Y.Z | --sync-manifest | --check`);
  process.exit(1);
}

const changedFiles = [];
if (updatePackageVersion(appPkgPath, nextVersion)) changedFiles.push('app/package.json');
if (updatePackageVersion(clientPkgPath, nextVersion)) changedFiles.push('app/client/package.json');
if (updateLockfileVersion(appLockPath, nextVersion)) changedFiles.push('app/package-lock.json');
if (updateLockfileVersion(clientLockPath, nextVersion)) changedFiles.push('app/client/package-lock.json');
if (updateManifestVersion(manifestPath, nextVersion)) changedFiles.push('deploy/fnos/fpk/manifest');
updatePinnedCompose(nextVersion, changedFiles);

console.log(`Version bumped: ${currentVersion} -> ${nextVersion}`);
if (changedFiles.length > 0) {
  console.log(`Updated files:\n  - ${changedFiles.join('\n  - ')}`);
}
NODE
