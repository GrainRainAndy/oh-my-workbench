#!/usr/bin/env bash
set -euo pipefail

tag="$1"
output="$2"
[[ "$tag" =~ ^[a-z][a-z0-9-]*-v[0-9][a-zA-Z0-9.+-]*$ ]]
shopt -s nullglob
packages=("$output"/*.omwplugin)
[[ ${#packages[@]} -eq 1 ]]
files=("${packages[0]}" "$output/SHA256SUMS" "$output/release-record.json" "$output/CHANGELOG.md")
for file in "${files[@]}"; do
  [[ -s "$file" ]]
done

if ! existing="$(gh release view "$tag" --json isDraft,assets 2>/dev/null)"; then
  gh release create "$tag" --verify-tag --draft --title "$tag" --notes-file "$output/CHANGELOG.md"
  existing="$(gh release view "$tag" --json isDraft,assets)"
fi
[[ "$(jq -r .isDraft <<< "$existing")" == true ]]
check="$(mktemp -d)"
trap 'rm -rf "$check"' EXIT
jq -r '.assets[].name' <<< "$existing" > "$check/remote-assets"
while IFS= read -r asset; do
  found=false
  for file in "${files[@]}"; do
    if [[ "${file##*/}" == "$asset" ]]; then found=true; break; fi
  done
  [[ "$found" == true ]]
done < "$check/remote-assets"
for file in "${files[@]}"; do
  asset="${file##*/}"
  if grep -Fxq -- "$asset" "$check/remote-assets"; then
    gh release download "$tag" --pattern "$asset" --dir "$check"
    cmp "$file" "$check/$asset"
  else
    gh release upload "$tag" "$file"
    gh release download "$tag" --pattern "$asset" --dir "$check"
    cmp "$file" "$check/$asset"
  fi
done
(cd "$check" && sha256sum -c SHA256SUMS)
npm exec --offline -- omw-plugin verify "$check/${packages[0]##*/}"
gh release edit "$tag" --draft=false
