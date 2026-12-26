#!/bin/bash
# Installs the extension for the user who runs this, without root.
#
#   ./install.sh               install it, or update it
#   ./install.sh --uninstall   remove it
#   ./install.sh --pack        make a zip for `gnome-extensions install`
#
# GNOME Shell keeps the code of an extension until the user logs out, but it reads the stylesheet
# again whenever the screen is unlocked: new files under a running extension would mix two versions.
# So the running one is taken away first, and the new one starts with the next login.
set -euo pipefail

UUID=tablet-ux@spin14
DATA=${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell
NEW=$DATA/$UUID.new             # complete in here before the old version goes

fail() { echo "install.sh: $*" >&2; exit 1; }

check() {
    local major file
    major=$(LC_ALL=C gnome-shell --version 2> /dev/null | grep -oE '[0-9]+' | head -n 1) || major=''
    [ -n "$major" ] || fail "GNOME Shell was not found."
    for file in metadata.json stylesheet.css extension.js prefs.js schemas/org.gnome.shell.extensions.tablet-ux.gschema.xml \
        $(grep -hoE "(from|import) '\./[^']+" "$UUID"/*.js | sed 's|.*/||' | sort -u) \
        $(grep -hoE "tux-[a-z-]+\.svg" "$UUID"/*.js | sort -u); do
        [ -s "$UUID/$file" ] || fail "$UUID/$file is missing. Get the whole repository again."
    done
    grep -q "\"$major\"" "$UUID/metadata.json" ||
        fail "this version of the extension does not support GNOME $major, see shell-version in $UUID/metadata.json."
}

# A running shell turns the extension off, deletes its files and forgets it until the next login. If
# none is running, there are only the files.
take_away() {
    local answer
    # A link to a working copy goes first: the shell would delete the files in there.
    [ ! -L "$DATA/extensions/$UUID" ] || rm "$DATA/extensions/$UUID"
    answer=$(LC_ALL=C gdbus call --session --timeout 20 --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.gnome.Shell.Extensions.UninstallExtension "$UUID" 2>&1) || true
    [[ $answer != *Timeout* ]] || fail "GNOME Shell does not answer. Try again later."
    rm -rf "$DATA/extensions/$UUID" "$DATA/extension-updates/$UUID"
}

# list enabled|disabled in|out: puts the extension into one of GNOME's two lists, or takes it out.
# Everything else in there stays as it is.
list() {
    local old new
    old=$(gsettings get org.gnome.shell "$1-extensions")
    new=${old//"'$UUID', "/}
    new=${new//", '$UUID'"/}
    new=${new//"'$UUID'"/}
    if [ "$2" = in ]; then
        new="${new%]}, '$UUID']"
        new=${new/'[, '/'['}
    fi
    gsettings set org.gnome.shell "$1-extensions" "$new"
}

install_it() {
    check
    trap 'rm -rf "$NEW"' EXIT
    rm -rf "$NEW"
    install -D -m 644 -t "$NEW" "$UUID"/{*.js,*.svg,stylesheet.css,metadata.json}
    install -D -m 644 -t "$NEW/schemas" "$UUID"/schemas/*.gschema.xml
    # Without the compiled schema there is no setting, and all the rest works.
    if command -v glib-compile-schemas > /dev/null; then
        glib-compile-schemas --strict "$NEW/schemas"
    else
        echo "glib-compile-schemas was not found (it comes with GLib): installing without the settings page's switch."
    fi
    take_away
    mkdir -p "$DATA/extensions"
    mv -T "$NEW" "$DATA/extensions/$UUID"
    list disabled out
    list enabled in
    echo "Installed. Log out and in again to start it; until then it is off."
    [ "$(gsettings get org.gnome.shell disable-user-extensions)" = false ] ||
        echo "All extensions are turned off in GNOME at the moment. Turn them on, or this one stays off, too."
}

uninstall_it() {
    take_away
    list enabled out
    list disabled out
    echo "Removed. There is no need to log out."
}

pack_it() {
    local files=("$UUID"/*.{js,svg})
    gnome-extensions pack --force "${files[@]/#"$UUID/"/--extra-source=}" "$UUID"
    echo "Packed: $PWD/$UUID.shell-extension.zip"
}

[ "$EUID" != 0 ] || fail "run it as yourself, not as root: the extension belongs to one user."
cd "$(dirname "$(readlink -f "$0")")"
case ${1-} in
    '') install_it ;;
    --uninstall) uninstall_it ;;
    --pack) pack_it ;;
    *) fail "unknown option: $1. There are --uninstall and --pack; without one of them it installs." ;;
esac
