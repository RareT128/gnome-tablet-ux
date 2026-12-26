// Tablet mode goes on: the window in front grows from its place until it fills the screen, while
// what it shows travels to where it will be then; the taskbar slides down and leaves the strip
// behind, and the icons of the open apps, the time and the battery fly from the one to the other.
// When the tablet becomes a laptop again, everything goes the other way.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import {layout, match} from './match.js';
import {Flight} from './minis.js';
import {give, paint, Pieces, take} from './picture.js';
import {attempt, clamp, isBehind, isX11, lerp, Scene} from './scene.js';
import {StatusFlight} from './status.js';
import * as View from './view.js';

const FADE = [0.05, 0.45];      // progress over which the window's old look gives way to the new one
const RADIUS = 16;              // of its corners, at least as round as those of any app
const SHADE = 0.35;
const REACH = 28;               // px, of the shadow
const SLOWEST_MS = [100, 260];  // [quiet, enough], see _pace

// For what is painted into a picture of its own first, see Outline. Clutter rounds the scale of the screen up for that: at
// 1.25 it takes 2, two and a half times as many pixels as the panel has. So this one is as large as the screen in pixels,
// says that its scale is 1, and is shown smaller.
const Sheet = GObject.registerClass(
class TabletUXSheet extends Clutter.Actor {
    vfunc_calculate_resource_scale() {
        return 1;
    }
});

// Rounds the corners of the window and lays its shadow around it.
const Outline = GObject.registerClass(
class TabletUXOutline extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, `
            uniform vec2 size, from, to, from2, to2;
            uniform float radius, shade, density;
        `, `
            vec2 at = cogl_tex_coord_in[0].xy * size;
            vec2 off = abs(at - (from + to) / 2.0) - (to - from) / 2.0 + radius;
            vec2 off2 = abs(at - (from2 + to2) / 2.0) - (to2 - from2) / 2.0 + radius;
            float d = min(length(max(off, 0.0)) + min(max(off.x, off.y), 0.0),
                length(max(off2, 0.0)) + min(max(off2.x, off2.y), 0.0)) - radius;
            float inside = clamp(0.5 - d * density, 0.0, 1.0);
            float dark = clamp(1.0 - d / ${REACH.toFixed(1)}, 0.0, 1.0);
            cogl_color_out = cogl_color_out * inside + vec4(0.0, 0.0, 0.0, shade * dark * dark * (1.0 - inside));
        `);
    }

    // Clutter would keep its texture until the next collection.
    vfunc_create_texture(context, width, height) {
        give(this.canvas);
        this.canvas = take(width, height);
        return this.canvas.texture;
    }

    /** Two windows, or twice the same. All of it in px of the screen, scale: of these to pixels. */
    set([x0, y0, x1, y1], [x2, y2, x3, y3], radius, shade, scale) {
        const {width, height} = this.get_actor();
        this.set_uniform_float('size', 2, [width / scale, height / scale]);
        this.set_uniform_float('from', 2, [x0, y0]);
        this.set_uniform_float('to', 2, [x1, y1]);
        this.set_uniform_float('from2', 2, [x2, y2]);
        this.set_uniform_float('to2', 2, [x3, y3]);
        this.set_uniform_float('radius', 1, [radius]);
        this.set_uniform_float('shade', 1, [shade]);
        this.set_uniform_float('density', 1, [scale]);
        this.queue_repaint();
    }
});

// A small one that is always on top keeps its place, see mode.js.
const isShown = window => window?.get_window_type() === Meta.WindowType.NORMAL && !window.minimized &&
    (!window.is_above() || window.is_maximized() || window.is_fullscreen()) &&
    window.showing_on_its_workspace() && window.located_on_workspace(global.workspace_manager.get_active_workspace());

// A picture of the lower edge of the screen, without some of what is there.
function lowerEdge(height, away) {
    const {stage} = global, [width, whole] = global.display.get_size(), were = away.map(actor => actor.opacity);
    const area = new Mtk.Rectangle({x: 0, y: whole - height, width, height}), scale = stage.get_capture_final_size(area)[3];
    away.forEach(actor => (actor.opacity = 0));
    try {
        return {canvas: paint(area, scale), width, height};
    } finally {
        away.forEach((actor, i) => (actor.opacity = were[i]));
    }
}

export class Grow extends Scene {
    /** into: does tablet mode go on? bar, strip: how high the taskbar and the strip are; host: {strip, taskbar, minis, status} */
    constructor({into, bar, strip, host, ...options}) {
        super(options);
        Object.assign(this, {_into: into, _bar: bar, _strip: strip, _host: host});
        this._front = global.get_window_actors().map(actor => actor.meta_window).filter(isShown).at(-1) ?? null;
        this._frame = this._outer(this._front);
        // where the others are now: one of them may be going to stand beside it, see _match()
        this._places = new Map(global.get_window_actors().map(a => a.meta_window).filter(isShown)
            .map(w => [w, this._outer(w)]));
        this._bare = {};            // pictures of the strip and of the bar, see _part()
        attempt(() => (this._flies = this._part(!into)));
    }

    // Behind the cover nothing takes its time: what would still be growing or changing its colour in the picture of the
    // new state is there at once.
    async prepare(...change) {
        const settings = St.Settings.get();
        settings.inhibit_animations();
        try {
            return await super.prepare(...change);
        } finally {
            settings.uninhibit_animations();
        }
    }

    async _look() {
        this._host.strip.actor.get_allocation_box();        // lays out the ground it has got just now
        if (this._flies) {
            this._flies = false;
            attempt(() => (this._flies = !this._isOther(this._outer(this._front)) &&
                this._part(this._into) && this._flight.rehearse(this._there) && this._signs.rehearse(this._status, this._bar)));
        }
        await super._look();
    }

    // The icons of the open apps, the time and the battery are in both pictures of the screen, but not in what the way from one to
    // the other is made of: there they fly. So each has a second one with it, of the lower edge without them, and the taskbar a third
    // one without any of its places, which come to be seen one by one as they do when it is pulled out. If that fails, or
    // if there are none, nothing flies: the taskbar takes its icons with it, and the strip brings its own.
    _part(tablet) {
        const {_host: {taskbar, minis, status}, _into: into} = this;
        if (tablet && into && !(minis.appear() && status.appear()))
            return false;
        if (tablet) {
            this._flight = new Flight(minis, this._sheet);
            this._signs = new StatusFlight(status, this._sheet);
        } else {
            this._there = Flight.among(taskbar, this._flight);
            this._status = taskbar.status;
        }
        const without = tablet ? {strip: [minis.actor, status.actor]}
            : {bar: [...this._there.cells, ...StatusFlight.away(this._status)], places: this._there.away};
        if (!tablet && !without.places.length)
            return false;
        for (const [what, away] of Object.entries(without))
            this._bare[what] = this._unseen(() => lowerEdge(tablet ? this._strip : this._bar, away));
        return true;
    }

    get _kind() {
        return this._into ? 'tablet' : 'laptop';
    }

    get _canvases() {
        return [...super._canvases, this._outline?.canvas, ...Object.values(this._bare ?? {}).map(({canvas}) => canvas)];
    }

    // Its frame, and whether it stands free there.
    _outer(window) {
        if (!window?.get_compositor_private() || window.is_fullscreen())
            return null;
        const {x, y, width, height} = window.get_frame_rect();
        return {x, y, width, height, free: !window.get_maximize_flags()};      // a half has square corners, too
    }

    // The others will be behind this one. In laptop mode they may come to light again.
    _visible(windows) {
        const front = this._into && this._front;
        if (!front)
            return windows;
        // the other one of a pair in view has to draw itself for its half just the same
        const halves = this.halves(), both = halves.includes(front) ? halves : [front];
        return windows.filter(w => both.includes(w) || w.get_transient_for() === front);
    }

    _watchWindows() {
        const windows = super._watchWindows();
        this._were = new Map(this._layered.map(w => [w, w.is_maximized()]));
        return windows;
    }

    // When its window gets maximized, or stops being it, Firefox is wrong about its size at first,
    // and lays itself out anew after a pause. X11 apps take their time in any case.
    get _pace() {
        return this._windows.some(isX11) || this._layered.some(w => w.is_maximized() !== this._were.get(w))
            ? SLOWEST_MS : super._pace;
    }

    // Does more change than the window in front and what is below it?
    _isOther(after) {
        // the app is late: its window should fill the screen and does not
        const late = after && !after.free && (after.height < this._h - (this._into ? this._strip : this._bar) || isBehind(this._front));
        // if a film fills the whole screen, there is neither a taskbar nor a strip to be seen
        return this._delta || !this._frame !== !after || late || this._front?.is_fullscreen();
    }

    _match(a, b) {
        const {_frame: before, _w: w, _h: h, _into: into} = this, after = this._outer(this._front);
        const bar = h - this._bar, strip = h - this._strip;         // where they begin
        if (this._isOther(after))
            return super._match(a, b);
        let found = {cells: [], share: 1};
        if (before) {
            // a free window has a border of its own, which stays out of it
            const region = ({x, y, width, height, free}, low, picture) => {
                const s = picture.scale, edge = free ? 1 : 0;
                const r = [Math.ceil(clamp(x, 0, w) / s) + edge, Math.ceil(clamp(y, 0, low) / s) + edge,
                    Math.floor(clamp(x + width, 0, w) / s) - edge, Math.floor(clamp(y + height, 0, low) / s) - edge];
                if (free && r[2] - r[0] > RADIUS && r[3] - r[1] > RADIUS)
                    picture.square(r, RADIUS / s);
                return r;
            };
            const way = (from, to) => [region(from, into ? bar : strip, a), region(to, into ? strip : bar, b)];
            const small = ([x0, y0, x1, y1]) => x1 - x0 < 8 || y1 - y0 < 8;
            const regions = way(before, after);
            if (regions.some(small))
                return super._match(a, b);
            // The other one of a pair in view goes to its half at the same time, under the one in front.
            const halves = into ? this.halves() : [];
            const other = halves.includes(this._front) ? halves.find(w => w !== this._front) : null;
            let beside = this._places.get(other) && this._outer(other);
            beside &&= way(this._places.get(other), beside);
            if (beside?.some(small))
                beside = null;
            if (regions.every(([x0, y0, x1]) => !x0 && !y0 && x1 === a.w)) {
                found = this._compare(...into ? [b, strip, a, bar] : [a, strip, b, bar]);
            } else {
                found = match(a, b, a.scale, beside ? [beside, regions] : [regions]);
                this._ends = [regions, beside ?? regions].map(two => two.map(r => r.map(v => v * a.scale)));
            }
        }
        this._layers(bar, strip, before?.free || after?.free);
        this._log.same = `${Math.round(found.share * 100)} %`;
        return found.cells;
    }

    // It fills the screen anyway, and only gets taller: the way of the keyboard, see view.js.
    _compare(tall, h1, low, h0) {
        const cut = ({dots, line, w, scale}, height) => ({dots, line, w, h: Math.round(height / scale)});
        const {bands, share} = View.compare(cut(tall, h1), cut(low, h0), tall.scale);
        [this._tall, this._low] = this._into ? [this._new, this._old] : [this._old, this._new];
        this._heights = [h1, h0];
        // the picture of the tall window has everything that can be seen on the way
        this._sheet.set_child_above_sibling(this._low, this._tall);
        this._tall.lap = true;
        this._low.lap = false;
        return {cells: bands, share};
    }

    // What the window grows over: the desktop without the taskbar, the strip, the taskbar.
    _layers(bar, strip, free) {
        const {_w: w, _h: h, _sheet: sheet} = this, there = this._tall ?? this._new;
        const [laptop, tablet] = this._into ? [this._before, this._after] : [this._after, this._before];
        const lower = this._flies ? this._bare : {strip: tablet, bar: laptop};
        const add = (picture, pieces) => {
            const layer = new Pieces();
            layer.setPicture(picture);
            layer.set_size(w, h);
            layer.pieces = pieces;
            sheet.insert_child_below(layer, there);
            return layer;
        };
        const foot = (picture, y, x0 = 0, x1 = w) => add(picture, [x0, y, x1, h, x0, picture.height - h + y, x1, picture.height]);
        add(laptop, [0, 0, w, bar, 0, 0, w, bar, 0, bar, w, h, 0, bar - 1, w, bar - 0.5]);
        this._stripe = foot(lower.strip, strip);
        this._taskbar = [foot(lower.bar, bar)];
        for (const icon of this._flies ? this._there.icons : [])
            this._taskbar.push(icon.cell = foot(lower.places, bar, icon.line.x, icon.line.x + icon.line.width));
        if (free) {
            const scale = this._scale = this._before.canvas.w / w;
            const window = new Sheet({width: w * scale, height: h * scale, scale_x: 1 / scale, scale_y: 1 / scale});
            sheet.add_child(window);
            for (const pieces of [this._new, this._old]) {
                sheet.remove_child(pieces);
                pieces.set_scale(scale, scale);
                window.add_child(pieces);
            }
            this._outline = new Outline();
            window.add_effect(this._outline);
        }
        if (this._flies) {
            for (const {actor} of [this._flight, this._signs]) {
                sheet.set_child_above_sibling(actor, null);
                actor.show();
            }
        }
        this._whole = new Pieces({width: w, height: h});
        this._cover.add_child(this._whole);
    }

    _place(p) {
        if (!this._whole) {
            super._place(p);
            return;
        }
        // it begins and ends with nothing but the picture itself. What lies below something else would shine through
        // while the cover fades.
        this._whole.visible = p === 0 || p === 1;
        this._sheet.visible = p < 1;
        if (this._whole.visible) {
            this._whole.setPicture(p ? this._after : this._before);
            this._whole.whole();
        }
        const q = this._into ? p : 1 - p;           // how much of a tablet it is
        if (this._tall) {
            View.layout(this._cells, 'tall', 1 - q, ...this._heights, this._tall.pieces);
            View.layout(this._cells, 'low', 1 - q, ...this._heights, this._low.pieces);
        } else {
            layout(this._cells, 'a', p, this._old.pieces);
            layout(this._cells, 'b', p, this._new.pieces);
        }
        // together the strip and the taskbar are one bar that gets lower: the same as when the taskbar is pulled out
        this._stripe.dy = (this._strip - this._bar) * (1 - q);
        this._stripe.opacity = 255 * clamp(q * 2, 0, 1);
        this._taskbar.forEach(layer => (layer.dy = this._bar * q));
        this._new.queue_redraw();       // or the outline would be put around the picture it had before
        if (this._outline) {
            const [one, two] = this._ends.map(([a, b]) => a.map((v, i) => lerp(v, b[i], p)));
            this._outline.set(one, two, RADIUS * (1 - q), SHADE * clamp(q * 8, 0, 1) * (1 - q), this._scale);
        }
        if (this._tall) {
            this._low.opacity = Math.round(255 * (1 - clamp((q - FADE[0]) / (FADE[1] - FADE[0]), 0, 1)));
            this._cover.queue_redraw();
        } else {
            this._fade(p, FADE);
        }
        if (this._flies) {
            this._flight.fly(1 - q);
            this._signs.fly(1 - q);
        }
    }
}
