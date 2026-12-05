#!/data/data/com.termux/files/usr/bin/bash
# The APK installs this bundled helper in the Termux user's private home.
set -u
umask 077
state="$HOME/.local/lib/hotdog-bridge"
pidfile="$state/child"
request="$state/start-request"

start_tick() {
    local stat
    IFS= read -r stat < "/proc/$1/stat" || return 1
    stat="${stat##*) }"
    set -- $stat
    [ "${1:-Z}" != Z ] && [ -n "${20:-}" ] && printf '%s\n' "${20}"
}

read_child() {
    local recorded
    IFS=' ' read -r pid recorded < "$pidfile" || return 1
    [[ "$pid" =~ ^[1-9][0-9]*$ && "$recorded" =~ ^[0-9]+$ ]] || return 1
    [ "$(start_tick "$pid" 2>/dev/null)" = "$recorded" ] && kill -0 "$pid" 2>/dev/null
}

read_request() {
    local deadline
    IFS=' ' read -r ticket deadline < "$request" || return 1
    [[ "$ticket" =~ ^[0-9a-f-]{36}$ && "$deadline" =~ ^[0-9]+$ ]] || return 1
    [ "$deadline" -ge "$(date +%s)" ]
}

if [ -f "$HOME/hotdog/toolrj.py" ] && command -v python >/dev/null 2>&1; then
    command=(python "$HOME/hotdog/toolrj.py")
elif [ -x "$PREFIX/bin/hotdog" ]; then
    command=("$PREFIX/bin/hotdog")
else
    printf '%s\n' unavailable
    exit 0
fi

if ! command -v flock >/dev/null 2>&1; then
    printf '%s\n' unavailable
    exit 0
fi
exec 9>"$state/lock" || exit 1
flock -w 3 9 || exit 1

case "${1:-}" in
    arm)
        [[ "${2:-}" =~ ^[0-9a-f-]{36}$ ]] || exit 1
        if read_child 2>/dev/null; then
            printf '%s\n' running
        elif read_request 2>/dev/null; then
            printf '%s\n' starting
        else
            printf '%s %s\n' "$2" "$(( $(date +%s) + 20 ))" > "$request" || exit 1
            printf '%s\n' armed
        fi
        ;;
    start)
        read_request 2>/dev/null && [ "$ticket" = "${2:-}" ] || exit 0
        rm -f "$request" || exit 1
        if read_child 2>/dev/null; then
            printf '%s\n' running
            exit 0
        fi
        tick="$(start_tick "$$")" || exit 1
        printf '%s %s\n' "$$" "$tick" > "$pidfile" || exit 1
        exec 9>&-
        # Keep the actual process in this Termux user's terminal and PID.
        export HOTDOG_NO_SU=1
        cd "$HOME/hotdog" || exit 1
        exec "${command[@]}"
        ;;
    status)
        if read_child 2>/dev/null; then
            printf '%s\n' running
        elif read_request 2>/dev/null; then
            printf '%s\n' starting
        else
            printf '%s\n' stopped
        fi
        ;;
    stop)
        rm -f "$request" || exit 1
        if read_child 2>/dev/null; then
            kill -INT "$pid" 2>/dev/null || exit 1
            for _ in 1 2 3 4 5 6 7 8; do
                sleep .25
                if ! read_child 2>/dev/null; then break; fi
            done
            if read_child 2>/dev/null; then
                kill -TERM "$pid" 2>/dev/null || exit 1
                sleep .5
            fi
        fi
        if read_child 2>/dev/null; then
            printf '%s\n' stopping
        else
            printf '%s\n' stopped
        fi
        ;;
    *) exit 1 ;;
esac
