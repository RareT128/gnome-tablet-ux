// One seamless change of the whole screen: a turn, or tablet mode going on or off.
//
//   new Scene()  the screen is covered with its own picture, which cannot be seen happening;
//   prepare()    behind it the display is switched, the apps lay themselves out anew, and the
//                result is photographed. The cover is held still on the glass meanwhile;
//   play()       blocks that both pictures have travel to their new places while the sheet turns
//                upright. Then the live screen takes over;
//   back()       or everything is put back as it was and nobody has noticed.
//
// Everything slow happens while nothing moves; what moves is made of two ready textures.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {layout, match} from './match.js';
import {give, photograph, Pieces} from './picture.js';

const RESPONSE = 0.36;          // s, of a critically damped spring
const MOVE_MS = 460;            // by then it is at 99.7 %
const HALF_TURN = 1.35;         // half a turn takes this much longer
const MAX_STEP_MS = 27;         // a late frame delays the motion instead of making it jump
const FADE = [0.1, 0.4];        // progress over which the old picture gives way to the new one
const HAND_OVER_MS = 60;
const QUIET_MS = 27;            // apps are done when nothing has changed for two frames
const LAYERED_MS = [45, 110];   // [quiet, enough] for windows with layers, see isLayered(),
const X11_MS = [70, 160];       // and for X11 apps, which may show their old layout in the new size first
const SETTLE_MAX_MS = 600;      // do not wait for slow apps longer than this
const WATCHDOG_MS = 4000;       // whatever happens, the screen is given back

/** Does every step, also after one has failed: a broken part must not take the others with it. */
export function attempt(...steps) {
    for (const step of steps) {
        try {
            step();
        } catch (e) {
            console.error('tablet-ux:', e);
        }
    }
}

export const now = () => GLib.get_monotonic_time() / 1000;
export const lerp = (a, b, t) => a + (b - a) * t;
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = t => t * t * (3 - 2 * t);

const HUSH_MS = 60;             // a few frames
const NAP_US = 500;             // too short for a frame to be late
let hushed = 0, napping = 0;

/**
 * For every frame of a movement: no garbage is collected until a moment after the last one (0: now it may be). gjs does
 * that every ten seconds or so, whatever happens, and it takes a whole frame. But it does it from a
 * timer of the lowest priority, which has to wait for as long as there is anything else to do.
 */
export function hush(ms = HUSH_MS) {
    hushed = ms && Math.max(hushed, now() + ms);
    napping ||= GLib.idle_add(GLib.PRIORITY_LOW - 1, () => {
        if (now() < hushed) {
            GLib.usleep(NAP_US);
            return GLib.SOURCE_CONTINUE;
        }
        napping = 0;
        return GLib.SOURCE_REMOVE;
    });
}

/** How often garbage has been collected: each time, an object that nobody holds is gone. */
export let collected = 0;
const canary = new FinalizationRegistry(() => {
    collected++;
    canary.register({});
});
canary.register({});

/** Critically damped: goes from `at` to `to`, wherever that moves, without overshooting. */
export class Spring {
    constructor(at, to, response) {
        Object.assign(this, {at, to, response, speed: 0});      // speed: per second
    }

    step(ms) {
        const t = ms / 1000, w = 2 * Math.PI / this.response;
        const x = this.at - this.to, b = this.speed + w * x, left = Math.exp(-w * t);
        this.at = this.to + (x + b * t) * left;
        this.speed = (this.speed - w * b * t) * left;
    }
}

/** [r, g, b] up to 255, alpha up to 1. */
export function paint([r, g, b], alpha = 1) {
    const color = new Cogl.Color();
    color.init_from_4f(r / 255, g / 255, b / 255, alpha);
    return color;
}

/**
 * One line in the journal for every movement, to see how smooth it was.
 * frames: when each was begun; shown: what mutter knows about them, or null.
 */
export function tell(kind, more, frames, shown = []) {
    const gaps = times => times.slice(1).map((t, i) => t - times[i]), between = gaps(frames);
    const report = {
        delta: 0, kind, ...more, frames: frames.length,
        moved: Math.round((frames.at(-1) ?? 0) - (frames[0] ?? 0)),
        worst: +Math.max(0, ...between).toFixed(1),
        late: between.filter(gap => gap > 25).length,
    };
    try {       // frames may be painted in time and yet get to the panel late, or never
        const real = shown.filter(info => info && !info.get_is_symbolic() && info.get_presentation_time_us() > 0);
        if (real.length > 1) {
            const stood = gaps(real.map(info => info.get_presentation_time_us() / 1000));
            report.stood = +Math.max(...stood).toFixed(1);
            report.at = stood.indexOf(Math.max(...stood));      // after which frame: 0 is the first one that moves
            report.missed = stood.reduce((n, ms) => n + Math.max(0, Math.round(ms * real[0].get_refresh_rate() / 1000) - 1), 0);
        }
    } catch (e) {
        report.stood = e.message;
    }
    console.log(`tablet-ux: scene ${Object.entries(report).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    return report;
}

const BLACK = [0, 0, 0];
const GROUND = [34, 34, 38];       // GNOME's dark, where windows that travel apart leave nothing

class Dropped extends Error {}

// Firefox paints on a surface of its own within the window: a new size comes first, and what it
// looks like some frames later.
function isLayered(window) {
    const {width, height} = window.get_frame_rect();
    const count = actor => actor.get_children().reduce((n, child) => n + count(child),
        actor.content && actor.width * actor.height > width * height / 2 ? 1 : 0);
    const actor = window.get_compositor_private();
    return !!actor && count(actor) > 1;
}

export const isX11 = window => window?.get_client_type() === Meta.WindowClientType.X11;

// Such a window has its new size as soon as it is told to, but shows the old picture until the app
// has painted, cut off or too small. That a paint comes is no proof: it may be only the caret, blinking.
export function isBehind(window) {
    const {width, height} = window.get_buffer_rect(), surface = window.get_compositor_private()?.get_first_child();
    return isX11(window) && !!surface && Math.abs(surface.width - width) + Math.abs(surface.height - height) > 2;
}

export class Scene {
    /**
     * turn: how the display is turned now, 0..3
     * parts(): heights where the screen is cut into parts that are compared on their own
     * hold(): called once; keeps other extensions from working during the scene. Returns a
     *     function that lets them go on.
     * area(): [width, height] of what changes, from the top left corner; the whole screen
     * finish(): last touches to the screen before the new picture of it is taken, may be async;
     *     true if it has moved windows
     * above: an actor of the interface that stays live above the scene, and touchable
     */
    constructor({turn, parts = () => [], hold = () => () => {}, area = () => global.display.get_size(), finish = () => {}, above = null}) {
        this._since = this._begun = now();
        this._log = {};
        /** Resolves when the screen is live again. */
        this.finished = new Promise(resolve => (this._resolve = resolve));
        this._turn = turn;
        this._parts = parts;
        this._area = area;
        this._finish = finish;
        this._above = above;
        this._delta = 0;
        [this._w0, this._h0] = [this._w, this._h] = area();

        this._cover = new Clutter.Actor({reactive: !above, background_color: paint(BLACK)});
        this._sheet = new Clutter.Actor({pivot_point: new Graphene.Point({x: 0.5, y: 0.5})});
        this._old = new Pieces();
        this._new = new Pieces();
        this._cover.add_child(this._sheet);
        this._sheet.add_child(this._new);
        this._sheet.add_child(this._old);

        this._before = this._photograph();
        this._old.setPicture(this._before);
        this._old.whole();
        this._new.lap = true;       // there is nothing behind it

        // from here on until drop(); nothing may be left behind if there is no picture
        this._release = hold();
        global.compositor.disable_unredirect();     // or a film could go to the screen past the cover
        global.backend.get_monitor_manager().connectObject('monitors-changed', () => this._onSwitched(), this);
        this._watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WATCHDOG_MS, () => {
            this._watchdog = 0;
            this.drop(new Error('a scene got stuck, giving the screen back'));
            return GLib.SOURCE_REMOVE;
        });

        // last of all: if something above has failed, nobody would ever take the cover away
        const {uiGroup} = Main.layoutManager;
        if (above)
            uiGroup.insert_child_below(this._cover, above);
        else
            uiGroup.add_child(this._cover);
        this._hold();
    }

    get dropped() {
        return !this._cover;
    }

    /** The half of the screen that a window of a pair is held in, or nothing; see extension.js. */
    half() {
        return null;
    }

    /** The two windows of a pair that share the screen now, or none. */
    halves() {
        return [];
    }

    _photograph() {
        const [width, height] = [this._w, this._h];
        const picture = photograph(global.stage, {width, height});
        picture.parts = [0, ...this._parts(), height];
        return picture;
    }

    // ---------- behind the cover ----------
    /**
     * change(): switches things, may be async, and may return windows that will have another size
     * for it. turn: how the display will be turned after it.
     * Resolves to true when the scene can be played.
     */
    async prepare(change, turn = this._turn) {
        this._rush(Main.overview.visible && !this._above);
        try {
            const settled = await this._switch(change, turn);
            [this._w, this._h] = this._area();
            if (!settled && this._guess()) {
                this._mark('guess');
                return true;
            }
            if (await this._wait(this._finish()) === true)
                await this._painted();
            await this._look();
            (await this._before.small).release();
            return true;
        } catch (e) {
            if (e instanceof Dropped)
                return false;
            this.drop();
            throw e;
        } finally {
            this._rush(false);
        }
    }

    // Mutter finds out at the beginning of a frame what the windows hide of the wallpaper. Where a window
    // has been until then, there would be a black hole in the picture.
    _painted() {
        return this._wait(new Promise(resolve => {
            const id = global.stage.connect('after-paint', () => {
                global.stage.disconnect(id);
                resolve();
            });
            global.stage.queue_redraw();
        }));
    }

    // GNOME closes its overview when the screen is turned. The new picture has to show it closed.
    _rush(on) {
        if (on === !!this._rushed)
            return;
        this._rushed = on;
        if (on)
            St.Settings.get().inhibit_animations();
        else
            St.Settings.get().uninhibit_animations();
    }

    // Takes the picture of the new state and finds in it what the old one had.
    async _look() {
        this._lookedAt = now();
        const {_after: old} = this, after = this._after = this._unseen(() => this._photograph());
        this._mark('photo');
        this._new.setPicture(after);
        give(old?.canvas);          // it may be the second look
        const [a, b] = await this._wait(Promise.all([this._before.small, after.small]));
        this._mark('read');
        this._cells = this._match(a, b);
        b.release();
        this._place(this._at);      // looks the same, but now both textures are in use
        this._mark('match');
    }

    async _switch(change, turn) {
        this._target = turn;
        this._changedAt = now();
        this._resized = new Set();
        this._windows ??= this._watchWindows();
        this._stood ??= new Map(this.halves().map(w => [w, w.get_frame_rect()]));
        this._expected = await this._wait(change()) ?? [];
        this._mark('switch');
        const settled = await this._apps(this._patience);
        this._mark('apps');
        return settled;
    }

    /** Waits until the apps have laid themselves out for the new size; false if that takes too long. */
    async _apps(patience) {
        const since = now();
        while (!this._settled()) {
            if (now() - since >= patience)
                return false;
            await this._sleep(4);
        }
        return true;
    }

    get _patience() {
        return SETTLE_MAX_MS;
    }

    // [quiet, enough]: nothing has changed for so long; or it has been so long since the last
    // change of a size.
    get _pace() {
        return this._windows.some(isX11) ? X11_MS : this._layered.length ? LAYERED_MS : [QUIET_MS, QUIET_MS];
    }

    /** Instead of the new picture, if the apps are late: fills in _cells. */
    _guess() {
        return false;
    }

    // Whatever lies over the screen is not painted while fn() takes a picture of it.
    _unseen(fn) {
        const veil = [this._cover, this._above].filter(actor => actor).map(actor => [actor, actor.opacity]);
        veil.forEach(([actor]) => (actor.opacity = 0));
        try {
            return fn();
        } finally {
            veil.forEach(([actor, opacity]) => (actor.opacity = opacity));
        }
    }

    // The display has got its new shape, nothing has been painted in it yet: turn the picture
    // back, so that it stays where it was on the glass.
    _onSwitched() {
        const [w, h] = global.display.get_size();
        const across = (this._target - this._turn) % 2 !== 0;
        if (this._above || Main.layoutManager.monitors.length !== 1 ||
            (across ? h : w) !== this._w0 || (across ? w : h) !== this._h0) {
            this.drop();            // not the change we are here for
            return;
        }
        [this._w, this._h] = [w, h];
        this._delta = ((this._target - this._turn) * 90 + 540) % 360 - 180;
        this._changedAt = now();
        this._hold();
    }

    _hold() {
        const {_w: w, _h: h} = this;
        if (!this._above)
            this._cover.get_parent().set_child_above_sibling(this._cover, null);
        this._cover.set_size(w, h);
        this._sheet.set_size(w, h);
        this._old.set_size(w, h);
        this._new.set_size(w, h);
        this._sheet.rotation_angle_z = this._delta;
        this._old.dx = (w - this._w0) / 2;
        this._old.dy = (h - this._h0) / 2;
    }

    // Nothing can be seen behind a window that fills the screen: an app there may be slow, or hang.
    _visible(windows) {
        const whole = windows.findLastIndex(w => w.is_maximized() || w.is_fullscreen());
        const halves = windows.filter(w => this.half(w));       // two of them hide as much
        return windows.slice(Math.max(0, whole, windows.indexOf(halves.at(-2))));
    }

    _watchWindows() {
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = this._windows = this._visible(global.get_window_actors().map(a => a.meta_window)
            .filter(w => w && !w.minimized && w.located_on_workspace(workspace)));
        this._layered = windows.filter(isLayered);
        for (const w of windows) {
            w.connectObject('size-changed', () => {
                this._changedAt = now();
                this._resized.add(w);
            }, this);
            w.get_compositor_private()?.connectObject('damaged', () => (this._paintedAt = now()), this);
        }
        return windows;
    }

    // The first frame of a new size may not be the last word: some apps scroll to the right place
    // only in the next one. Things that never stop moving are not waited for, though.
    _settled() {
        const t = now(), [quiet, enough] = this._pace;
        if (this._windows.some(isBehind))
            this._changedAt = t;
        const calm = t - Math.max(this._changedAt, this._paintedAt ?? 0) >= quiet;
        return (calm || t - this._changedAt >= enough) && this._windows.every(w => {
            if (!w.get_compositor_private())
                return true;
            if (this._expected.includes(w) && !this._resized.has(w))
                return false;
            const room = w.is_fullscreen() ? global.display.get_monitor_geometry(w.get_monitor())
                : w.is_maximized() ? w.get_work_area_current_monitor() : this.half(w);
            const {width, height} = w.get_frame_rect();
            return !room || (Math.abs(width - room.width) <= 2 && Math.abs(height - room.height) <= 2);
        });
    }

    // Two apps that share the screen go each to its own new place: so each is compared with itself, and so is the
    // strip below them. What opens up between them on the way is dark. null if that is not what is on the screen.
    _apart(a, b) {
        const windows = this.halves(), [p, q] = [this._before.parts, this._after.parts];
        if (!this._delta || windows.length !== 2 || !windows.every(w => this._stood.has(w)) || p.length < 3 || q.length < 3)
            return null;
        const cut = ({scale}, {x, y, width, height}) => [x, y, x + width, y + height].map(v => Math.round(v / scale));
        const below = (picture, y) => [0, Math.round(y / picture.scale), picture.w, picture.h];
        const [was, is] = [windows.map(w => this._stood.get(w)), windows.map(w => w.get_frame_rect())];
        this._cover.background_color = paint(GROUND);
        return [
            [cut(a, was[0]), cut(b, is[0])], [cut(a, was[1]), cut(b, is[1])],
            [below(a, p.at(-2)), below(b, q.at(-2))],
        ];
    }

    _match(a, b) {
        let [p, q] = [this._before.parts, this._after.parts];
        if (p.length !== q.length && Math.min(p.length, q.length) > 2) {    // keyboard and taskbar have the edge in common
            const edge = Math.min(p.at(-1) - p[1], q.at(-1) - q[1]);
            [p, q] = [p, q].map(cuts => [0, cuts.at(-1) - edge, cuts.at(-1)]);
        }
        const strips = p.length === q.length ? p.length - 1 : 0;
        const regions = Array.from({length: strips}, (_, i) => [
            [0, Math.round(p[i] / a.scale), a.w, Math.round(p[i + 1] / a.scale)],
            [0, Math.round(q[i] / b.scale), b.w, Math.round(q[i + 1] / b.scale)],
        ]);
        const {cells, share} = match(a, b, a.scale, this._apart(a, b) ?? (strips ? regions : undefined));
        this._log.same = `${Math.round(share * 100)} %`;
        return cells;
    }

    /** Undoes the change and gives the screen back; there is nothing to see. */
    async back(change) {
        try {
            await this._switch(change, this._turn);
            this._handOver();
        } catch (e) {
            this.drop();
            if (!(e instanceof Dropped))
                throw e;
        }
    }

    // ---------- what can be seen ----------
    /** speed: of the hand, degrees per second; the picture takes it over. */
    play(speed = 0) {
        if (this.dropped)
            return;
        this._mark('hand');
        if (global.window_group.visible) {
            global.window_group.hide();     // painting live windows under the cover is a waste
            this._hid = true;
        }
        const half = Math.abs(this._delta) === 180 ? HALF_TURN : 1;
        const spring = new Spring(0, 1, RESPONSE * half);
        spring.speed = this._delta ? clamp(speed / Math.abs(this._delta), 1.5, 4) : 0;
        let t = 0;
        this._animate(ms => {
            t += ms;
            spring.step(ms);
            if (t >= MOVE_MS * half) {
                this._timeline.stop();
                this._place(1);
                this._handOver();
            } else {
                this._place(spring.at);
            }
        });
    }

    // Calls step(ms) for every frame, with the time since the one before.
    _animate(step) {
        this._frames = [];
        this._shown = [];
        global.stage.disconnectObject(this);
        global.stage.connectObject('after-paint', (_, view, frame) =>
            this._shown.push(frame.get_cogl_frame_info()), this);
        this._timeline = new Clutter.Timeline({actor: this._cover, duration: WATCHDOG_MS});
        this._timeline.connect('new-frame', () => {
            hush();
            this._frames.push(now());
            step(Math.min(this._timeline.get_delta(), MAX_STEP_MS));
        });
        this._timeline.start();
    }

    /** How far it has come. */
    get _at() {
        return 0;
    }

    _place(p) {
        const w = lerp(this._w0, this._w, p), h = lerp(this._h0, this._h, p);
        this._sheet.rotation_angle_z = this._delta * (1 - p);
        for (const [pieces, side] of [[this._old, 'a'], [this._new, 'b']]) {
            layout(this._cells, side, p, pieces.pieces);
            if (this._delta)
                pieces.surround(w, h);
            pieces.dx = (this._w - w) / 2;
            pieces.dy = (this._h - h) / 2;
        }
        this._fade(p, FADE);
    }

    _fade(p, [from, to]) {
        this._old.opacity = Math.round(255 * (1 - smooth(clamp((p - from) / (to - from), 0, 1))));
        this._cover.queue_redraw();
    }

    _handOver(ms = HAND_OVER_MS) {
        this._unhide();
        this._cover.reactive = false;
        this._cover.background_color = paint(BLACK, 0);
        this._cover.ease({
            opacity: 0,
            duration: ms,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => this.drop(),
        });
    }

    // Not simply show(): the screen may have been locked meanwhile.
    _unhide() {
        if (this._hid)
            Main.layoutManager._updateVisibility();
        this._hid = false;
    }

    /** The live screen, now. Safe at any time. why: whatever still waits here ends with it. */
    drop(why = new Dropped()) {
        const cover = this._cover;
        if (!cover)
            return;
        this._cover = null;
        attempt(        // whatever fails here, the screen has to be given back
            () => this._report(),
            () => global.backend.get_monitor_manager().disconnectObject(this),
            () => global.stage.disconnectObject(this),
            () => this._windows?.forEach(w => {
                w.disconnectObject(this);
                w.get_compositor_private()?.disconnectObject(this);
            }),
            () => this._timeline?.stop(),
            () => this._watchdog && GLib.source_remove(this._watchdog),
            () => this._timer && GLib.source_remove(this._timer),
            () => this._unhide(),
            () => cover.destroy(),
            () => this._canvases.forEach(give),
            () => global.compositor.enable_unredirect(),
            () => this._interrupt?.(why),
            () => this._resolve(),
            () => this._release());
        this._timeline = null;
        this._watchdog = this._timer = 0;
    }

    // What it was painted with, for the next one.
    get _canvases() {
        return [this._before.canvas, this._after?.canvas];
    }

    // ---------- waiting ----------
    // Everything awaited goes through here, so that a dropped scene stops where it is.
    async _wait(promise) {
        if (this.dropped)
            throw new Dropped();
        const interrupted = new Promise((_, reject) => (this._interrupt = reject));
        return Promise.race([promise, interrupted]);
    }

    _sleep(ms) {
        return this._wait(new Promise(resolve => {
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._timer = 0;
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        }));
    }

    // ---------- for the journal ----------
    get _kind() {
        return 'turn';
    }

    _mark(what) {
        const t = now();
        this._log[what] = Math.round(t - this._since);
        this._since = t;
    }

    _report() {
        const f = this._frames ?? [], after = Math.round((f[0] ?? now()) - this._begun);
        this.report = tell(this._kind, {delta: this._delta, after, ...this._log}, f, this._shown);
        this.report.times = [this._begun, f[0], f.at(-1)];
    }
}
