// Two windows that share the screen, always along its long side: side by side while it lies, one above the other
// while it stands, and they touch, as GNOME's own tiles do. Here is who belongs to whom, and where each of them has to be. How it gets there, and how that
// looks, is for others: snap.js and chooser.js make pairs, dock.js leads from one to the next, minis.js marks them.
//
// A pair has three faces: 'first' (the left or upper one fills the screen), 'both', and 'second'. The one that cannot
// be seen then stays in its half, behind the other: so on the way to 'both' only one app has to draw itself anew.
//
// Mutter asks us about every place and size it is going to give to a window in a half (an external constraint). So
// whatever the app wants, and whatever happens to the screen or the room on it, the window is where it has to be.
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {STRIP_HEIGHT} from './strip.js';

export const FACES = ['first', 'both', 'second'];
const TRIES = 4;
const OTHER = {first: 'second', second: 'first'};
const {BOTH, HORIZONTAL, VERTICAL} = Meta.MaximizeFlags;

// {first, second, face}. This outlives the extension being turned off, which happens whenever the screen is locked.
const pairs = new Set();
const kept = new Set();         // those of the last time in tablet mode, see clear() and recall()

const Hold = GObject.registerClass({Implements: [Meta.ExternalConstraint]}, class TuxHold extends GObject.Object {
    // where(window): the rectangle it has to have, or null for as it likes
    vfunc_constrain(window, info) {
        const at = this.where?.(window);
        if (at)
            info.set_rect(new Mtk.Rectangle(at));
        return true;
    }
});

const root = window => window.find_root_ancestor();
const isAlive = window => !!window.get_compositor_private();
const focused = () => global.display.focus_window && root(global.display.focus_window);
const apart = (first, second) => first.minimized || second.minimized || first.get_workspace() !== second.get_workspace();

// [width, height] below which a window cannot get, 0 if it does not say. Of a Wayland app mutter has counted the
// shadow in, as wide as it was then, and would take off the one it has now, which may be more: so it stays in.
// An X11 app says its size without the frame around it.
function least(window) {
    const [, width, height] = window.get_min_size();
    const frame = window.client_rect_to_frame_rect(new Mtk.Rectangle({x: 0, y: 0, width, height}));
    return [width && Math.max(width, frame.width), height && Math.max(height, frame.height)];
}

/** Tells 'changed' whenever there is another pair, one less, or another face of one. */
export class Pairs extends EventEmitter {
    constructor() {
        super();
        this._held = new Map();         // window → the half it is held in: 'first' or 'second'
        this._tries = new WeakMap();    // window → how often it may still be put back to its place
        this._laid = new Set();         // in a half without a partner, see lay()
        this._later = new Set();        // of idle sources
        this._hold = new Hold();
        this._hold.where = window => window === this._grabbed || window.is_fullscreen() ? null : this.where(window);
        for (const pair of pairs) {     // something may have happened while the screen was locked
            if (!isAlive(pair.first) || !isAlive(pair.second) || apart(pair.first, pair.second))
                pairs.delete(pair);
            else
                [pair.first, pair.second].forEach(window => this._watch(window));
        }
        global.display.connectObject(
            'notify::focus-window', () => this._onFocus(),
            // a finger takes a window by its header: it can go anywhere then
            'grab-op-begin', (_, window) => (this._grabbed = window && root(window)),
            'grab-op-end', () => this._onReleased(), this);
    }

    destroy() {
        this._later.forEach(id => GLib.source_remove(id));
        this._later.clear();
        global.display.disconnectObject(this);
        for (const window of new Set([...this._held.keys(), ...[...pairs].flatMap(p => [p.first, p.second])])) {
            window.disconnectObject(this);
            this._release(window);
        }
        this._laid.clear();
    }

    /** The pair this window (or the one its dialog belongs to) is a part of, or null. */
    of(window) {
        const w = window && root(window);
        return [...pairs].find(({first, second}) => w === first || w === second) ?? null;
    }

    /** What of a pair is in front: one window or both, the left or upper one first; without a pair, the window itself. */
    seen(window) {
        const pair = this.of(window);
        return !pair ? [window] : pair.face === 'both' ? [pair.first, pair.second] : [pair[pair.face]];
    }

    /** Does the screen stand? Then the halves are one above the other. */
    get upright() {
        const [width, height] = global.display.get_size();
        return height > width;
    }

    /**
     * Where the half of the room for windows is, side: 'first' or 'second'. of: {first, second}, the windows that
     * are going to be there: for one that cannot get so small the divider gives way.
     */
    half(side, of = null, room = this._room) {
        const {x, y, width, height} = room, {upright} = this, length = upright ? height : width;
        const [a, b] = [of?.first, of?.second].map(window => window ? least(window)[+upright] : 0);
        const first = Math.max(a, Math.min(Math.floor(length / 2), length - b));
        const from = side === 'first' ? 0 : first, size = side === 'first' ? first : length - first;
        return upright ? {x, y: y + from, width, height: size} : {x: x + from, y, width: size, height};
    }

    /** Can both be seen at once, or are they too big for that? The keyboard is not counted: it goes away again. */
    fits(first, second) {
        const [width, height] = global.display.get_size(), size = [width, height - STRIP_HEIGHT], long = +this.upright;
        const [a, b] = [first, second].map(window => least(root(window)));
        return a[long] + b[long] <= size[long] && Math.max(a[1 - long], b[1 - long]) <= size[1 - long];
    }

    /** The half a window is held in, as a rectangle, or null. */
    where(window) {
        const side = this._held.get(window);
        return side ? this.half(side, this.of(window) ?? {[side]: window}) : null;
    }

    /** From now on they belong together. null if they cannot. */
    join(first, second, face = 'both') {
        [first, second] = [root(first), root(second)];
        if (first === second || !this.fits(first, second))
            return null;
        for (const pair of new Set([this.of(first), this.of(second)].filter(p => p)))
            this._forget(pair, [first, second]);
        for (const window of [first, second]) {
            this._laid.delete(window);
            window.disconnectObject(this);
            this._watch(window);
        }
        const pair = {first, second, face};
        pairs.add(pair);
        this.show(pair, face);
        return pair;
    }

    /** One window into the half `side` without a partner, while one is being chosen; side null: it fills the screen again. */
    lay(window, side) {
        window = root(window);
        const pair = this.of(window);
        if (pair)
            this._forget(pair, [window]);
        window.disconnectObject(this);
        this._laid.delete(window);
        if (side && isAlive(window)) {
            this._laid.add(window);
            this._watch(window);
        }
        this._put(window, side);
        if (pair)
            this.emit('changed', null);
    }

    /** They do not belong together any more; both fill the screen again, `front` is the one to be seen. */
    part(pair, front = pair.first) {
        this._forget(pair);
        if (isAlive(front))
            Main.activateWindow(front);
        this.emit('changed', null);
    }

    /** Another face of it. Everything is where it belongs at once, without an animation. */
    show(pair, face) {
        const {first, second} = pair, focus = focused();
        pair.face = face === 'both' && !this.fits(first, second) ? (focus === second ? 'second' : 'first') : face;
        this._arrange(pair);
        const front = pair.face !== 'both' ? pair[pair.face] : focus === second ? second : first;
        (front === first ? second : first).raise();
        Main.activateWindow(front);
        this.emit('changed', pair);
    }

    /** The windows get the sizes of that face, nothing else: nothing is raised or told, and the pair keeps its own. */
    shape(pair, face) {
        this._arrange({...pair, face});
    }

    /** The screen or the room for windows has changed: every half to its new place, at once. */
    place() {
        for (const pair of pairs) {
            // turned so that there is no room for both of them any more
            if (pair.face === 'both' && !this.fits(pair.first, pair.second)) {
                this.show(pair, 'both');
                continue;
            }
            this._arrange(pair);
        }
    }

    /** Tablet mode is over: they all fill the screen again, and mode.js takes them back to their places. */
    clear() {
        [...pairs].forEach(pair => {
            kept.add({...pair});
            this._forget(pair);
        });
        [...this._laid].forEach(window => this.lay(window, null));
        this.emit('changed', null);
    }

    /**
     * Tablet mode is on again: those that clear() has kept are pairs again, with the faces they had, unless something
     * has happened to them. may(first, second) is asked last, when they are still where laptop mode had them. Nothing is
     * activated.
     */
    recall(may) {
        const focus = focused();
        for (const pair of kept) {
            const {first, second} = pair;
            if (![first, second].every(w => isAlive(w) && !this.of(w)) || apart(first, second) || !may(first, second))
                continue;
            // the one the person is in is not to get behind the other
            const side = focus === first ? 'first' : focus === second ? 'second' : null;
            if (side && pair.face !== 'both')
                pair.face = side;
            else if (pair.face === 'both' && !this.fits(first, second))
                pair.face = side ?? 'first';
            pairs.add(pair);
            [first, second].forEach(window => this._watch(window));
            this._arrange(pair);
            if (pair.face !== 'both') {
                pair[OTHER[pair.face]].lower();
            } else if (side) {
                pair[OTHER[side]].raise();
                focus.raise();
            }
            this.emit('changed', pair);
        }
        kept.clear();
    }

    /** Where a swipe along the pill stops, one after the other: `windows` are the ones in the row of small icons, in their order. */
    stops(windows) {
        const stops = [], done = new Set();
        for (const window of windows) {
            const pair = this.of(window);
            if (!pair) {
                stops.push({windows: [window], pair: null, face: null});
            } else if (!done.has(pair)) {
                const faces = this.fits(pair.first, pair.second) ? FACES : ['first', 'second'];
                stops.push(...faces.map(face => ({windows: face === 'both' ? [pair.first, pair.second] : [pair[face]], pair, face})));
            }
            done.add(pair);
        }
        return stops;
    }

    get _room() {
        return global.workspace_manager.get_active_workspace().get_work_area_for_monitor(global.display.get_primary_monitor());
    }

    _watch(window) {
        window.connectObject(
            'unmanaged', () => this._onGone(window),
            'notify::minimized', () => window.minimized && this._onGone(window),
            // not at once: when a workspace goes, both are moved, one after the other
            'workspace-changed', () => this._soon(() => this._onMoved(window)),
            // mutter does not ask when a window moves because the app has drawn a shadow of another width
            'position-changed', () => this._onStray(window),
            'size-changed', () => this._onStray(window),
            'notify::fullscreen', () => window.is_fullscreen() || this._soon(() => this._restore(window)),
            'notify::maximized-horizontally', () => this._onMaximized(window),
            'notify::maximized-vertically', () => this._onMaximized(window), this);
    }

    _soon(what) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._later.delete(id);
            what();
            return GLib.SOURCE_REMOVE;
        });
        this._later.add(id);
    }

    _onStray(window) {
        const at = this._busy || window === this._grabbed || window.is_fullscreen() ? null : this.where(window);
        const {x, y} = window.get_frame_rect();
        if (at && (x !== at.x || y !== at.y) && this._tries.get(window)) {
            this._tries.set(window, this._tries.get(window) - 1);
            this._soon(() => this._held.has(window) && window.move_frame(false, at.x, at.y));
        }
    }

    // The one that is left has the screen for itself.
    _onGone(window) {
        const pair = this.of(window);
        if (!pair) {
            window.disconnectObject(this);
            this._laid.delete(window);
            this._release(window);
            return;
        }
        const other = pair.first === window ? pair.second : pair.first;
        this._forget(pair, [window]);
        this._release(window);
        if (isAlive(other) && !other.minimized && other.located_on_workspace(global.workspace_manager.get_active_workspace()))
            Main.activateWindow(other);
        this.emit('changed', null);
    }

    _onMoved(window) {
        const pair = this.of(window);
        if (pair && apart(pair.first, pair.second)) {
            this._forget(pair);
            this.emit('changed', null);
        }
    }

    // A member has been activated from elsewhere: from the taskbar, the overview, a notification.
    _onFocus() {
        const window = focused(), pair = this.of(window);
        if (!pair || window === this._grabbed)
            return;
        const side = pair.first === window ? 'first' : 'second';
        if (pair.face === 'both') {
            pair[OTHER[side]].raise();
            window.raise();
        } else if (pair.face !== side) {
            this.show(pair, side);
        }
    }

    // Somebody else has made a window in a half fill the screen (a double tap on its header): so it is seen
    // alone. Or an app says that it is not maximized at all, as some do when they begin.
    _onMaximized(window) {
        if (this._busy || window === this._grabbed || !this._held.has(window))
            return;
        this._soon(() => {
            const side = this._held.get(window), pair = this.of(window);
            if (!side)
                return;
            if (!window.is_maximized())
                this._restore(window);
            else if (pair)
                this.show(pair, side);
            else
                this.lay(window, null);
        });
    }

    _onReleased() {
        const window = this._grabbed;
        if (!window)
            return;
        // whoever makes something of it does so now
        this._soon(() => {
            if (this._grabbed === window)
                this._grabbed = null;
            this._restore(window);
        });
    }

    // Back to where it belongs, if it belongs anywhere.
    _restore(window) {
        const pair = this.of(window);
        if (pair)
            this._arrange(pair);
        else if (this._laid.has(window))
            this._put(window, this._held.get(window));
        if (pair?.face === 'both' && root(window) === focused()) {
            pair[pair.first === window ? 'second' : 'first'].raise();
            window.raise();
        }
    }

    _arrange({first, second, face}) {
        this._put(first, face === 'first' ? null : 'first');
        this._put(second, face === 'second' ? null : 'second');
    }

    _forget(pair, stay = []) {
        pairs.delete(pair);
        for (const window of [pair.first, pair.second]) {
            window.disconnectObject(this);
            if (!stay.includes(window))
                this._put(window, null);
        }
    }

    _release(window) {
        if (this._held.delete(window))
            window.remove_external_constraint(this._hold);
    }

    // side: 'first', 'second', or null for the whole screen.
    _put(window, side) {
        if (!isAlive(window))
            return;
        this._quietly(() => {
            if (!side) {
                this._release(window);
                // somebody else may have maximized it while it was held: then there is nothing to tell mutter,
                if (window.is_maximized()) {
                    const {x, y, width, height} = window.get_work_area_current_monitor();
                    window.move_resize_frame(false, x, y, width, height);      // but it has to be given its size
                }
                window.maximize();
                return;
            }
            if (!this._held.has(window))
                window.add_external_constraint(this._hold);
            this._held.set(window, side);
            this._tries.set(window, TRIES);
            // Mutter tells the app that its edges are not free: so its corners are not round.
            const flags = this.upright ? HORIZONTAL : VERTICAL;
            if (window.get_maximize_flags() !== flags) {
                window.set_unmaximize_flags(BOTH);
                window.set_maximize_flags(flags);
            }
            const {x, y, width, height} = this.where(window);
            window.move_resize_frame(false, x, y, width, height);
        });
    }

    // Whoever changes a pair shows how it gets there; the shell's own animation would only be in the way. There may
    // be more than one change of the size, and skipNextEffect() would only take care of the first.
    _quietly(change) {
        this._busy = true;
        Main.wm._shouldAnimateActor = () => false;
        try {
            change();
        } finally {
            delete Main.wm._shouldAnimateActor;
            this._busy = false;
        }
    }
}
