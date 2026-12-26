// A swipe along the pill leads from stop to stop: from an app to the one beside it in the row of small icons, and where
// two of them share the screen (pairs.js), from the left one to both, and from both to the right one.
//
// What is seen on the way is drawn here, over the windows: the real ones cannot be seen meanwhile. So those that will
// have another size get it at once, behind pictures of how they are now, and are shown when they have drawn it.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {layout, match} from './match.js';
import {give, photograph, Pieces} from './picture.js';
import {attempt, clamp, hush, now, paint} from './scene.js';

const GAP = 28;                 // px between two stops while they move aside
const SOFT = 0.12;              // of the width: where there is nothing to go to, it gives way by so much at most
const CARRIED = 2;              // px of a window that are carried on where it is shorter than its room,
const LINE = 2;                 // from just inside its edge: many apps draw a line right there
const [READY_MS, QUIET_MS] = [350, 40]; // for so long an app may take to draw its new size; so long after that it is done
const [FADE_MS, GLIDE_MS] = [140, 240];
const CROSS = [0.1, 0.4];       // of the glide: the old picture gives way to the new one
const SIDES = ['first', 'second'];

const root = window => window.find_root_ancestor();
const actorsOf = window => global.get_window_actors().filter(a => !a.is_destroyed() && a.meta_window && root(a.meta_window) === window);
const smooth = t => t * t * (3 - 2 * t);

// One window where it is to be seen: `rect`; its dialogs go with it. With a picture, the window itself is hidden in it
// until it is shown(): the picture stays where the window has been, and its edge is carried on to where rect ends.
class Card {
    constructor(window, rect, picture = null) {
        Object.assign(this, {window, rect, picture});
        this.actor = new Clutter.Actor();
        this.live = actorsOf(window).map(source => {
            const clone = new Clutter.Clone({source});
            clone.add_constraint(new Clutter.BindConstraint({source, coordinate: Clutter.BindCoordinate.POSITION}));
            this.actor.add_child(clone);
            return clone;
        });
        if (picture) {
            this.live[0].opacity = 0;       // mapped, or the app would not be told when to draw
            this.still = new Clutter.Actor();
            this.actor.insert_child_above(this.still, this.live[0]);
            this._carry(picture);
        }
    }

    _carry({content, frame}) {
        const {x, y, width, height} = frame, {rect} = this;
        const whole = new Clutter.Actor({x, y, width, height, content});
        this.still.add_child(whole);
        // on every side: the room there is beside it, and where the line at its edge ends if there is any
        const rooms = [x - rect.x, y - rect.y, rect.x + rect.width - x - width, rect.y + rect.height - y - height];
        const [left, top, right, bottom] = rooms.map(room => room > 0 ? LINE : 0);
        whole.set_clip(left, top, width - left - right, height - top - bottom);
        // [sideways?, from, to, the part of the picture that goes on there]; one px over it, or a hair may show between
        for (const [across, from, to, edge] of [
            [true, rect.x, x + left + 1, left], [true, x + width - right - 1, rect.x + rect.width, width - right - CARRIED],
            [false, rect.y, y + top + 1, top], [false, y + height - bottom - 1, rect.y + rect.height, height - bottom - CARRIED]]) {
            if (to - from <= LINE)
                continue;
            const clone = new Clutter.Clone({source: whole}), by = (to - from) / CARRIED, at = from - edge * by;
            clone.set_clip(...across ? [edge, 0, CARRIED, height] : [0, edge, width, CARRIED]);
            clone.set(across ? {x: at, y, scale_x: by} : {x, y: at, scale_y: by});
            this.still.add_child(clone);
        }
    }

    /** Where its picture or its window is. */
    get frame() {
        return this.picture?.frame ?? this.window.get_frame_rect();
    }

    clip({x, y, width, height}) {
        this.actor.set_clip(x, y, Math.max(0, width), Math.max(0, height));
    }

    /** The window as it is by now, in place of its picture, in so many ms. */
    shown(ms) {
        const ease = {duration: ms, mode: Clutter.AnimationMode.EASE_OUT_QUAD};
        this.live[0]?.ease({opacity: 255, ...ease});
        this.still?.ease({opacity: 0, ...ease});
    }
}

export class Tour {
    /** host: {pairs, strip, minis} */
    constructor(host) {
        this._host = host;
        const workspace = global.workspace_manager.get_active_workspace(), {minis, pairs} = host;
        const windows = [...new Set(global.display.get_tab_list(Meta.TabList.NORMAL_ALL, workspace).map(root))]
            .filter(w => !w.minimized && !w.skip_taskbar && w.get_compositor_private());
        const focus = global.display.focus_window && root(global.display.focus_window);
        const front = windows.includes(focus) ? focus : windows[0];
        const place = new Map(windows.map(w => [w, minis.indexOf(w)]));
        windows.sort((v, w) => place.get(v) - place.get(w) || v.get_stable_sequence() - w.get_stable_sequence());
        this._stops = pairs.stops(windows);
        const holds = s => s.windows.includes(front);
        const at = this._stops.findIndex(s => holds(s) && s.face === (s.pair?.face ?? null));
        this._at = at >= 0 ? at : Math.max(0, this._stops.findIndex(holds));
        this._room = workspace.get_work_area_for_monitor(Main.layoutManager.primaryIndex);
        this._pictures = new Map();     // window → {content, frame}: how it was before it got another size
        this._views = new Map();        // step → what is seen on the way there
        this._shaped = null;            // the pair whose windows are not as its face says
        this._canvases = [];
        this.offset = 0;                // of the finger, px

        this.actor = new Clutter.Actor();
        global.window_group.add_child(this.actor);
        this._here = this._stops.length ? this._view(this._stops[this._at]) : null;
        this._hidden = new Map();       // every window actor, with its opacity
        for (const actor of global.get_window_actors()) {
            if (actor.is_destroyed() || actor.meta_window.get_window_type() === Meta.WindowType.DESKTOP)
                continue;
            actor.remove_all_transitions();     // a window that is just opening is all there now
            this._hidden.set(actor, actor.opacity);
            actor.opacity = 0;
            actor.connectObject(
                'destroy', () => this._hidden.delete(actor),
                'damaged', () => (this._painted = now()), this);
        }
        for (const window of windows) {
            window.connectObject(
                'size-changed', () => (this._painted = now()),
                'unmanaged', () => this._onClosed(window), this);
        }
        this._windows = windows;
        global.display.connectObject('restacked', () => global.window_group.set_child_above_sibling(this.actor, null), this);
        global.compositor.disable_unredirect();     // or a film could go to the screen past what is drawn here
    }

    get _width() {
        return Main.layoutManager.primaryMonitor.width;
    }

    get gone() {
        return !this.actor;
    }

    // One that is not to be seen has been closed: the way goes on without it.
    _onClosed(window) {
        const views = [this._here, ...this._views.values()];
        if (views.some(view => view?.cards.some(card => card.window === window))) {
            this.drop();
            return;
        }
        const here = this._stops[this._at];
        window.disconnectObject(this);
        this._windows = this._windows.filter(w => w !== window);
        this._stops = this._host.pairs.stops(this._windows);
        this._at = this._stops.findIndex(s => s.windows[0] === here.windows[0] && s.face === here.face);
        if (this._at < 0)
            this.drop();
    }

    // ---------- what there is to be seen ----------
    _picture(window) {
        let picture = this._pictures.get(window);
        if (!picture) {
            const actor = window.get_compositor_private(), {x, y, width, height} = window.get_frame_rect(), {opacity} = actor;
            actor.opacity = 255;
            try {
                picture = {content: actor.paint_to_content(new Mtk.Rectangle({x, y, width, height})), frame: {x, y, width, height}};
            } finally {
                actor.opacity = opacity;
            }
            this._pictures.set(window, picture);
        }
        return picture;
    }

    // resized: will it get another size while this is seen? Then it must not be seen doing it.
    _card(window, rect, resized = false) {
        const still = resized || this._pictures.has(window) || !this._drawn({window, rect});
        return new Card(window, rect, still ? this._picture(window) : null);
    }

    // A stop as a whole: its one window, or both.
    _view(stop) {
        const {pairs} = this._host, actor = new Clutter.Actor(), both = stop.face === 'both';
        const cards = stop.windows.map((window, i) => {
            const rect = !stop.pair ? window.get_frame_rect()
                : both ? pairs.half(SIDES[i], stop.pair, this._room) : this._room;
            const card = this._card(window, rect);
            if (card.picture)
                card.clip(rect);
            return card;
        });
        // as they lie on each other: so the shadow of the upper one stays where it is
        const height = card => global.get_window_actors().indexOf(card.window.get_compositor_private());
        [...cards].sort((a, b) => height(a) - height(b)).forEach(card => actor.add_child(card.actor));
        this.actor.add_child(actor);
        return {stop, actor, cards};
    }

    // Between two stops of one pair: the one that is full in one of them stays, and the other one slides out over its
    // end of the screen, or in from there; where the two meet is the divider. Standing, the one that goes or comes
    // moves aside instead, as the finger does: the lower one to the right, the upper one to the left.
    _divider(here, there) {
        const {pairs} = this._host, {pair} = there, room = this._room;
        const keep = there.face === 'both' ? here.face : there.face, away = keep === 'first' ? 'second' : 'first';
        // s: where the divider is, or how far aside the other one is. It can be between `ends`, it is at `from`
        // now, and at `rest` while both are where they belong.
        let ends, rest, from;
        if (pairs.upright) {
            const gone = keep === 'first' ? this._width : -this._width;
            [ends, rest, from] = [[Math.min(0, gone), Math.max(0, gone)], 0, here.face === 'both' ? 0 : gone];
        } else {
            const half = pairs.half('first', pair, room).width, length = room.width;
            ends = keep === 'first' ? [half, length] : [0, half];
            [rest, from] = [half, here.face === 'both' ? half : keep === 'first' ? length : 0];
        }
        const kept = this._card(pair[keep], room, true), going = this._card(pair[away], pairs.half(away, pair, room));
        if (going.picture)
            going.clip(going.rect);
        const actor = new Clutter.Actor();
        actor.add_child(kept.actor);
        actor.add_child(going.actor);       // over the other one, with its shadow
        this.actor.add_child(actor);
        return {stop: there, actor, cards: [kept, going], keep, ends, rest, from};
    }

    // step: -1 to the stop before this one, 1 to the one after it; null if there is none
    _toward(step) {
        let view = this._views.get(step);
        if (view === undefined) {
            const here = this._stops[this._at], there = this._stops[this._at + step];
            // two that cannot both be seen at once have no divider between them, see pairs.stops()
            const divided = there?.pair && there.pair === here.pair && [here.face, there.face].includes('both');
            view = !there ? null : divided ? this._divider(here, there) : this._view(there);
            view?.actor.hide();
            this._views.set(step, view);
        }
        return view;
    }

    // Only one way at a time gets its windows into their new shape; those of the other one go back to the old.
    _shape(stop) {
        const {pairs} = this._host, pair = stop?.pair && stop.face !== stop.pair.face ? stop.pair : null;
        if (this._shaped && this._shaped !== pair)
            pairs.shape(this._shaped, this._shaped.face);
        if (pair)
            pairs.shape(pair, stop.face);
        this._shaped = pair;
    }

    // ---------- the way ----------
    /** The finger has gone so far to the side, px. */
    move(px) {
        if (this.gone || !this._here)
            return;
        this.offset = px;
        const step = px > 0 ? -1 : 1;       // to the right comes the one that is to the left
        const view = Math.abs(px) > 0.5 ? this._toward(step) : null;
        if (view !== this._active) {
            this._active = view;
            this._shape(view?.stop);
        }
        for (const other of this._views.values())
            other?.actor.set({visible: other === view});
        this._here.actor.visible = !view?.ends;
        const here = this._here.stop, there = this._stops[this._at + step];
        const parts = [];
        let t;
        if (view?.ends) {
            const s = clamp(view.from + px, ...view.ends), [kept, going] = view.cards, by = s - view.rest;
            const {x, y, width, height} = this._room;
            // what stays is seen where the other one is not: standing it lies whole under that, lying beside it
            let shown = [0, by];
            if (!this._host.pairs.upright) {
                shown = view.keep === 'first' ? [0, s] : [s, width];
                kept.clip({x: x + shown[0], y, width: shown[1] - shown[0], height});
            }
            going.actor.translation_x = by;
            t = Math.abs(s - view.from) / (view.ends[1] - view.ends[0]);
            parts.push(...this._dividerGround(view, shown, by));
        } else {
            const span = this._width + GAP;
            if (!there) {
                const soft = this._width * SOFT;
                px = Math.sign(px) * soft * (1 - 1 / (1 + Math.abs(px) / soft));
            }
            this._here.actor.translation_x = px;
            parts.push(...this._ground(this._here, px));
            if (view) {
                view.actor.translation_x = px + step * span;
                parts.push(...this._ground(view, px + step * span));
            }
            t = Math.abs(px) / span;
        }
        this._host.strip.aside(parts);
        this._host.minis.between(here.windows, there?.windows ?? null, clamp(t, 0, 1), step);
    }

    // ---------- the strip goes on with the lower edge of what stands on it ----------
    _part(card, from, to, dx = 0) {
        const {x, width} = card.frame;
        return {window: card.window, x: x + dx, width, from: from + dx, to: to + dx};
    }

    // A stop, dx px aside. Standing, only the lower one of two touches the strip.
    _ground({stop, cards}, dx) {
        const seen = stop.face === 'both' && this._host.pairs.upright ? [cards[1]] : cards;
        return seen.map(card => this._part(card, card.rect.x, card.rect.x + card.rect.width, dx));
    }

    _dividerGround({keep, cards: [kept, going]}, shown, by) {
        const {x, width} = this._room, {rect} = going;
        // standing, only the lower one touches the strip: the upper one comes and goes high above it
        if (this._host.pairs.upright && keep === 'second')
            return [this._part(kept, x, x + width)];
        return [this._part(kept, x + shown[0], x + shown[1]), this._part(going, rect.x, rect.x + rect.width, by)];
    }

    /** Where the finger's way ends, px, if it would get to `meant`: at the next stop, or back where it began. */
    landing(meant) {
        const step = this.offset > 0 ? -1 : 1, view = this._active;
        if (!view || !this._stops[this._at + step])
            return 0;
        const way = view.ends ? view.ends[1] - view.ends[0] : this._width + GAP;
        // a divider goes on from a third of its short way; what goes over the whole width, from where apps do
        const go = meant * -step > (view.ends && !this._host.pairs.upright ? 0.3 * way : 0.25 * this._width);
        return go ? -step * way : 0;
    }

    // ---------- the end ----------
    /** The way is over, at `px` of landing(). Then the pictures give way to the windows. */
    async end(px) {
        if (this.gone || !this._here) {
            this.drop();
            return;
        }
        this.move(px);
        const there = px ? this._stops[this._at + (px > 0 ? -1 : 1)] : null;
        if (there)
            this._shaped = null;
        try {
            // Where it has arrived, as a stop of its own: with pictures of whatever has another size by now.
            const view = this._view(there ?? this._here.stop);
            for (const old of [this._here, ...this._views.values()])
                old?.actor.destroy();
            this._views.clear();
            this._here = view;
            this._active = null;
            if (there?.pair)
                this._host.pairs.show(there.pair, there.face);
            else if (there?.windows[0].get_compositor_private())      // it may have been closed meanwhile
                Main.activateWindow(there.windows[0]);
            const waiting = view.cards.filter(card => card.picture);
            if (waiting.length)
                await this._arrive(waiting);
        } catch (e) {
            console.error('tablet-ux: swipe:', e);
        }
        this.drop();
    }

    _wait(ms) {
        return new Promise(resolve => {
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._timer = 0;
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    // Has the window the size of rect?
    _drawn({window, rect}) {
        const {x, y, width, height} = window.get_frame_rect();
        return Math.abs(x - rect.x) + Math.abs(y - rect.y) + Math.abs(width - rect.width) + Math.abs(height - rect.height) <= 2;
    }

    // What is in the pictures glides to where it is in the windows by now; if an app is late, it fades.
    async _arrive(cards) {
        const since = now();
        let ready = false;
        while (!ready && now() - since < READY_MS) {
            await this._wait(8);
            if (this.gone)
                return;
            ready = cards.every(card => this._drawn(card)) && now() - (this._painted ?? 0) >= QUIET_MS;
        }
        const resized = cards.filter(card => {
            const {width, height} = card.picture.frame;
            return Math.abs(width - card.rect.width) + Math.abs(height - card.rect.height) > 2;
        });
        if (ready && resized.length) {
            await this._glide(cards, resized);
        } else {
            cards.forEach(card => card.shown(FADE_MS));
            await this._wait(FADE_MS);
        }
    }

    async _glide(cards, resized) {
        const take = () => resized.map(({rect}) => {
            const picture = photograph(global.stage, rect);
            this._canvases.push(picture.canvas);
            return picture;
        });
        const before = take();
        // and once more without what is drawn here, with the windows themselves
        const drawn = [this.actor, ...resized.flatMap(card => actorsOf(card.window))];
        const were = drawn.map(actor => actor.opacity);
        drawn.forEach((actor, i) => (actor.opacity = i ? 255 : 0));
        let after;
        try {
            after = take();
        } finally {
            drawn.forEach((actor, i) => (actor.opacity = were[i]));
        }
        const small = await Promise.all([...before, ...after].map(picture => picture.small));
        if (this.gone)
            return;
        const moving = resized.map((card, i) => {
            const [a, b] = [small[i], small[i + resized.length]], {cells} = match(a, b, a.scale);
            const sides = [[after[i], 'b'], [before[i], 'a']].map(([picture, side]) => {
                const pieces = new Pieces({x: card.rect.x, y: card.rect.y, width: card.rect.width, height: card.rect.height});
                pieces.setPicture(picture);
                pieces.lap = side === 'b';
                this.actor.add_child(pieces);
                return {pieces, side};
            });
            return {cells, sides};
        });
        small.forEach(picture => picture.release());
        const place = p => moving.forEach(({cells, sides}) => {
            for (const {pieces, side} of sides) {
                layout(cells, side, p, pieces.pieces);
                pieces.queue_redraw();
            }
            sides[1].pieces.opacity = 255 * (1 - smooth(clamp((p - CROSS[0]) / (CROSS[1] - CROSS[0]), 0, 1)));
        });
        place(0);
        resized.forEach(card => card.actor.hide());     // the pieces are there now
        cards.filter(card => !resized.includes(card)).forEach(card => card.shown(FADE_MS));
        await new Promise(resolve => {
            const timeline = this._timeline = new Clutter.Timeline({actor: this.actor, duration: GLIDE_MS});
            timeline.connect('new-frame', () => {
                hush();
                place(1 - (1 - timeline.get_progress()) ** 3);
            });
            timeline.connect('completed', resolve);
            timeline.start();
        });
    }

    /** Everything as it is, at once. Safe at any time. */
    drop() {
        const actor = this.actor;
        if (!actor)
            return;
        this.actor = null;
        attempt(
            () => this._shape(null),
            () => this._timeline?.stop(),
            () => this._timer && GLib.source_remove(this._timer),
            () => global.display.disconnectObject(this),
            () => this._windows.forEach(w => w.disconnectObject(this)),
            () => this._hidden.forEach((opacity, a) => {
                a.disconnectObject(this);
                a.opacity = opacity;
            }),
            () => actor.destroy(),
            () => this._canvases.forEach(give),
            () => global.compositor.enable_unredirect(),
            () => this._host.strip.settle(),
            () => this._host.minis.settle());
    }
}
