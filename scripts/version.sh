#!/usr/bin/env bash
# Derive APP_VERSION, GIT_SHA, BUILD_DATE, IMAGE_SOURCE from git state.
# Can be sourced (`source scripts/version.sh`) or executed (`bash scripts/version.sh --github-output`).

_amicite_repo_root="${REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"

GIT_SHA="${GIT_SHA:-$(git -C "$_amicite_repo_root" rev-parse --short=7 HEAD 2>/dev/null || date +%Y%m%d%H%M%S)}"
BUILD_DATE="${BUILD_DATE:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
IMAGE_SOURCE="${IMAGE_SOURCE:-$(git -C "$_amicite_repo_root" remote get-url origin 2>/dev/null || echo 'https://github.com/syntaxy-lab/Amicite')}"

if [ -z "${APP_VERSION:-}" ]; then
  _exact_tag="$(git -C "$_amicite_repo_root" describe --tags --exact-match --match 'v[0-9]*' HEAD 2>/dev/null || true)"
  if [ -n "$_exact_tag" ]; then
    APP_VERSION="${_exact_tag#v}"
  else
    _pkg_ver="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$_amicite_repo_root/app/package.json" 2>/dev/null | head -n 1)"
    APP_VERSION="${_pkg_ver:-0.1.0}"
  fi
fi

export APP_VERSION GIT_SHA BUILD_DATE IMAGE_SOURCE

if [ "${1:-}" = "--github-output" ] && [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "app_version=${APP_VERSION}"
    echo "vcs_ref=${GIT_SHA}"
    echo "build_date=${BUILD_DATE}"
    echo "image_source=${IMAGE_SOURCE}"
  } >> "$GITHUB_OUTPUT"
elif [ "${1:-}" = "--print" ]; then
  printf '%s\n' "$APP_VERSION"
fi
