// Windows in tablet mode fill the screen, and get their old place back afterwards.
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// The ones we have maximized, with their old place if they had one. This outlives the extension
// being turned off: that happens whenever the screen is locked, and nothing should move then.
const ours = new Map();
// {place, width, height, at} of windows when they were last let go; still in full size then
const left = new WeakMap();
const LATE_US = 3e6;            // apps that take longer to draw their window smaller are not waited for

const screen = () => global.display.get_size().join('×');

/** Has the app not drawn it smaller yet since it was let go? */
function isFull(window) {
    const was = left.get(window), room = window.get_work_area_current_monitor(), {width, height} = window.get_frame_rect();
    return !!was && (width === was.width && height === was.height || width >= room.width && height >= room.height);
}

/** Resolves when the window has got another size, and mutter is done with that. */
const resized = window => new Promise(resolve => {
    const id = window.connect('size-changed', () => {
        window.disconnect(id);
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
});

export class Windows {
    /** host: {pairs, snap}, see extension.js */
    constructor(host) {
        this._host = host;
        this._homeless = [];        // [window, place]: they have just left the full screen
    }

    /** The extension is turned off. */
    destroy() {
        if (Main.sessionMode.isLocked)
            this._letGo();
        else
            this.leave();
        this.settle();
    }

    _letGo() {
        this._active = false;
        this._host.snap.leave();
        global.display.disconnectObject(this);
        global.get_window_actors().forEach(({meta_window: window}) => window.disconnectObject(this));
    }

    enter() {
        this._active = true;
        this._pairSides();
        this._recallPairs();
        this._host.snap.enter();
        for (const {meta_window: window} of global.get_window_actors()) {
            if (ours.has(window) && (window.is_maximized() || this._host.pairs.of(window)))
                this._own(window);
            else
                this._fill(window);
        }
        global.display.connectObject(
            'window-created', (_, window) => this._onCreated(window),
            // A finger that slides down from a header tears the window off. When it lets go, the window fills
            // the screen again, unless it has been brought to an end of it.
            'grab-op-begin', (_, window, op) => this._host.snap.begin(window, op),
            'grab-op-end', (_, window) => this._host.snap.end(window), this);
    }

    // Two that are in view side by side, as GNOME tiles them, stay together.
    _pairSides() {
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = global.get_window_actors().map(a => a.meta_window).reverse()     // the front one first
            .filter(w => !w.minimized && w.located_on_workspace(workspace) && this._wants(w));
        // the ones that are a pair already are in halves, and have their places
        const sides = windows.filter(w => w.get_maximize_flags() === Meta.MaximizeFlags.VERTICAL && !this._host.pairs.of(w));
        if (!sides.includes(windows[0]))
            return;
        const room = windows[0].get_work_area_current_monitor(), end = ({x, width}) => x + width;
        const first = sides.find(w => w.get_frame_rect().x === room.x);
        const second = sides.find(w => end(w.get_frame_rect()) === end(room));
        if (!first || !second || first.get_frame_rect().width + second.get_frame_rect().width !== room.width)
            return;
        [first, second].forEach(w => this._remember(w));
        this._host.pairs.join(first, second);
    }

    // The pairs of the last time in tablet mode come back, unless GNOME's tiling has given one of the two another.
    _recallPairs() {
        const {pairs} = this._host, windows = global.get_window_actors().map(a => a.meta_window);
        const side = w => w.get_maximize_flags() === Meta.MaximizeFlags.VERTICAL && !pairs.of(w);
        pairs.recall((...two) => {
            const beside = (w, v) => !two.includes(v) && side(v) && v.get_workspace() === w.get_workspace() &&
                v.get_frame_rect().x !== w.get_frame_rect().x;
            if (two.some(w => side(w) && windows.some(v => beside(w, v))))
                return false;
            two.forEach(w => this._wants(w) && this._remember(w));     // before it is in its half
            return true;
        });
    }

    /** Returns the windows that are going to have their old size again; then settle() is due. */
    leave() {
        this._letGo();
        this._host.pairs?.clear();
        const back = [...ours].filter(([window]) => window.get_compositor_private() && window.is_maximized());
        ours.clear();
        for (const [window, place] of back) {
            const {width, height} = window.get_frame_rect();
            left.set(window, {place, width, height, at: GLib.get_monotonic_time()});
            this._quietly(window, () => {
                window.unmaximize();
                if (place?.flags)
                    window.set_maximize_flags(place.flags);     // it was at one side of the screen
                this._place(window, place);
            });
        }
        this._homeless.push(...back);
        return back.map(([window]) => window);
    }

    /**
     * The windows have their size. Mutter moves them with every turn of the screen, and never
     * quite back; so back to the exact place. Returns whether there were any.
     */
    settle() {
        return this._homeless.splice(0).map(([window, place]) => this._bring(window, place)).length > 0;
    }

    /** The screen may have its old shape again: then the apps can draw in the right size at once. */
    place() {
        this._homeless.forEach(([window, place]) => this._place(window, place));
    }

    // Again when the app is late: mutter puts the window where it wants once more then.
    async _bring(window, place) {
        const was = left.get(window);
        for (;;) {
            if (!window.get_compositor_private() || window.is_maximized())
                return;
            if (place)
                this._place(window, place);
            else
                this._centre(window);
            if (!isFull(window))
                return;
            await resized(window);
            if (left.get(window) !== was || GLib.get_monotonic_time() - was.at > LATE_US)
                return;
        }
    }

    _place(window, place) {
        if (place?.on === screen() && window.get_compositor_private())      // it may have been closed meanwhile
            window.move_resize_frame(false, place.x, place.y, place.width, place.height);
    }

    // It was opened in tablet mode and has never had a place; mutter would leave it in the corner.
    _centre(window) {
        const {x, y, width, height} = window.get_work_area_current_monitor(), frame = window.get_frame_rect();
        window.move_frame(false, x + Math.max(0, width - frame.width >> 1), y + Math.max(0, height - frame.height >> 1));
    }

    _onCreated(window) {
        let once = false;
        window.connectObject(
            // Wayland: before the app draws anything, so it opens at full size
            'configure', (_, config) => {
                if (config.get_is_initial() && this._wants(window)) {
                    config.set_maximize_flags(Meta.MaximizeFlags.BOTH);
                    this._own(window);
                }
            },
            // GTK apps begin by telling that they are not maximized, before they draw anything
            'notify::maximized-vertically', () => {
                if (!once && ours.has(window) && !window.is_maximized()) {
                    once = true;
                    window.maximize();
                }
            },
            'shown', () => {
                window.disconnectObject(this);
                if (ours.has(window))
                    this._own(window);
                else
                    this._fill(window);
            }, this);
    }

    // One that is always on top is meant to be small: filling the screen, it would hide all the others for good.
    _wants(window) {
        return window.get_window_type() === Meta.WindowType.NORMAL && !window.get_transient_for() &&
            !window.is_fullscreen() && window.can_maximize() && !window.is_above();
    }

    _own(window, place = ours.get(window)) {
        ours.set(window, place);
        window.connectObject('unmanaged', () => ours.delete(window), this);
    }

    _fill(window) {
        if (window.is_fullscreen())
            window.connectObject('notify::fullscreen', () => this._afterFilm(window), this);
        if (window.is_maximized() || !this._wants(window) || this._host.pairs.of(window))
            return;
        this._remember(window);
        this._quietly(window, () => window.maximize());
    }

    // Where it is now is where it has to go back to.
    _remember(window) {
        const {x, y, width, height} = window.get_frame_rect(), was = left.get(window);
        // folded back so soon that it still is in full size, or on its way: that is not a place of its own
        const soon = was && GLib.get_monotonic_time() - was.at < LATE_US;
        const flags = window.get_maximize_flags();
        this._own(window, soon || isFull(window) ? was.place : {on: screen(), x, y, width, height, flags});
    }

    // Back from the full screen, it would only be as big as it was in laptop mode.
    async _afterFilm(window) {
        window.disconnectObject(this);
        const {width, height} = window.get_frame_rect();
        if (`${width}×${height}` === screen())
            await resized(window);      // the app has to draw it first; only then it has its old place
        if (this._active && window.get_compositor_private())
            this._fill(window);
    }

    // The scene is the animation; the shell's own one would only be in its picture.
    _quietly(window, change) {
        const actor = window.get_compositor_private();
        if (!actor)
            return;
        Main.wm.skipNextEffect(actor);
        change();
        Main.wm._skippedActors.delete(actor);
    }
}
