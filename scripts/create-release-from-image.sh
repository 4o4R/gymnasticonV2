#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/create-release-from-image.sh <tag> <asset-directory> [--draft]

Creates a GitHub release, or updates an existing one, with both Raspberry Pi
images.

The asset directory must contain the images produced by build-release-images.sh:
  Gymnasticon-modern-<tag>.img.xz
  Gymnasticon-legacy-<tag>.img.xz

If matching .sha256 files are present in the asset directory, they are verified
locally before upload and are not attached to the GitHub release.
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if [[ $# -lt 2 || $# -gt 3 ]]; then
  usage >&2
  exit 1
fi

tag="$1"
asset_dir="$2"
draft_flag="${3:-}"

if [[ "${draft_flag}" != "" && "${draft_flag}" != "--draft" ]]; then
  echo "Unknown option: ${draft_flag}" >&2
  usage >&2
  exit 1
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI (gh) is required. Install it and run 'gh auth login'." >&2
  exit 1
fi

if ! command -v sha256sum >/dev/null 2>&1; then
  echo "sha256sum is required to verify release assets." >&2
  exit 1
fi

if [[ ! -d "${asset_dir}" ]]; then
  echo "Asset directory not found: ${asset_dir}" >&2
  exit 1
fi

asset_dir="$(cd "${asset_dir}" && pwd)"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo_slug="${GH_REPO:-}"
if [[ -z "${repo_slug}" ]]; then
  origin_url="$(git -C "${repo_root}" config --get remote.origin.url 2>/dev/null || true)"
  repo_slug="$(printf '%s' "${origin_url}" | sed -nE 's#^(https://|git@|ssh://git@)github\.com[/:]([^/]+/[^/]+?)(\.git)?$#\2#p')"
fi
repo_slug="${repo_slug:-4o4R/gymnasticonV2}"
assets=()

for variant in modern legacy; do
  image_name="Gymnasticon-${variant}-${tag}.img.xz"
  checksum_name="${image_name}.sha256"

  if [[ ! -f "${asset_dir}/${image_name}" ]]; then
    echo "Missing ${variant} release image in ${asset_dir}." >&2
    exit 1
  fi

  if [[ -f "${asset_dir}/${checksum_name}" ]]; then
    if ! (cd "${asset_dir}" && sha256sum --check --status "${checksum_name}"); then
      echo "Checksum verification failed for ${image_name}." >&2
      exit 1
    fi
  fi

  assets+=("${asset_dir}/${image_name}")
done

if gh release view "${tag}" --repo "${repo_slug}" >/dev/null 2>&1; then
  echo "Updating existing release ${tag} on ${repo_slug}..."
  gh release upload "${tag}" "${assets[@]}" --repo "${repo_slug}" --clobber
else
  create_args=(
    "${tag}"
    "${assets[@]}"
    --repo "${repo_slug}"
    --verify-tag
    --title "${tag}"
    --generate-notes
  )
  if [[ "${draft_flag}" == "--draft" ]]; then
    create_args+=(--draft)
  fi

  echo "Creating release ${tag} on ${repo_slug}..."
  gh release create "${create_args[@]}"
fi

release_url="$(gh release view "${tag}" --repo "${repo_slug}" --json url --jq .url)"
echo "Published ${release_url}"
