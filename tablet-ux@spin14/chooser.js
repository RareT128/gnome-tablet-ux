// One window lies in its half of the screen, and in the other half its partner is chosen: the other open windows
// as cards with a live picture, the last used first, and below them the pinned apps that are not running. A tap on
// one of them and the two belong together; a tap anywhere else, and the first fills the screen again. pairs.js
// says where everything lies, snap.js calls open().
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {clamp, lerp, now} from './scene.js';
import {STRIP_HEIGHT} from './strip.js';

const IN_MS = 220;              // the ground and the cards come in...
const STAGGER_MS = 30;          // ...each card so much after the one before,
const FROM = 0.94;              // ...growing from this size
const FLY_MS = 260;             // the chosen picture into its half
const HEADER = 56;              // px, of the first window: a finger that comes down there takes hold of it
const FRESH_MS = 140;           // on the way it turns into the window as the app draws it for that half,
const UNCOVER_MS = 120;         // and over the last of the way the strip is given back
const OUT_MS = 150;             // the others go
const REVEAL_MS = 160;          // from the pictures to the real windows
const LATE_MS = 700;            // an app is waited for so long until it has its new size,
const PAINT_MS = 40;            // and then has had this long to paint it
const LAUNCH_MS = 10000;        // an app that was started has so long to show a window
const RADIUS = 14;              // px, the corners of the pictures
const RING = 0.12;              // white around each, or a dark app would be lost on the dark ground
const PAD = 40;                 // px around the cards
const [COLUMN_GAP, ROW_GAP] = [28, 32];
const WIDEST = 520;             // px, a card
const NARROWEST = [270, 200];   // lying, standing: smaller ones say too little, the cards scroll then
const LABEL = 36;               // below the picture, for the icon and the title
const MORE = 40;                // px over which cards that go on above or below fade into the ground
const [ICON, CELL, PITCH] = [48, 64, 80];      // the apps: picture, what takes a finger, from one to the next
const ROW = 112;                // px at the bottom for them
const SLOP = 8;
const FLING_MS = 325;           // where the finger would get in this time, the cards come to rest

const root = window => window.find_root_ancestor();
const isAlive = window => !!window.get_compositor_private();
const middle = () => new Graphene.Point({x: 0.5, y: 0.5});
// Fades as one picture: otherwise what lies below within it would come through on the way, like a flash.
const flat = actor => actor.set_offscreen_redirect(Clutter.OffscreenRedirect.AUTOMATIC_FOR_OPACITY);

/** Rounds the corners of `rect` (px of the actor; null: all of it) and cuts off everything around it. */
const Rounded = GObject.registerClass(
class TabletUXRounded extends Clutter.ShaderEffect {
    _init() {
        super._init();
        this._shape = {rect: null, radius: RADIUS, ring: RING, scale: 1};
    }

    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, `
            uniform vec4 rect;
            uniform vec2 origin, extent;
            uniform float radius, ring, soft;
        `, `
            vec2 at = origin + cogl_tex_coord_in[0].xy * extent, h = rect.zw * 0.5;
            vec2 q = abs(at - rect.xy - h) - h + vec2(radius);
            float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
            float inside = 1.0 - smoothstep(-soft, soft, d);
            float line = ring * smoothstep(-2.0 * soft - 0.5, -soft, d);
            cogl_color_out = mix(cogl_color_out, vec4(cogl_color_out.a), line) * inside;
        `);
    }

    /** radius: as seen on the screen; scale: how the actor is seen. */
    shape(shape) {
        Object.assign(this._shape, shape);
        this.queue_repaint();
    }

    vfunc_paint_target(node, context) {
        const size = this.get_actor().get_size(), {rect, radius, ring, scale} = this._shape;
        // Clutter has rounded the picture up, and put a margin around it, see ink.js
        const last = size.map(v => Math.ceil(v + 0.75)), extent = size.map(v => Math.round(v) + 3);
        this.set_uniform_float('origin', 2, last.map((v, i) => v - extent[i]));
        this.set_uniform_float('extent', 2, extent);
        this.set_uniform_float('rect', 4, rect ?? [0, 0, ...size]);
        this.set_uniform_float('radius', 1, [radius / scale]);
        this.set_uniform_float('ring', 1, [ring]);
        this.set_uniform_float('soft', 1, [0.5 / scale]);
        super.vfunc_paint_target(node, context);
    }
});

/** A still picture of a window as it is now, of its frame only. */
function picture(window) {
    const frame = window.get_frame_rect(), {x, y, width, height} = frame;
    const content = window.get_compositor_private().paint_to_content(frame);
    return {actor: new St.Widget({content, width, height}), x, y, width, height};
}

export class Chooser {
    /** host: {pairs, strip, touches, tablet}, see extension.js */
    constructor(host) {
        this._host = host;
        this._open = null;          // all there is while it is open
        this._leaving = new Set();  // the same of those that are on their way out
        this._typed = null;         // the window the keyboard was open for when a window was last grabbed
        // the grab that brings a window to its half closes the keyboard, long before anything is offered
        global.display.connectObject('grab-op-begin',
            () => (this._typed = Main.keyboard.visible ? global.display.focus_window : null), this);
    }

    destroy() {
        global.display.disconnectObject(this);
        this.close({now: true});
        this._leaving.forEach(s => this._drop(s));
        this._host = null;
    }

    get shown() {
        return !!this._open;
    }

    /** `window` goes into the half `side` ('first' or 'second'), and the other one is offered. False: nothing to offer. */
    open(window, side) {
        window = root(window);
        this.close({now: true, fill: this._open?.window !== window});
        this._leaving.forEach(s => this._drop(s));
        if (!this._host.tablet || !isAlive(window))
            return false;
        const windows = this._candidates(window), apps = this._apps();
        if (!windows.length && !apps.length || !window.can_maximize()) {
            this._host.pairs.lay(window, null);     // it fills the screen
            return false;
        }
        this._host.pairs.lay(window, side);
        const s = this._open = {
            window, side, other: side === 'first' ? 'second' : 'first', upright: this._host.pairs.upright,
            typed: Main.keyboard.visible ? global.display.focus_window : this._typed, chosen: false,
            monitor: Main.layoutManager.primaryMonitor,
            cards: [], icons: [], scroll: 0, least: 0, timers: new Set(), pressed: null, busy: false,
        };
        this._build(s, windows, apps);
        this._watch(s);
        this._arrive(s);
        return true;
    }

    /**
     * Nothing has been chosen: the first window fills the screen again. now: without any movement. later: not before
     * mutter is done with the screen: to maximize a window in the middle of a change of monitors crashes it.
     */
    close({now: atOnce = false, fill = true, later = false} = {}) {
        const s = this._open;
        if (!s)
            return;
        this._open = null;
        this._unwatch(s);
        const {window} = s;
        const back = fill && isAlive(window) && !this._host.pairs.of(window);
        const move = !atOnce && !later && St.Settings.get().enable_animations;
        if (back && move && !s.cover)
            this._cover(s);             // until it has drawn itself in full
        const {pairs} = this._host;
        if (back && later) {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                if (isAlive(window) && !pairs.of(window))
                    pairs.lay(window, null);
                return GLib.SOURCE_REMOVE;
            });
        } else if (back) {
            pairs.lay(window, null);
        }
        if (!move) {
            this._drop(s);
            return;
        }
        this._leaving.add(s);
        s.view.reactive = false;
        [s.content, s.row].forEach(a => a.ease({opacity: 0, duration: OUT_MS}));
        this._when(s, () => !back || !this._isShort(s, window), () => this._reveal(s));
    }

    // ---------- what there is to offer ----------
    _candidates(window) {
        const workspace = global.workspace_manager.get_active_workspace();
        return global.display.get_tab_list(Meta.TabList.NORMAL_ALL, workspace).filter(w =>
            w !== window && root(w) === w && !w.skip_taskbar && w.can_maximize() &&
            this._host.pairs.fits?.(window, w) !== false);
    }

    _apps() {
        return AppFavorites.getAppFavorites().getFavorites().filter(app => app.state === Shell.AppState.STOPPED);
    }

    // ---------- what is to be seen ----------
    // Plain and dark, the same as under the keyboard halves: never another window that happens to lie behind.
    _ground(width, height) {
        return new St.Widget({style_class: 'tux-chooser-ground', width, height});
    }

    _build(s, windows, apps) {
        const {pairs, strip} = this._host, {monitor: m, upright, side} = s;
        const taken = pairs.half(side), area = pairs.half(s.other);
        // all from the upper left corner of the screen, like the view
        s.area = {x: area.x - m.x, y: area.y - m.y, width: area.width, height: area.height};
        // the free part: from the window's edge to the end of the screen, under the strip too
        const [from, size, all] = upright ? [taken.y - m.y, taken.height, m.height] : [taken.x - m.x, taken.width, m.width];
        const [start, end] = side === 'first' ? [from + size, all] : [0, from];
        const free = upright ? {x: 0, y: start, width: m.width, height: end - start}
            : {x: start, y: 0, width: end - start, height: m.height};

        s.view = new St.Widget({reactive: true, can_focus: true});
        flat(s.view);
        s.view.set_position(m.x, m.y);
        s.view.set_size(m.width, m.height);
        s.bed = this._ground(free.width, free.height);
        s.bed.set_position(free.x, free.y);
        s.view.add_child(s.bed);
        Main.layoutManager.uiGroup.insert_child_below(s.view, strip.actor);
        if (free.y + free.height >= m.height) {         // the strip belongs to it
            s.patch = this._ground(free.width, STRIP_HEIGHT);
            s.patch.set({x_align: Clutter.ActorAlign.START, x_expand: true, translation_x: free.x});
            strip.cover(s.patch, free.x, free.x + free.width);
        }

        // the cards, in a window that scrolls
        s.port = new Clutter.Actor({clip_to_allocation: true});
        s.port.set_position(s.area.x, s.area.y);
        s.port.set_size(s.area.width, s.area.height - (apps.length ? ROW : 0));
        s.view.add_child(s.port);
        s.content = new Clutter.Actor();
        s.port.add_child(s.content);
        s.more = new St.Widget({style_class: 'tux-chooser-more', width: s.port.width, height: MORE, y: s.port.height - MORE});
        s.port.add_child(s.more);
        s.passed = new St.Widget({style_class: 'tux-chooser-passed', width: s.port.width, height: MORE});
        s.port.add_child(s.passed);
        s.cards = windows.map(window => this._card(s, window));
        s.cards.forEach(card => s.content.add_child(card.actor));
        this._arrange(s);

        // and the apps below them, or in the middle if there are no cards
        const most = Math.max(1, Math.floor((s.area.width - PAD) / CELL));
        const shown = apps.slice(0, most), pitch = Math.min(PITCH, (s.area.width - PAD) / shown.length);
        const centre = windows.length ? s.area.height - ROW / 2 : s.area.height / 2;
        s.row = new Clutter.Actor();
        s.row.set_position(Math.round(s.area.x + (s.area.width - (shown.length - 1) * pitch - CELL) / 2),
            Math.round(s.area.y + centre - CELL / 2));
        s.icons = shown.map((app, i) => {
            const actor = new St.Bin({width: CELL, height: CELL, child: app.create_icon_texture(ICON), pivot_point: middle()});
            actor.set_position(Math.round(i * pitch), 0);
            s.row.add_child(actor);
            return {app, actor};
        });
        s.view.add_child(s.row);

        this._gestures(s);
    }

    _card(s, window) {
        const actor = new Clutter.Actor({pivot_point: middle()});
        const shot = new Clutter.Actor({clip_to_allocation: true});
        const clone = new Clutter.Clone({source: window.get_compositor_private()});
        shot.add_child(clone);
        shot.add_effect(new Rounded());
        actor.add_child(shot);
        const app = Shell.WindowTracker.get_default().get_window_app(window);
        const label = new St.BoxLayout({style_class: 'tux-chooser-name'});
        if (app)
            label.add_child(app.create_icon_texture(24));
        const title = new St.Label({text: window.title ?? '', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
        label.add_child(title);
        actor.add_child(label);
        const card = {window, actor, shot, clone, label, title};
        window.connectObject(
            'size-changed', () => this._fit(card),
            'notify::title', () => {
                title.text = window.title ?? '';
                this._fit(card);
            },
            'unmanaged', () => this._gone(s, card), card);
        return card;
    }

    // As many in a row as makes them largest with all of them in sight; if they would get too small so, as many
    // as there is room for, and they scroll.
    _arrange(s) {
        const n = s.cards.length, {width} = s.area, height = s.port.height, ratio = s.upright ? 0.72 : 1.45;
        const tries = Array.from({length: Math.max(1, Math.min(n, s.upright ? 3 : 2))}, (_, i) => {
            const columns = i + 1, rows = Math.ceil(n / columns);
            const widest = Math.min(WIDEST, (width - 2 * PAD - i * COLUMN_GAP) / columns);
            const tallest = (height - 2 * PAD - (rows - 1) * ROW_GAP) / rows - LABEL;      // for all of them
            return {columns, widest, whole: Math.min(widest, tallest * ratio)};
        });
        const best = tries.reduce((a, b) => (b.whole > a.whole ? b : a));
        const scroll = best.whole < NARROWEST[+s.upright], {columns, widest} = scroll ? tries.at(-1) : best;
        const w = Math.floor(scroll ? widest : best.whole);
        const h = Math.floor(Math.min(w / ratio, height - 2 * PAD - LABEL));
        const rows = Math.ceil(n / columns), all = rows * (h + LABEL) + (rows - 1) * ROW_GAP;
        const top = Math.max(PAD, Math.round((height - all) / 2));
        const left = Math.round((width - columns * w - (columns - 1) * COLUMN_GAP) / 2);
        s.cards.forEach((card, i) => {
            card.box = {width: w, height: h};
            card.actor.set_size(w, h + LABEL);
            card.actor.set_position(left + i % columns * (w + COLUMN_GAP), top + Math.floor(i / columns) * (h + LABEL + ROW_GAP));
            this._fit(card);
        });
        s.least = n ? Math.min(0, height - (top + all + PAD)) : 0;
        this._scrollTo(s, s.scroll);
    }

    // The picture as large as it goes into the box, standing on its lower edge, without the shadows around it.
    _fit({window, box, shot, clone, label}) {
        if (!box || !isAlive(window))
            return;
        const frame = window.get_frame_rect(), buffer = window.get_buffer_rect();
        const k = Math.min(box.width / Math.max(1, frame.width), box.height / Math.max(1, frame.height));
        const w = Math.round(frame.width * k), h = Math.round(frame.height * k);
        shot.set_position(Math.round((box.width - w) / 2), box.height - h);
        shot.set_size(w, h);
        clone.set_position((buffer.x - frame.x) * k, (buffer.y - frame.y) * k);
        clone.set_size(buffer.width * k, buffer.height * k);
        label.set_width(-1);
        const [, natural] = label.get_preferred_width(-1);
        const wide = Math.ceil(Math.min(natural, box.width));
        label.set_size(wide, LABEL - 12);
        label.set_position(Math.round((box.width - wide) / 2), box.height + 12);
    }

    _gone(s, card) {
        card.window.disconnectObject(card);
        s.cards = s.cards.filter(c => c !== card);
        card.actor.destroy();
        if (s !== this._open || s.busy)
            return;
        if (!s.cards.length && !s.icons.length)
            this.close();
        else
            this._arrange(s);
    }

    // The ground first, then one card after the other.
    _arrive(s) {
        const fade = {opacity: 255, duration: IN_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD};
        [s.bed, s.patch].forEach(a => {
            if (a) {
                a.opacity = 0;
                a.ease(fade);
            }
        });
        s.cards.forEach(({actor}, i) => {
            actor.set({opacity: 0, scale_x: FROM, scale_y: FROM});
            actor.ease({...fade, scale_x: 1, scale_y: 1, delay: STAGGER_MS * i});
        });
        s.row.opacity = 0;
        s.row.ease({...fade, delay: STAGGER_MS * s.cards.length});
    }

    // ---------- the fingers ----------
    _gestures(s) {
        const click = new Clutter.ClickGesture();
        click.connect('notify::pressed', () => this._press(s, click.pressed ? this._hit(s, click.get_coords_abs()) : null));
        click.connect('recognize', () => this._tap(s, this._hit(s, click.get_coords_abs())));
        s.view.add_action(click);

        const pan = new Clutter.PanGesture({begin_threshold: SLOP, required_button: 0, pan_axis: Clutter.PanAxis.Y});
        pan.connect('may-recognize', () => s.least < 0);
        let start = 0, samples = [];
        pan.connect('recognize', () => {
            this._press(s, null);
            s.fling?.stop();
            start = s.scroll;
            samples = [];
        });
        pan.connect('pan-update', () => {
            const y = pan.get_accumulated_delta_abs().get_y();
            samples.push([now(), y]);
            while (samples.length > 2 && now() - samples[0][0] > 80)
                samples.shift();
            const at = start + y;
            this._scrollTo(s, at - (at - clamp(at, s.least, 0)) * 0.6, true);       // soft beyond the ends
        });
        pan.connect('end', () => {
            const [t0, y0] = samples[0] ?? [0, 0], [t1, y1] = samples.at(-1) ?? [0, 0];
            const speed = t1 > t0 && now() - t1 < 60 ? (y1 - y0) / (t1 - t0) : 0;
            this._glide(s, clamp(s.scroll + speed * FLING_MS, s.least, 0));
        });
        pan.connect('cancel', () => this._glide(s, clamp(s.scroll, s.least, 0)));
        s.view.add_action(pan);

        // The first window lies below all this. Taken by its header it comes along, as at any other time; snap.js then
        // closes what is here.
        s.view.connect('event', (_, event) => {
            if (s.busy || ![Clutter.EventType.TOUCH_BEGIN, Clutter.EventType.BUTTON_PRESS].includes(event.type()))
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = event.get_coords(), at = s.window.get_frame_rect();
            if (x < at.x || x >= at.x + at.width || y < at.y || y >= at.y + HEADER)
                return Clutter.EVENT_PROPAGATE;
            const sprite = global.stage.context.get_backend().get_sprite(global.stage, event);
            return s.window.begin_grab_op(Meta.GrabOp.MOVING, sprite, event.get_time(), new Graphene.Point({x, y}));
        });

        s.view.connect('scroll-event', (_, event) => {
            const step = {[Clutter.ScrollDirection.UP]: 80, [Clutter.ScrollDirection.DOWN]: -80}[event.get_scroll_direction()];
            if (step)
                this._scrollTo(s, s.scroll + step);
            return Clutter.EVENT_STOP;
        });
        s.view.connect('key-press-event', (_, event) => {
            if (event.get_key_symbol() !== Clutter.KEY_Escape)
                return Clutter.EVENT_PROPAGATE;
            this.close();
            return Clutter.EVENT_STOP;
        });
    }

    _scrollTo(s, at, beyond = false) {
        s.scroll = beyond ? at : clamp(at, s.least, 0);
        s.content.translation_y = s.scroll;
        s.more.opacity = 255 * clamp((s.scroll - s.least) / MORE, 0, 1);       // only while there is more below
        s.passed.opacity = 255 * clamp(-s.scroll / MORE, 0, 1);                // and above
    }

    _glide(s, to) {
        const from = s.scroll, timeline = s.fling = new Clutter.Timeline({actor: s.view, duration: 400});
        timeline.connect('new-frame', () => this._scrollTo(s, lerp(from, to, 1 - (1 - timeline.get_progress()) ** 3), true));
        timeline.connect('completed', () => this._scrollTo(s, to, true));
        timeline.start();
    }

    // The card or the icon under a point of the stage.
    _hit(s, {x, y}) {
        const inside = actor => {
            const {origin, size} = actor.get_transformed_extents();
            return x >= origin.x && x < origin.x + size.width && y >= origin.y && y < origin.y + size.height;
        };
        return inside(s.port) && s.cards.find(c => inside(c.actor)) || s.icons.find(i => inside(i.actor)) || null;
    }

    _press(s, hit) {
        if (s.pressed === hit || s.busy)
            return;
        s.pressed?.actor.ease({scale_x: 1, scale_y: 1, duration: 120});
        const k = hit?.window ? 0.97 : 0.9;
        hit?.actor.ease({scale_x: k, scale_y: k, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        s.pressed = hit;
    }

    _tap(s, hit) {
        if (s !== this._open || s.busy)
            return;
        if (!hit)
            this.close();
        else if (hit.window)
            this._choose(s, hit);
        else
            this._launch(s, hit);
    }

    // ---------- chosen ----------
    // A picture of the first window over it: from now on nobody sees what the windows do behind the pictures.
    _cover(s) {
        const still = picture(s.window);
        still.actor.set_position(still.x - s.monitor.x, still.y - s.monitor.y);
        s.view.insert_child_above(still.actor, s.bed);
        s.cover = still.actor;
    }

    _choose(s, {window, actor, shot}) {
        if (!isAlive(window))
            return;
        s.busy = true;
        const {origin, size} = shot.get_transformed_extents();
        const from = {x: origin.x - s.monitor.x, y: origin.y - s.monitor.y, width: size.width, height: size.height};
        this._cover(s);
        if (window.minimized) {
            Main.wm.skipNextEffect(window.get_compositor_private());
            window.unminimize();
        }
        const still = picture(window);
        const flying = this._fly(s, window, still, from, s.area);
        [s.row, ...s.cards.map(c => c.actor)].forEach(a => a !== actor && a.ease({opacity: 0, duration: OUT_MS}));
        actor.opacity = 0;
        this._join(s, window);
        flying.then(() => s === this._open && this._finish(s, window));
    }

    // The two belong together from here on; the pictures are there, so nothing of the way is seen.
    _join(s, window) {
        const [first, second] = s.side === 'first' ? [s.window, window] : [window, s.window];
        global.stage.set_key_focus(null);       // the apps have the keys again
        this._host.pairs.join(first, second, 'both');
    }

    _finish(s, window) {
        const hand = () => {
            if (s !== this._open)
                return;
            this._open = null;
            this._unwatch(s);
            this._leaving.add(s);
            s.view.reactive = false;
            s.chosen = true;
            // what is seen is what the app draws now: nothing has to fade, the pictures go once that is all there
            if (s.sharp)
                this._after(s, Math.max(0, s.sharp - now()), () => this._drop(s));
            else
                this._reveal(s);
        };
        if (s.sharp)
            hand();
        else
            this._when(s, () => this._isShort(s, window), hand);
    }

    // Has it got its half, along the long side of the screen?
    _isShort(s, window) {
        const {width, height} = window.get_frame_rect(), room = window.get_work_area_current_monitor();
        return !isAlive(window) || (s.upright ? height < room.height : width < room.width);
    }

    // The pictures go, and behind them everything is where it belongs.
    _reveal(s) {
        const fade = {opacity: 0, duration: REVEAL_MS, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD};
        this._uncover(s, REVEAL_MS);
        s.view.ease({...fade, onStopped: () => this._drop(s)});
    }

    // The strip is given back: what covers it goes, and its ink changes along with it.
    _uncover(s, ms) {
        if (!s.patch || s.uncovered)
            return;
        s.uncovered = true;
        s.patch.ease({opacity: 0, duration: ms, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD});
        this._host.strip.cover(null, 0, 0, ms);
    }

    // The picture flies from `from` to `to` and grows on the way; what does not fit into the shape of the half is
    // cut off at the right, or below, as apps begin their lines at the upper left corner and will do so there too.
    // It is made as large as it gets there, so it is sharp at the end. What is seen of it goes straight from the one
    // rectangle to the other, so it never reaches over what lies beside its half. And as soon as the app has drawn
    // itself for the half, that comes into the picture: it lands as what will be there.
    _fly(s, window, still, from, to) {
        const lens = still.actor;
        const k = Math.max(to.width / still.width, to.height / still.height);
        const w = still.width * k, h = still.height * k;
        lens.set_size(w, h);
        const rounded = new Rounded();
        lens.add_effect(rounded);
        const box = new Clutter.Actor({clip_to_allocation: true});      // for the new drawing, without the shadows
        lens.add_child(box);
        s.view.add_child(lens);
        let t = 0, fresh = null, landed = false;
        const step = () => {
            const scale = lerp(from.width / w, 1, t);
            const width = lerp(from.width, to.width, t) / scale, height = lerp(from.height, to.height, t) / scale;
            lens.set_scale(scale, scale);
            lens.set_position(lerp(from.x, to.x, t), lerp(from.y, to.y, t));
            rounded.shape({rect: [0, 0, width, height], radius: RADIUS * (1 - t), ring: RING * (1 - t), scale});
            box.set_size(width, height);
            if (fresh) {
                const frame = window.get_frame_rect(), buffer = window.get_buffer_rect();
                const size = Math.max(width / frame.width, height / frame.height);
                fresh.set_size(buffer.width * size, buffer.height * size);
                fresh.set_position((buffer.x - frame.x) * size, (buffer.y - frame.y) * size);
            }
        };
        const appear = () => {
            const frame = window.get_frame_rect();
            if (fresh || frame.width !== to.width || frame.height !== to.height)
                return;
            fresh = new Clutter.Clone({source: window.get_compositor_private(), opacity: 0});
            box.add_child(fresh);
            step();
            fresh.ease({opacity: 255, duration: FRESH_MS, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD});
            s.sharp = now() + FRESH_MS;         // from then on the picture is the window
            if (landed)
                this._uncover(s, FRESH_MS);
        };
        step();
        return new Promise(resolve => {
            const ms = St.Settings.get().enable_animations ? FLY_MS : 1;
            const timeline = s.flight = new Clutter.Timeline({actor: s.view, duration: ms});
            timeline.connect('new-frame', () => {
                t = 1 - (1 - timeline.get_progress()) ** 3;
                step();
                const left = ms - timeline.get_elapsed_time();
                if (s.sharp && left <= UNCOVER_MS)
                    this._uncover(s, Math.max(0, left));
            });
            timeline.connect('completed', () => {
                t = 1;
                step();
                landed = true;
                if (s.sharp)
                    this._uncover(s, FRESH_MS);
                resolve();
            });
            window.connectObject('size-changed', appear, lens);
            appear();
            timeline.start();
        });
    }

    // ---------- an app that is not running yet ----------
    // Its icon waits in the middle of the half until its window is there. Everything else is hidden by the pictures,
    // and so is what the window does before it has got its half.
    _launch(s, {app, actor}) {
        s.busy = true;
        this._cover(s);
        [s.content, ...s.icons.map(i => i.actor)].forEach(a => a !== actor && a.ease({opacity: 0, duration: OUT_MS}));
        actor.ease({
            x: s.area.x + (s.area.width - CELL) / 2 - s.row.x, y: s.area.y + (s.area.height - CELL) / 2 - s.row.y,
            scale_x: 1.35, scale_y: 1.35, duration: FLY_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => actor.ease({
                scale_x: 1.15, scale_y: 1.15, opacity: 150, duration: 700, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                repeatCount: -1, autoReverse: true,
            }),
        });
        const id = app.get_id().replace(/\.desktop$/, '').toLowerCase();
        const wmClass = app.get_app_info()?.get_startup_wm_class()?.toLowerCase();
        const its = window => window.get_window_type() === Meta.WindowType.NORMAL && !window.get_transient_for() &&
            (Shell.WindowTracker.get_default().get_window_app(window) === app ||
             [id, wmClass].includes(window.get_wm_class()?.toLowerCase()));
        global.display.connectObject('window-created', (_, window) => window.connectObject(
            // the shell would let it grow out of nothing while our pictures give way to it
            'configure', () => {
                if (s === this._open && its(window))
                    Main.wm.skipNextEffect(window.get_compositor_private());
            },
            'shown', () => {
                window.disconnectObject(s);
                if (s !== this._open || !its(window))
                    return;
                global.display.disconnectObject(s);
                this._join(s, window);
                this._finish(s, window);
            }, s), s);
        this._after(s, LAUNCH_MS, () => this.close());
        app.open_new_window(-1);
    }

    // ---------- what ends it ----------
    _watch(s) {
        const {window} = s;
        window.connectObject(
            'unmanaged', () => this.close({now: true, fill: false}),
            'notify::minimized', () => this.close({now: true}), s);
        global.display.connectObject('notify::focus-window', () => {
            const focus = global.display.focus_window;
            if (focus && root(focus) !== window && !s.busy)
                this.close();
        }, s);
        global.workspace_manager.connectObject('active-workspace-changed', () => this.close({now: true}), s);
        global.backend.get_monitor_manager().connectObject('monitors-changing', () => this.close({later: true}), s);
        Main.overview.connectObject('showing', () => this.close({now: true}), s);
        this._host.touches.connectObject('tap', (_, x, y, actor) => {
            if (!s.busy && actor && !s.view.contains(actor))       // on the strip, or on the taskbar
                this.close();
        }, s);
        // the app loses the keys, so its on-screen keyboard goes, and Escape comes to us
        global.stage.set_key_focus(s.view);
    }

    _unwatch(s) {
        [s.window, global.display, global.workspace_manager, global.backend.get_monitor_manager(), Main.overview, this._host.touches]
            .forEach(source => source.disconnectObject(s));
        if (global.stage.get_key_focus() === s.view)
            global.stage.set_key_focus(null);
    }

    // then() as soon as test() says so, or after LATE_MS at the latest; and the app has had a moment to paint.
    _when(s, test, then) {
        const until = now() + LATE_MS;
        const look = () => {
            if (test() || now() > until)
                this._after(s, PAINT_MS, then);
            else
                this._after(s, 15, look);
        };
        look();
    }

    _after(s, ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            s.timers.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        s.timers.add(id);
    }

    _drop(s) {
        const {view} = s;
        if (!view)
            return;             // destroying it ends the movement, which comes here again
        s.view = null;
        this._leaving.delete(s);
        s.timers.forEach(id => GLib.source_remove(id));
        s.timers.clear();
        s.flight?.stop();
        s.fling?.stop();
        s.cards.forEach(card => card.window.disconnectObject(card));
        s.cards = [];
        if (s.patch) {
            this._host.strip.cover(null);
            s.patch.destroy();
            s.patch = null;
        }
        view.destroy();
        // the keys come back once nothing lies over the apps, if the text field they were open for is still in front
        if (s.chosen && this._host.tablet && s.typed && global.display.focus_window === s.typed && this._host.board.typing)
            Main.keyboard.open(Main.layoutManager.primaryIndex);
    }
}
