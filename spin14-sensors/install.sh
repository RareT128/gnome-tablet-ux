#!/bin/bash
# Installs the sensor service for the Acer Aspire 3 Spin 14 (A3SP14-31PT).
#
#   sudo spin14-sensors/install.sh               install it, or an update of it
#   sudo spin14-sensors/install.sh --uninstall   remove it
#
# Build the program first, as yourself and without sudo (see README.md).
# If anything goes wrong on the way, what was there before is put back.

set -uo pipefail
umask 022

ROOT=${SPIN14_ROOT:-}   # only for trying this script out in a folder; sudo does not let it through
HERE=$(dirname "$(readlink -f "$0")")
BUILT=$HERE/target/release/spin14-sensors
# The program, its unit, and the list of kernel modules to load at boot.
INSTALLED=(
    "$ROOT/usr/local/sbin/spin14-sensors"
    "$ROOT/etc/systemd/system/spin14-sensors.service"
    "$ROOT/etc/modules-load.d/spin14-sensors.conf"
)
LIB=$ROOT/usr/local/lib/spin14-sensors      # only root can write here, and only this script does
RUN=$ROOT/run/spin14-sensors
changing=''             # set while there is something to put back; "started" once the new program runs
why=''

say() { echo "$*" 2>/dev/null || :; }       # the terminal may be gone

fail() {
    trap '' INT TERM HUP
    say "ERROR: $*"
    if [ -z "$changing" ]; then
        clean "$LIB/new" "$LIB/previous.part" ${kept:+"$LIB/previous"}
        say "The sensor service has not been changed."
        exit 1
    fi
    [ "$changing" != started ] ||
        journalctl -q -b -u spin14-sensors -n 5 --no-pager -o cat 2>/dev/null | sed 's/^/    | /'
    say "Putting back what was there before..."
    if put_back; then
        clean "$LIB/new" "$LIB/previous"
        say "Done: everything is as it was."
        exit 1
    fi
    say "That does not work either: $why."
    say "This may tell more: journalctl -b -u spin14-sensors -u iio-sensor-proxy -n 40"
    exit 2
}

clean() {
    rm -rf "$@"
    rmdir "$LIB" 2>/dev/null
}

# Copies what is installed now, and notes whether it runs and starts at boot. A copy that is there
# already stays: it is only left if a run was killed half-way, and then it is the good one.
keep() {
    local file
    [ -e "$LIB/previous" ] && return
    rm -rf "$LIB/previous.part" && mkdir "$LIB/previous.part" || return 1
    for file in "${INSTALLED[@]}"; do
        [ ! -e "$file" ] || cp -p "$file" "$LIB/previous.part/" || return 1
    done
    systemctl -q is-enabled spin14-sensors 2>/dev/null && touch "$LIB/previous.part/enabled"
    case $(systemctl is-active spin14-sensors) in
        active | activating) touch "$LIB/previous.part/running" ;;
    esac
    kept=1      # by this run, so if it ends before anything is changed, the copy can go
    mv "$LIB/previous.part" "$LIB/previous"
}

# Makes the installed files the same as those in a folder; what is not in the folder is removed.
# A new file is complete before it takes the place of the old one.
put() {
    local file from
    for file in "${INSTALLED[@]}"; do
        from=$1/${file##*/}
        if [ -e "$from" ]; then
            mkdir -p "${file%/*}" && cp -p "$from" "$file.new" && mv -f "$file.new" "$file" || return 1
            restorecon "$file" 2>/dev/null || :
        else
            rm -f "$file" "$file.new" || return 1
        fi
    done
}

# iio-sensor-proxy, which tells GNOME that there is an accelerometer at all, leaves when ours goes. The
# next one starts it again, but not if it is still on its way out at that moment.
stop_service() {
    systemctl stop spin14-sensors 2>/dev/null
    for _ in {1..30}; do
        systemctl -q is-active iio-sensor-proxy || break
        sleep 0.1
    done
}

reload() {
    systemctl daemon-reload
    systemctl reset-failed spin14-sensors iio-sensor-proxy 2>/dev/null
}

start_service() {
    reload
    systemctl start spin14-sensors
}

# Connects as the user, like the shell will.
first_line() {
    timeout 5 setpriv --reuid="${SUDO_UID:-0}" --regid="${SUDO_GID:-0}" --clear-groups python3 -I -c '
import socket, sys
s = socket.socket(socket.AF_UNIX)
s.settimeout(2)
s.connect(sys.argv[1])
print(s.makefile().readline().strip())' "$RUN/motion.sock" 2>/dev/null
}

# Prints what is wrong, nothing if all is well.
problem() {
    systemctl -q is-active spin14-sensors || { echo "the service is not running"; return; }
    grep -qs 'Spin14 Accelerometer' "$ROOT/proc/bus/input/devices" || { echo "the kernel does not list the accelerometer"; return; }
    grep -qs 'Spin14 Tablet Mode Switch' "$ROOT/proc/bus/input/devices" || { echo "the kernel does not list the tablet mode switch"; return; }
    [ -S "$RUN/motion.sock" ] || { echo "there is no socket"; return; }
    ! command -v python3 >/dev/null || first_line | grep -Eqx '[01]( -?[0-9.]+){6}' || { echo "the socket says nothing"; return; }
    grep -Eqsx 'laptop|tablet' "$RUN/mode" || { echo "the service does not say which mode it is in"; return; }
    systemctl -q is-active iio-sensor-proxy || { echo "iio-sensor-proxy is not running"; return; }
    busctl get-property net.hadess.SensorProxy /net/hadess/SensorProxy net.hadess.SensorProxy \
        HasAccelerometer 2>/dev/null | grep -q true || { echo "iio-sensor-proxy does not see the accelerometer"; return; }
}

# Waits until all is well, then watches that it stays so. Sets $why if not.
works() {
    local start=$SECONDS pid nudged=''
    while why=$(problem); [ -n "$why" ]; do
        [ $((SECONDS - start)) -lt 12 ] || return 1
        if [ -z "$nudged" ] && [ $((SECONDS - start)) -ge 4 ]; then
            nudged=1
            systemctl start iio-sensor-proxy 2>/dev/null
        fi
        sleep 0.5
    done
    pid=$(systemctl show -P MainPID spin14-sensors)
    sleep 4
    why=$(problem)
    [ -z "$why" ] || return 1
    [ "$pid" = "$(systemctl show -P MainPID spin14-sensors)" ] || { why="the service keeps restarting"; return 1; }
}

put_back() {
    stop_service
    [ -e "$LIB/previous/enabled" ] || systemctl -q disable spin14-sensors 2>/dev/null
    if ! put "$LIB/previous"; then
        start_service
        why="the files cannot be written"
        return 1
    fi
    reload
    [ -e "$LIB/previous/running" ] || return 0
    start_service
    works
}

install_service() {
    local folders=(/ /usr /usr/bin /usr/lib /usr/lib64 /usr/libexec /usr/share) answer='' ok=''
    grep -qs 'A3SP14-31PT' "$ROOT/sys/class/dmi/id/product_name" ||
        fail "this is not an Acer Aspire 3 Spin 14 (A3SP14-31PT), and the service knows no other laptop."
    [ -f "$BUILT" ] || fail "the program has not been built yet. Do that first, without sudo:
    cargo build --release --manifest-path '$HERE/Cargo.toml'"
    systemctl cat iio-sensor-proxy >/dev/null 2>&1 ||
        fail "iio-sensor-proxy is missing. GNOME learns of the accelerometer through it, so install that package first."
    # SELinux confines iio-sensor-proxy. If one of these folders has a wrong label, as after unpacking
    # something over / by hand, it cannot even load its libraries. This only looks, and changes nothing.
    if [ -n "$(restorecon -nv "${folders[@]/#/$ROOT}" 2>/dev/null)" ]; then
        fail "system folders have wrong SELinux labels, so iio-sensor-proxy may not start. Repair them first:
    sudo restorecon -v ${folders[*]}"
    fi

    # Root only runs a copy that nobody else can change.
    rm -rf "$LIB/new" && mkdir -p "$LIB" && mkdir -m 700 "$LIB/new" &&
        install -m 755 "$BUILT" "$LIB/new/" &&
        install -m 644 "$HERE/spin14-sensors.service" "$LIB/new/" &&
        printf 'i2c-dev\nuinput\n' >"$LIB/new/spin14-sensors.conf" ||
        fail "the files cannot be copied to $LIB."
    modprobe -a i2c-dev uinput || fail "the kernel modules i2c-dev and uinput cannot be loaded."
    keep || fail "what is installed now cannot be saved to $LIB."

    say "Reading the sensors. Keep the laptop still for a few seconds..."
    changing=1
    stop_service
    for _ in 1 2 3; do
        answer=$("$LIB/new/spin14-sensors" --check 2>&1) && { ok=1; break; }
        sleep 1
    done
    [ -n "$ok" ] || fail "the sensors cannot be read (${answer//$'\n'/; })."
    put "$LIB/new" || fail "the files cannot be written."
    changing=started
    start_service && systemctl -q enable spin14-sensors || fail "the service cannot be started."
    say "Started. Watching whether everything works..."
    works || fail "$why."
    trap '' INT TERM HUP
    clean "$LIB/new" "$LIB/previous"
    say "Done: the sensor service is running, in $(cat "$RUN/mode") mode."
    say "Fold the screen all the way back to try it. If nothing happens, log out and in again."
}

uninstall() {
    trap '' INT TERM HUP        # it takes a moment only, and half of it is of no use to anybody
    stop_service
    systemctl -q disable spin14-sensors 2>/dev/null
    rm -f "${INSTALLED[@]}" "${INSTALLED[@]/%/.new}" && rm -rf "$LIB" || { say "ERROR: not everything could be removed."; exit 1; }
    reload
    say "Done: the sensor service is gone. The kernel modules i2c-dev and uinput stay loaded until the next restart."
}

# Everything is read before anything is done, so this file may change meanwhile.
main() {
    local todo
    case ${1:-} in
        '') todo=install_service ;;
        --uninstall) todo=uninstall ;;
        *) say "Usage: sudo $0 [--uninstall]"; exit 2 ;;
    esac
    if [ "$(id -u)" != 0 ]; then
        say "This needs root: sudo $0${1:+ $1}"
        exit 1
    fi
    trap 'fail "interrupted."' INT TERM HUP
    "$todo"
    exit 0
}
main "$@"
