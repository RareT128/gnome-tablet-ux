// The thin strip at the bottom in tablet mode, with the pill; what stands on it is in status.js. Its ground is the lower
// edge of the app above it, drawn on to the edge of the screen, column by column. So the app seems
// to reach the edge, and wherever it goes, its ground goes with it.
import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {SHOW_WINDOW_ANIMATION_TIME} from 'resource:///org/gnome/shell/ui/windowManager.js';

import {FADE_MS, Ink, light} from './ink.js';
import {look} from './picture.js';
import {paint} from './scene.js';
import {covered} from './taskbar.js';

export const STRIP_HEIGHT = 24;
const TINT_MS = 220;
export const JOINED = 0.3;      // how far the taskbar is out when nothing of the strip is left on it
const LOOK_MS = 350;            // after the last touch, the app has had time to change
const FAR = 9999;               // px; the screen may get wider
const VEIL = 0.35;
const PANE = 120;               // px; a column of the app has to be so wide to go on in the strip
const THIN = 4;                 // px; what is not wider is a line between two of them, and changes no ink
const PATCH = 96;               // px of the wallpaper that have one ink
const UNKNOWN = [[0, FAR, 0]];  // as on something dark

// What is known of the lower edge of each window, what the strip showed last, and the wallpaper. This outlives the
// extension being turned off, which happens whenever the screen is locked: windows are the same objects afterwards.
const edges = new WeakMap();    // window → columns, see _learn()
let before = null;              // the columns of the last ground
let paper = UNKNOWN;            // what comes to light beside them: [[x0, x1, light], …]

// Not worth stopping anything for.
const forgive = e => console.warn('tablet-ux: no colour for the strip:', e.message);

export class Strip {
    /** host: {touches, scene, minis, status, taskbar}, see extension.js */
    constructor(host) {
        this._host = host;
        this._taken = STRIP_HEIGHT;
        this._edges = edges;            // what is known of the lower edge of each window, see above
        this._ground = null;            // {actor, columns, lights}
        this._paper = paper;
        this._coming = new WeakSet();   // new windows that cannot be seen yet
        this._parts = null;             // what a swipe has said is above the strip, see aside()
        this._learning = new Set();     // the windows that are being looked at for it
        this._top = null;               // of the taskbar, px below that of the strip
        this._bare = false;             // the strip stands on the dark ground of the overview, see leave()
        /** What lies behind the strip now, for ink.js: [[x0, x1, light], …]. Whoever uses it is told of every change, see _tell(). */
        this.columns = UNKNOWN;
        this._covered = null;           // [x0, x1, light] of what somebody else has laid over it, see cover()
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
        // After unlocking, what stands here is still known, so it is right from the first frame on. If the app in front is
        // another one now, which has never been looked at, the last ground stays until that has been done.
        this.remembered = before !== null;
        const windows = this._standing;
        this._lay(windows.every(w => this._edges.has(w)) ? windows.flatMap(w => this._edge(w)) : before ?? [], 0);
        global.display.connectObject('notify::focus-window', () => this._onChange(), this);
        // the two of a pair may change places without either of them getting another size
        this._host.pairs.connectObject('changed', () => this._onChange(TINT_MS), this);
        global.window_manager.connectObject(
            'size-changed', () => this._onChange(TINT_MS),      // it is on its way
            'map', (_, actor) => this._onMap(actor), this);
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
        this.look(3, 0);                // at once, and quietly: only what has changed fades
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
        this._host.pairs.disconnectObject(this);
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

    /**
     * Lays something dark of one's own over its ground from x0 to x1, under all that is written. actor null: it is
     * going away, in ms, and the ink changes along with it; whoever had laid it takes it off.
     */
    cover(actor, x0, x1, ms = FADE_MS) {
        if (!actor) {
            if (!this._covered)
                return;
            this._onChange(0);          // what stands here by now, at once: nobody has seen it change
        }
        this._covered = actor ? [x0, x1, light([34, 34, 38])] : null;
        if (actor)
            this.actor.insert_child_above(actor, this._grounds);
        this._tell(ms);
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
    // mostly, and bring their edges along. One that has never been looked at is looked at right now: waiting for a
    // quiet moment would take until the overview is gone, and the finger with it. Behind the picture of a scene the
    // ground changes at once: a turn takes its second picture right away, and a fade would be caught half way.
    _onChange(ms = 0, mode = undefined) {
        if (this._parts)
            return;                 // a swipe says what is there
        const unknown = this._standing.filter(w => !this._edges.has(w));
        const lay = () => {
            const windows = this._standing;
            if (this.shown && !this._parts && windows.every(w => this._edges.has(w)))
                this._lay(windows.flatMap(w => this._edge(w)), this._host.scene ? 0 : ms, mode);
        };
        if (unknown.length)
            Promise.all(unknown.map(w => this._learn(w).catch(forgive))).then(lay);
        else
            lay();
        this.look(3);
    }

    // A new window grows out of the strip, after the overview has gone if it was there. Its lower edge is looked at
    // while it cannot be seen yet (what the app has drawn is there with the next frame), and the strip takes its colour
    // as it shows, along the same curve.
    _onMap(actor) {
        const window = actor.meta_window;
        if (window.window_type !== Meta.WindowType.NORMAL || actor.opacity)
            return;             // it is there at once, without an animation
        this._coming.add(window);
        const learned = new Promise(resolve => global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            resolve(window.get_compositor_private() && this.shown && this._learn(window).catch(forgive));
            return false;
        }));
        const id = actor.connect('notify::opacity', () => {
            actor.disconnect(id);
            this._coming.delete(window);
            // a frame or two later than the window, so a little quicker than it
            learned.then(() => this.shown && this._onChange(SHOW_WINDOW_ANIMATION_TIME * 0.7, Clutter.AnimationMode.EASE_OUT_EXPO));
        });
    }

    // The windows that stand on the strip, the upper ones last: one that fills it, or two side by side.
    // A late app may still have its old size, and one that has just got the focus may not be on top yet.
    get _standing() {
        const all = global.get_window_actors().map(a => a.meta_window), {width: whole} = this.actor;
        const workspace = global.workspace_manager.get_active_workspace(), found = new Map();
        for (const w of [...all, global.display.focus_window].reverse()) {
            if (!w?.showing_on_its_workspace() || !w.located_on_workspace(workspace) || w.window_type === Meta.WindowType.DESKTOP ||
                this._coming.has(w))
                continue;
            const {x, y, width, height} = w.get_frame_rect();
            // or reaches further down, as one that has not made way for the strip yet, just after unlocking
            const fills = w.is_maximized() || x <= 0 && width >= whole && y + height >= this._floor.y - 1;
            const place = `${x} ${width}`;
            if ((fills || w.maximized_vertically) && !found.has(place))
                found.set(place, w);    // what is behind another one does not matter
            if (fills || found.size > 1)
                break;
        }
        return [...found.values()].reverse();
    }

    async _look(again, ms = TINT_MS) {
        if (!this.shown || this._parts)
            return;                 // it may have been turned off while a scene was being prepared
        if (this._taken > STRIP_HEIGHT)
            return;                 // the keyboard lies over it; without it the app has another lower edge again
        const windows = this._standing;
        // one that has not painted yet must not keep the others from being seen, nor itself the next time
        await Promise.all([...windows.map(w => this._learn(w)), this._learnPaper()].map(done => done.catch(forgive)));
        if (!this.shown || this._parts)
            return;                 // turned off meanwhile, or moving aside
        const now = this._standing;
        if (now.length !== windows.length || now.some((w, i) => w !== windows[i]))
            return;
        if (!windows.length || windows.some(w => this._edges.has(w)))
            this._lay(windows.flatMap(w => this._edge(w)), ms);
        // one that could not be seen yet is looked at once more, also when this was to be the last time
        if (!this._stopLooking && (again > 0 || !again && windows.some(w => !this._edges.has(w))))
            this.look(again - 1);
    }

    // What is known of the lower edge of a window, where the window is now, or x and `width` wide.
    _edge(window, ...at) {
        const {x, width} = window.is_maximized() ? {x: 0, width: FAR} : window.get_frame_rect();
        const [left = x, wide = width] = at;
        const columns = this._edges.get(window) ?? [];
        // in half of the screen an app is narrower than when it may have been looked at
        return columns.map(([x0, x1, color], i) => [left + Math.min(x0, wide), left + (i + 1 === columns.length ? wide : Math.min(x1, wide)), color])
            .filter(([x0, x1]) => x0 < x1);
    }

    // A few rows above the last one, which may be a border. A clone shows the window as the app has drawn it, wherever
    // it is and whatever the shell does with it just now: behind others, hidden by the overview, not to be seen yet.
    async _learn(window) {
        const {x, y, width, height} = window.get_frame_rect(), actor = window.get_compositor_private();
        if (!width)
            return null;        // the app is not ready yet
        const area = {x, y: y + height - 3, width, height: 2};
        const sheet = new Clutter.Actor(area), clone = new Clutter.Clone({source: actor, x: actor.x, y: actor.y});
        let pictures;
        Main.layoutManager.uiGroup.add_child(sheet);
        Main.layoutManager.uiGroup.add_child(clone);
        try {
            clone.get_allocation_box();
            // once over black and once over white: where the two differ, the app has drawn nothing, or lets something through
            pictures = [[0, 0, 0], [255, 255, 255]].map(color => {
                sheet.background_color = paint(color);
                return look(area, 1);
            });
        } finally {
            clone.destroy();            // both lie over everything, see _lookAtPaper()
            sheet.destroy();
        }
        const [picture, other] = await Promise.all(pictures);
        picture.dots.forEach((dot, i) => dot === other.dots[i] || (picture.dots[i] = 0));
        const columns = picture.columns(PANE);
        picture.release();
        other.release();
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
            this._paper = paper = patches;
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
        for (const [x, end, color, alpha] of columns)
            actor.add_child(new Clutter.Actor({x, width: end - x, height, background_color: paint(color, alpha)}));
        this._grounds.add_child(actor);
        const lights = columns.filter(([x, end, , alpha = 1]) => end - x > THIN && alpha > 0.5).map(([x, end, color]) => [x, end, light(color)]);
        return {actor, columns, lights, whole};
    }

    // A new ground, in place of the one that is there.
    _lay(columns, ms, mode = Clutter.AnimationMode.EASE_OUT_QUAD) {
        const old = this._ground;
        before = columns;
        if (!old || String(old.columns) !== String(columns)) {
            const {actor, whole} = this._ground = this._make(columns);
            const ease = {duration: ms, mode, onStopped: () => old?.actor.destroy()};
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

    /**
     * While a swipe moves what stands on the strip, its ground is made of these, the later ones over the others:
     * {window, x, width, from, to}: the lower edge of a window that is `width` wide at x, its ends carried on
     * or cut off so that it goes from `from` to `to`. alpha: of one that is fading in.
     */
    aside(parts) {
        this._parts = parts;
        const columns = parts.flatMap(({window, x, width, from, to, alpha = 1}) => {
            const own = this._edge(window, x, width);
            if (!this._edges.has(window) && !this._learning.has(window)) {
                this._learning.add(window);
                this._learn(window).then(() => this._parts && this.aside(this._parts)).catch(forgive);
            }
            return own.map(([x0, x1, c], i) => [i ? Math.max(from, x0) : from, i + 1 < own.length ? Math.min(to, x1) : to, c, alpha])
                .filter(([x0, x1]) => x0 < x1);
        });
        this._lay(columns, 0);
    }

    /** The swipe is over. */
    settle() {
        this._parts = null;
        this._learning.clear();
        if (this.shown)             // tablet mode may have ended meanwhile
            this._onChange(TINT_MS);
    }

    // What lies behind the strip has moved, or it has become something else, in so many ms.
    _tell(ms) {
        const {width} = this.actor, all = [...this._paper];
        const {lights, whole} = this._ground ?? {lights: [], whole: true};
        const veil = whole ? [] : this._paper.map(([x0, x1, l]) => [x0, x1, l * (1 - VEIL)]);
        for (const [x0, x1, l] of [...veil, ...lights])
            all.push([Math.max(0, x0), Math.min(width, x1), l]);
        if (this._covered)
            all.push(this._covered);
        this.columns = this._bare ? UNKNOWN : all.filter(([x0, x1]) => x0 < x1);
        this._ink.set({columns: this.columns, edge: this._top}, ms);
        this._host.minis.ink(ms);
        this._host.status?.ink(ms);
    }
}
