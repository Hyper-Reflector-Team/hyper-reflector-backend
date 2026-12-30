#!/usr/bin/env bash
# Everyday server commands. See usage() below, or run it without arguments.
set -euo pipefail

SCRIPT="$(readlink -f "${BASH_SOURCE[0]}")"
REPO="$(dirname "$(dirname "$SCRIPT")")"
APP_USER=runner
PORTS=(8080 3004)
# Points at the last commit that was deployed and came up healthy.
DEPLOYED=refs/deployed/last

usage() {
    cat <<'TEXT'
hr update            pull, build, and restart whatever changed (--force restarts everything)
hr restart [name]    restart every service, or just the ones named
hr status            show the services and the deployed version
hr logs [name]       follow the logs (Ctrl+C to stop)
hr check             check that everything is running
TEXT
}

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

# The services belong to APP_USER's pm2. Started from root's pm2 they would run twice.
run_pm2() {
    if [ "$(id -un)" = "$APP_USER" ]; then
        (cd "$REPO" && pm2 "$@")
    else
        # A clean environment, so nothing of root's ends up in the services. Not a login shell: that runs the user's profile.
        local home
        home="$(getent passwd "$APP_USER" | cut -d: -f6)"
        (cd "$REPO" && runuser -u "$APP_USER" -- env -i HOME="$home" USER="$APP_USER" LOGNAME="$APP_USER" \
            PATH="$PATH" TERM="${TERM:-dumb}" LANG="${LANG:-C.UTF-8}" pm2 "$@")
    fi
}

repo_git() { git -c safe.directory="$REPO" -C "$REPO" "$@"; }

all_services() { (cd "$REPO" && node -p "require('./ecosystem.config.js').apps.map((app) => app.name).join(' ')"); }

# One line per service: name, status and how often it has restarted.
service_states() {
    run_pm2 jlist | node -e '
        let text = ""
        process.stdin.on("data", (data) => (text += data)).on("end", () => {
            const apps = JSON.parse(text.slice(text.search(/\[(\{|\])/)))
            for (const { name, pm2_env } of apps) console.log(name, pm2_env.status, pm2_env.restart_time)
        })'
}

ports_open() {
    local port
    for port in "${PORTS[@]}"; do
        (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null || return 1
    done
}

all_online() {
    local name
    for name in $(all_services); do grep -q "^$name online " <<<"$1" || return 1; done
}

check_health() {
    say "Checking the services"
    local before after attempt
    for attempt in $(seq 15); do
        before="$(service_states)"
        if all_online "$before" && ports_open; then
            # A service that crashes on start looks fine for a moment, then its restart count goes up.
            sleep 4
            after="$(service_states)"
            if [ "$before" = "$after" ] && ports_open; then
                echo "Everything is running."
                return 0
            fi
        fi
        sleep 1
    done
    service_states
    ports_open || echo "Not answering on every port (${PORTS[*]})."
    return 1
}

restart_services() {
    local known names name
    known=" $(all_services) "
    names="${*:-$known}"
    for name in $names; do [[ "$known" == *" $name "* ]] || fail "unknown service '$name'. Pick from:$known"; done
    names="$(xargs <<<"$names" | tr ' ' ',')"
    say "Restarting $names"
    run_pm2 startOrRestart ecosystem.config.js --only "$names" --update-env >/dev/null
    if ! check_health; then
        run_pm2 logs --nostream --lines 25 || true
        fail "something did not come up, see the logs above"
    fi
    run_pm2 save >/dev/null
}

update() {
    local force="${1:-}" last changed
    [[ -z "$force" || "$force" == --force ]] || fail "unknown option '$force'"
    exec 9>/var/lock/hyper-reflector-update.lock
    flock -n 9 || fail "another update is already running"

    last="$(repo_git rev-parse -q --verify "$DEPLOYED" || true)"
    say "Pulling $(repo_git branch --show-current)"
    repo_git pull --ff-only

    if [ -z "$force" ] && [ "$last" = "$(repo_git rev-parse HEAD)" ]; then
        say "Already up to date, nothing to restart. Use --force to rebuild anyway."
        return
    fi
    # Without a known last version, treat everything as changed.
    changed="$([ -n "$last" ] && [ -z "$force" ] && repo_git diff --name-only "$last" HEAD || echo everything)"

    if [ ! -d "$REPO/node_modules" ] || grep -qE '^(everything|package(-lock)?\.json)$' <<<"$changed"; then
        say "Installing packages"
        (cd "$REPO" && npm install --no-save --no-audit --no-fund)
    fi

    say "Building"
    (cd "$REPO" && npm run build) || fail "the build failed, so nothing was restarted"

    if grep -qE '^(everything|ecosystem\.config\.js|src/util-servers/.*|src/shared/match-ticket\.js|deploy/mediamtx\.yml)$' <<<"$changed"; then
        restart_services
    else
        restart_services express sockets
    fi
    repo_git update-ref "$DEPLOYED" HEAD
    say "Deployed $(repo_git log -1 --format='%h %s')"
}

main() {
    local command="${1:-}"
    shift || true
    case "$command" in
        update)
            [ "$(id -u)" -eq 0 ] || exec sudo bash "$SCRIPT" update "$@"
            update "$@"
            ;;
        restart) restart_services "$@" ;;
        status)
            run_pm2 list
            echo "Code: $(repo_git log -1 --format='%h %s (%ar)')"
            ;;
        logs) run_pm2 logs "$@" ;;
        check) check_health || fail "not everything is running" ;;
        *) usage ;;
    esac
}

# Pulling can replace this file while it runs, so bash has to have read all of it first.
main "$@"
exit
