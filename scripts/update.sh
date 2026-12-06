#!/usr/bin/env sh
# Update Hatch: pull the newest main, restart the server, refresh the widgets this instance uses.
# Usage: scripts/update.sh [--no-pull] [--no-restart] [--no-widgets] [--dry-run]
# Settings come from the environment or from a shell-style config file outside the repo
# ($HATCH_UPDATE_CONFIG, else ${XDG_CONFIG_HOME:-~/.config}/hatch/update.conf); the environment wins:
#   HATCH_REPO             checkout to update (default: the checkout this script lives in)
#   HATCH_BRANCH           branch to pull (default: main); the checkout must be on it
#   HATCH_REMOTE           remote to pull from (default: origin)
#   HATCH_UPDATE_RESTART   command that restarts the server (default: hatch-server restart)
#   HATCH_UPDATE_WIDGETS   command that refreshes widgets (default: hatch-server update-widgets --all)
# HATCH_STATE is passed through to both commands as usual (default state dir: ~/.hatch).
set -eu

pull=1; restart=1; widgets=1; dry=0
while [ $# -gt 0 ]; do
  case "$1" in
    --no-pull) pull=0 ;; --no-restart) restart=0 ;; --no-widgets) widgets=0 ;; --dry-run) dry=1 ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

# keep environment values over the config file
env_repo="${HATCH_REPO-}"; env_branch="${HATCH_BRANCH-}"; env_remote="${HATCH_REMOTE-}"; env_restart="${HATCH_UPDATE_RESTART-}"; env_widgets="${HATCH_UPDATE_WIDGETS-}"
conf="${HATCH_UPDATE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/hatch/update.conf}"
# shellcheck disable=SC1090
[ -f "$conf" ] && . "$conf"
here="$(cd "$(dirname "$0")/.." && pwd -P)"
repo="${env_repo:-${HATCH_REPO:-$here}}"; branch="${env_branch:-${HATCH_BRANCH:-main}}"; remote="${env_remote:-${HATCH_REMOTE:-origin}}"
restart_cmd="${env_restart:-${HATCH_UPDATE_RESTART:-hatch-server restart}}"
widgets_cmd="${env_widgets:-${HATCH_UPDATE_WIDGETS:-hatch-server update-widgets --all}}"

run() { echo "+ $*"; [ "$dry" = 1 ] || sh -c "$*"; }

if [ "$pull" = 1 ]; then
  [ -d "$repo/.git" ] || [ -f "$repo/.git" ] || { echo "$repo is not a git checkout; set HATCH_REPO" >&2; exit 1; }
  current="$(git -C "$repo" rev-parse --abbrev-ref HEAD)"
  [ "$current" = "$branch" ] || { echo "$repo is on '$current', not '$branch'; switch branches or set HATCH_BRANCH" >&2; exit 1; }
  before="$(git -C "$repo" rev-parse --short HEAD)"
  echo "+ git -C $repo pull --ff-only $remote $branch"
  [ "$dry" = 1 ] || git -C "$repo" pull --ff-only "$remote" "$branch" || { echo "pull failed (local changes or diverged history?); fix that and rerun" >&2; exit 1; }
  echo "updated $before -> $(git -C "$repo" rev-parse --short HEAD)"
fi
[ "$restart" = 1 ] && run "$restart_cmd"
# widgets are refreshed after the restart so the new server code is what runs; update-widgets also works while it runs
[ "$widgets" = 1 ] && run "$widgets_cmd"
echo "done"
