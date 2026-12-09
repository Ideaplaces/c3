#!/usr/bin/env bash
# Prints the commit the lint baseline and the comment gate compare with.
# Spec: https://docs.ideaplaces.com/way-of-working/checks-over-prose (Baselines)
#
# A pull request compares with its base. A push compares with the head of the last green run of
# WORKFLOW on BRANCH, so a cancelled run, a push the workflow skipped (paths-ignore) or a force push
# is still covered by the next run; with no reachable green run, everything since the gates is judged. Never older than the commit that added lint/baseline.json: what
# came before the gates is not judged by them. Needs a checkout with fetch-depth 0.
set -u

landing=$(git log --diff-filter=A --format=%H -- lint/baseline.json | tail -1)

if [ -n "${PR_BASE:-}" ]; then
  base="$PR_BASE"
else
  base=""
  if [ -n "${GH_TOKEN:-}" ] && [ -n "${WORKFLOW:-}" ]; then
    base=$(gh run list --workflow "$WORKFLOW" --branch "${BRANCH:-main}" --status success --limit 1 --json headSha --jq '.[0].headSha // empty' 2>/dev/null || true)
  fi
  if [ -z "$base" ] || ! git cat-file -e "${base}^{commit}" 2>/dev/null || ! git merge-base --is-ancestor "$base" HEAD 2>/dev/null; then
    echo "::warning::No green run of ${WORKFLOW:-this workflow} that HEAD descends from; comparing with the commit that added the gates." >&2
    base="${landing:-$(git rev-parse HEAD^1)}"
  fi
fi

if [ -n "$landing" ] && ! git merge-base --is-ancestor "$landing" "$base" 2>/dev/null; then
  base="$landing"
fi

echo "$base"
