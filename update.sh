#!/usr/bin/env sh
# Update Hatch: pull the newest main, restart the server, refresh widgets. Run from the repo root: ./update.sh
set -eu
[ -e .git ] && [ -f update.sh ] || { echo "run ./update.sh from the Hatch repo root" >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "not on main" >&2; exit 1; }
before=$(git rev-parse --short HEAD)
git pull --ff-only origin main
echo "updated $before -> $(git rev-parse --short HEAD)"
hatch-server restart
# after the restart, so the new server code is what runs
hatch-server update-widgets --all
echo done
