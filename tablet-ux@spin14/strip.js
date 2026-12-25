// The thin strip at the bottom in tablet mode, with the pill; what stands on it is in status.js. Its ground is the lower
// edge of the app above it, drawn on to the edge of the screen, column by column. So the app seems
// to reach the edge, and wherever it goes, its ground goes with it.
import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {FADE_MS, Ink, light} from './ink.js';
import {look, photograph} from './picture.js';
import {paint} from './scene.js';
import {covered} from './taskbar.js';

export const STRIP_HEIGHT = 24;
const TINT_MS = 220;
export const JOINED = 0.3;      // how far the taskbar is out when nothing of the strip is left on it
const LOOK_MS = 350;            // after the last touch, the app has had time to change
const NEW_MS = 40;              // an app that has just come has painted its first picture by then
const FAR = 9999;               // px; the screen may get wider
const VEIL = 0.35;
const PANE = 120;               // px; a column of the app has to be so wide to go on in the strip
const THIN = 4;                 // px; what is not wider is a line between two of them, and changes no ink
const PATCH = 96;               // px of the wallpaper that have one ink
const UNKNOWN = [[0, FAR, 0]];  // as on something dark

// Not worth stopping anything for.
const forgive = e => console.warn('tablet-ux: no colour for the strip:', e.message);

export class Strip {
    /** host: {touches, scene, minis, status, taskbar}, see extension.js */
    constructor(host) {
        this._host = host;
        this._taken = STRIP_HEIGHT;
        this._edges = new WeakMap();    // what is known of the lower edge of each window
        this._ground = this._beside = null;     // {actor, columns, lights}: of the app, and of its neighbour
        this._paper = UNKNOWN;          // the wallpaper, which comes to light beside them: [[x0, x1, light], …]
        this._top = null;               // of the taskbar, px below that of the strip
        this._bare = false;             // the strip stands on the dark ground of the overview, see leave()
        /** What lies behind the strip now, for ink.js: [[x0, x1, light], …]. Whoever uses it is told of every change, see _tell(). */
        this.columns = UNKNOWN;
        this._build();
    }

    destroy() {
        this.hide();
        this._ground?.actor.remove_all_transitions();
        this.actor.destroy();
        this._floor.destroy();
        this.actor = null;
    }

    _build() {
        this.actor = new St.Widget({
            style_class: 'tux-strip', reactive: true, visible: false, layout_manager: new Clutter.BinLayout(),
        });
        this._grounds = new Clutter.Actor({x_expand: true, y_expand: true});
        this.actor.add_child(this._grounds);
        const writing = new Clutter.Actor({layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
        writing.add_effect(this._ink = new Ink());      // all of it is white
        this.actor.add_child(writing);
        this.pill = new St.Widget({
            style_class: 'tux-pill',
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            x_expand: true, y_expand: true,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        writing.add_child(this.pill);
        // cannot be seen: tells the shell how much of the screen windows have to leave free
        this._floor = new Clutter.Actor({reactive: false});
    }

    get shown() {
        return !!this.actor?.get_parent();
    }

    /** Where there is room beside the key for the keyboard: the open apps come there. */
    get margin() {
        return this._host.status.margin;
    }

    show() {
        if (this.shown)
            return;
        Main.layoutManager.addChrome(this._floor, {affectsStruts: true});
        Main.layoutManager.addChrome(this.actor, {trackFullscreen: true});
        // under everything that may slide over it: the taskbar, the keyboard, menus
        this.actor.get_parent().set_child_above_sibling(this.actor, Main.layoutManager.overviewGroup);
        this.actor.visible = !covered();
        this.reserve();
        this.place();
        this._newPaper = true;          // while the strip was away nobody has listened, see below
        this._lay([], 0);
        global.display.connectObject('notify::focus-window', () => this._onChange(), this);
        global.window_manager.connectObject('size-changed', () => this._onChange(TINT_MS), this);     // it is on its way
        Main.overview.connectObject('hidden', () => this.look(), this);
        // it comes back anew after every change of the screen, too, and the old one goes when the new one is there
        Main.layoutManager._backgroundGroup.connectObject('child-removed', () => {
            this._newPaper = true;
            this.look();
        }, this);
        // The new screen is known, and the windows are about to be told. Later they would get a second
        // new size right after the first one, and every app would lay itself out twice in every turn.
        global.backend.get_monitor_manager().connectObject('monitors-changing', () => {
            const primary = global.display.get_primary_monitor();
            if (primary >= 0)
                this.reserve(this._taken, global.display.get_monitor_geometry(primary));
        }, this);
        this._host.touches.connectObject('rest', () => this.look(), this);
        this.look();
    }

    hide() {
        if (!this.shown)
            return;
        global.display.disconnectObject(this);
        global.backend.get_monitor_manager().disconnectObject(this);
        global.window_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.layoutManager._backgroundGroup.disconnectObject(this);
        this._host.touches.disconnectObject(this);
        this._stopLooking?.();
        this._stopLooking = null;
        Main.layoutManager.removeChrome(this.actor);
        Main.layoutManager.removeChrome(this._floor);
        this.actor.hide();
    }

    /** Along the bottom of the screen. */
    place() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor || !this.shown)
            return;
        this.actor.set_position(monitor.x, monitor.y + monitor.height - STRIP_HEIGHT);
        this.actor.set_size(monitor.width, STRIP_HEIGHT);
        for (const ground of this._grounds.get_children())
            ground.width = monitor.width;
        this.reserve(this._taken);
    }

    /** How much windows leave free at the bottom. They learn about it at once, not a frame later. */
    reserve(height = STRIP_HEIGHT, monitor = Main.layoutManager.primaryMonitor) {
        this._taken = height;
        if (!monitor || !this.shown)
            return;
        const {x, width} = monitor, y = monitor.y + monitor.height - height;
        this._floor.set_position(x, y);
        this._floor.set_size(width, height);
        // The shell looks at it before the next layout. With the old place it would give the whole
        // screen to the windows for a moment, and every app would lay itself out three times.
        this._floor.get_allocation_box();
        for (let i = 0; i < global.workspace_manager.n_workspaces; i++) {
            global.workspace_manager.get_workspace_by_index(i).set_builtin_struts([
                new Meta.Strut({rect: new Mtk.Rectangle({x, y, width, height}), side: Meta.Side.BOTTOM}),
            ]);
        }
    }

    /** The colour most of it has now, [r, g, b]. */
    get color() {
        const width = ([x0, x1]) => x1 - x0;
        return this._ground?.columns.reduce((p, q) => width(q) > width(p) ? q : p, [0, 0, [0, 0, 0]])[2] ?? [0, 0, 0];
    }

    /** What windows leave free at the bottom now. */
    get reserved() {
        return this.shown ? this._taken : 0;
    }

    /** The app goes away into the overview, and its lower edge with it: p = 1, it is gone. */
    leave(p) {
        this._grounds.opacity = 255 * (1 - p);
        const bare = p > 0.5 && !this._host.taskbar.height;     // all that is written here stays if no taskbar takes it over
        if (bare !== this._bare) {
            this._bare = bare;
            this._tell(FADE_MS);
        }
    }

    /** The taskbar comes up over it: its upper edge runs through all that is written here, and the ink changes with it. */
    fade(p) {
        this.pill.opacity = 255 * Math.max(0, 1 - p / JOINED);
        this._top = p > 0 ? STRIP_HEIGHT * (1 - p) : null;      // they come towards each other, see _lift() in dock.js
        if (this.pill.opacity)          // nobody sees the ink of the rest of the way
            this._ink.set({columns: this.columns, edge: this._top});
    }

    // ---------- the lower edge of the app ----------
    /** Soon, when the screen is at rest; `again`: how many more times, for an app that has just been opened. */
    look(again = 0, ms = LOOK_MS) {
        this._stopLooking?.();
        this._stopLooking = this._host.touches.whenIdle(ms, () => {
            this._stopLooking = null;
            if (this._host.scene)
                return;             // we will look when it is over
            this._look(again).catch(forgive);
        });
    }

    /** At once, before the first picture of it is taken. */
    async match() {
        this._stopLooking?.();
        this._stopLooking = null;
        await this._look(0, 0).catch(forgive);
    }

    // Another app is in front, or one of them has got another place. They have been there before,
    // mostly, and bring their edges along.
    _onChange(ms = 0) {
        const windows = this._standing, known = windows.every(w => this._edges.has(w));
        if (known && !this._beside)
            this._lay(windows.flatMap(w => this._edge(w)), ms);
        this.look(3, known ? LOOK_MS : NEW_MS);
    }

    // The windows that stand on the strip, the upper ones last: one that fills it, or two side by side.
    // A late app may still have its old size, and one that has just got the focus may not be on top yet.
    get _standing() {
        const all = global.get_window_actors().map(a => a.meta_window), {width: whole} = this.actor;
        const workspace = global.workspace_manager.get_active_workspace(), found = new Map();
        for (const w of [...all, global.display.focus_window].reverse()) {
            if (!w?.showing_on_its_workspace() || !w.located_on_workspace(workspace) || w.window_type === Meta.WindowType.DESKTOP)
                continue;
            const {x, y, width, height} = w.get_frame_rect();
            const fills = w.is_maximized() || x <= 0 && width >= whole && Math.abs(y + height - this._floor.y) <= 1;
            const place = `${x} ${width}`;
            if ((fills || w.maximized_vertically) && !found.has(place))
                found.set(place, w);    // what is behind another one does not matter
            if (fills || found.size > 1)
                break;
        }
        return [...found.values()].reverse();
    }

    async _look(again, ms = TINT_MS) {
        if (!this.shown || Main.overview.visible)
            return;                 // it may have been turned off while a scene was being prepared
        if (this._taken > STRIP_HEIGHT)
            return;                 // the keyboard lies over it; without it the app has another lower edge again
        const windows = this._standing;
        // one that has not painted yet must not keep the others from being seen, nor itself the next time
        await Promise.all([...windows.map(w => this._learn(w)), this._learnPaper()].map(done => done.catch(forgive)));
        const now = this._standing;
        if (!this.shown || this._beside || now.length !== windows.length || now.some((w, i) => w !== windows[i]))
            return;
        const columns = windows.flatMap(w => this._edge(w));
        if (columns.length || !windows.length)
            this._lay(columns, ms);
        if (again > 0 && !this._stopLooking)
            this.look(again - 1);
    }

    // What is known of the lower edge of a window, where the window is now.
    _edge(window) {
        const {x, width} = window.is_maximized() ? {x: 0, width: FAR} : window.get_frame_rect();
        const columns = this._edges.get(window) ?? [];
        return columns.map(([x0, x1, color], i) => [x + x0, x + (i + 1 === columns.length ? width : x1), color]);
    }

    // A few rows above the last one, which may be a border. Of a window that is just coming from the side the picture
    // would only have what is on the screen already: so it is where it belongs for as long as that takes.
    async _learn(window) {
        const {x, y, width, height} = window.get_frame_rect(), actor = window.get_compositor_private(), {translation_x: aside} = actor;
        let small;
        actor.translation_x = 0;
        try {
            ({small} = photograph(actor, {x, y: y + height - 3, width, height: 2}));
        } finally {
            actor.translation_x = aside;
        }
        const picture = await small;
        const columns = picture.columns(PANE);
        picture.release();
        if (columns)
            this._edges.set(window, columns);
        return columns;
    }

    // The wallpaper too, but there no part has a colour of its own: so it is the mean of every patch.
    async _learnPaper() {
        if (!this._newPaper)
            return;
        this._newPaper = false;
        const picture = await this._lookAtPaper().catch(e => {
            this._newPaper = true;      // the next time, then
            throw e;
        });
        const {dots, line, w, h, scale} = picture, step = Math.round(PATCH / scale), patches = [];
        for (let from = 0; from < w; from += step) {
            const to = Math.min(w, from + step), sum = [0, 0, 0];
            for (let row = 0; row < h; row++) {
                for (let i = row * line + from; i < row * line + to; i++)
                    [0, 8, 16].forEach((shift, k) => (sum[k] += dots[i] >> shift & 255));
            }
            patches.push([from * scale, to * scale, light(sum.map(v => v / h / (to - from)))]);
        }
        picture.release();
        if (this.shown) {
            this._paper = patches;
            this._tell(FADE_MS);
        }
    }

    async _lookAtPaper() {
        const {x, y, width, height} = Main.layoutManager.primaryMonitor;
        const paper = new Clutter.Clone({source: Main.layoutManager._backgroundGroup});
        Main.layoutManager.uiGroup.add_child(paper);
        try {
            paper.get_allocation_box();
            return look({x, y: y + height - STRIP_HEIGHT, width, height: STRIP_HEIGHT}, 0.5);
        } finally {
            paper.destroy();            // it lies over everything: it has to be gone before the next frame, whatever happens
        }
    }

    // columns: [[x0, x1, [r, g, b]], …]; the later ones lie over the others, and where there are none
    // is a dark veil over the wallpaper.
    _make(columns) {
        const {width} = this.actor, height = STRIP_HEIGHT;
        const whole = columns.some(([x]) => x <= 0) && columns.some(([, end]) => end >= width);
        const actor = new Clutter.Actor({width, height, clip_to_allocation: true});
        if (!whole)
            actor.background_color = paint([0, 0, 0], VEIL);
        for (const [x, end, color] of columns)
            actor.add_child(new Clutter.Actor({x, width: end - x, height, background_color: paint(color)}));
        this._grounds.add_child(actor);
        const lights = columns.filter(([x, end]) => end - x > THIN).map(([x, end, color]) => [x, end, light(color)]);
        return {actor, columns, lights, whole};
    }

    // A new ground, in place of the one that is there.
    _lay(columns, ms) {
        const old = this._ground;
        if (!old || String(old.columns) !== String(columns)) {
            const {actor, whole} = this._ground = this._make(columns);
            const ease = {duration: ms, mode: Clutter.AnimationMode.EASE_OUT_QUAD, onStopped: () => old?.actor.destroy()};
            if (whole) {
                actor.opacity = 0;
                actor.ease({opacity: 255, ...ease});
            } else {            // it lets the wallpaper through, so it has to be uncovered
                this._grounds.set_child_at_index(actor, 0);
                old?.actor.ease({opacity: 0, ...ease});
            }
        }
        this._tell(ms || 0);
        if (ms)
            return;
        // now means now, also for what has been on its way: a picture of it may be taken next
        const {actor} = this._ground;
        actor.remove_all_transitions();
        actor.opacity = 255;
        this._grounds.get_children().forEach(ground => ground === actor || ground.destroy());
    }

    /** The app has been moved aside by `px`, and next to it is another one (or nothing), moved by `other`. */
    aside(px, window, other) {
        const late = this._beside?.window === null && this._edges.has(window);     // see below: that is a change, not a movement
        if (window && window !== this._beside?.window) {
            this._beside?.actor.destroy();
            this._beside = {...this._make(this._edge(window)), window};
            if (!this._edges.has(window)) {
                this._learn(window).then(columns => {
                    if (!columns || window !== this._beside?.window)
                        return;
                    this._beside.window = null;         // once more, with the ground it has now, even if the finger holds still
                    this.aside(this._ground.actor.translation_x, window, this._beside.actor.translation_x);
                }).catch(forgive);
            }
        }
        this._ground.actor.translation_x = px;
        this._beside?.actor.set({translation_x: other, visible: !!window});
        this._tell(late ? FADE_MS : undefined);
    }

    /** The way aside is over; `window`: the other app is in front now. */
    settle(window) {
        if (window && this._beside?.window === window)
            [this._ground, this._beside] = [this._beside, this._ground];
        this._beside?.actor.destroy();
        this._beside = null;
        this._ground.actor.translation_x = 0;
        this._tell();
    }

    // What lies behind the strip has moved, or it has become something else, in so many ms.
    _tell(ms) {
        const {width} = this.actor, all = [...this._paper];
        for (const {actor: {translation_x: x}, lights, whole} of [this._ground, this._beside].filter(g => g?.actor.visible)) {
            const veil = whole ? [] : this._paper.map(([x0, x1, l]) => [x0, x1, l * (1 - VEIL)]);
            for (const [x0, x1, l] of [...veil, ...lights.map(([from, to, l]) => [x + from, x + to, l])])
                all.push([Math.max(x, x0), Math.min(x + width, x1), l]);
        }
        this.columns = this._bare ? UNKNOWN : all.filter(([x0, x1]) => x0 < x1);
        this._ink.set({columns: this.columns, edge: this._top}, ms);
        this._host.minis.ink(ms);
        this._host.status?.ink(ms);
    }
}
