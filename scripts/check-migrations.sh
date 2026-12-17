#!/bin/sh
# Fails if a migration that exists in the base commit was modified, renamed or deleted.
# Usage: scripts/check-migrations.sh <base-ref>
set -eu

base=${1:?usage: check-migrations.sh <base-ref>}
changed=$(git diff --no-renames --diff-filter=a --name-only "$base" -- src/db/migrations)

if [ -n "$changed" ]; then
  echo "Applied migrations are immutable. Add a new migration instead of changing:"
  echo "$changed"
  exit 1
fi
echo "No existing migration was changed"
