// The keyboard in two halves, under the thumbs: what lies behind its keys then, how they get from one
// kind of keyboard to the other, by themselves or led by two fingers, and which kind was chosen.
//
// Both kinds have their own pages (keys.js), laid out at once. Every key of the new one starts in the place
// and with the size of the key with the same character, and goes to its own: given its place anew in every
// frame, not stretched, so letters and corners keep their shape. The dark of the keyboard comes apart in two
// islands, and between them the ground of the strip goes on, so the app seems to reach the edge.
//
// Two thumbs can carry the islands up, to where the hands that hold the tablet are; below them the ground
// goes on as well.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {island as islandWidth} from './keys.js';
import {Rise} from './rise.js';
import {clamp, hush, lerp, now, Spring} from './scene.js';

const ROUND = 18;               // px, the inner upper corner of an island
const DARK = '#222226';         // of the keyboard, see stylesheet.css
const EDGE_LINE = '#414144';    // 1 px inside its edges, or it would melt into a dark app
const RESPONSE = 0.32;          // s, of the spring: done after 340 ms. Letters travel half a screen, and the eye follows.
const REACH = 130;              // px that each finger goes, on top of what it takes to be noticed, for all of the way
const GO = 0.25;                // let go beyond this part of the way (7 mm a finger in all), it goes on...
const FLICK = 1.5;              // ...unless the fingers are quick, this many ways a second
const STOP = 64;                // px: the heights at which raised halves come to rest
const FOLLOW = 0.15;            // s, of the spring they follow the thumbs with
const FILE = GLib.build_filenamev([GLib.get_user_state_dir(), 'tablet-ux', 'keyboard.json']);

/** What was chosen: {halves, lying, standing}, the last two how high the halves are, if they were moved. */
export function remembered() {
    try {
        const [, bytes] = GLib.file_get_contents(FILE);
        return JSON.parse(new TextDecoder().decode(bytes)) ?? {};
    } catch {
        return {};                  // not there yet, mostly
    }
}

export function remember(change) {
    try {
        const all = JSON.stringify({...remembered(), ...change});
        GLib.mkdir_with_parents(GLib.path_get_dirname(FILE), 0o700);
        GLib.file_set_contents(FILE, all);
    } catch (e) {
        console.warn('tablet-ux: the kind of keyboard is not remembered:', e.message);
    }
}

/**
 * What the keys lie on when they are in halves: the two islands, and between them the ground. It is a child
 * of the keyboard, so that whatever moves the keyboard moves it too, but it takes no room in its column.
 */
export const Backdrop = GObject.registerClass(
class TabletUXBackdrop extends Clutter.Actor {
    _init(strip) {
        super._init();
        this._split = 1;            // 0: the islands cover all of it, 1: they are where they belong
        this._tall = 0;             // px from the bottom of the keyboard; 0: as tall as the keyboard
        this._raise = 0;            // px the islands are above the bottom of the screen
        this._islands = 0;          // px, how tall they are; 0: from the top of the ground down to there
        this.wide = null;           // px, how far each island reaches in when the two are one keyboard
        // in the overview the strip has no ground: there it is dark between the halves too
        this._dark = new St.Widget({style: `background-color: ${DARK};`});
        // without windows the ground is a veil over the wallpaper, so the wallpaper has to lie below it
        this._paper = new Clutter.Clone({source: Main.layoutManager._backgroundGroup});
        this._ground = new Clutter.Clone({source: strip._grounds});
        // Both lines lie below both islands: where the two overlap there is one dark, without a line across it.
        const [leftLine, rightLine, left, right] = [1, 2, 3, 4].map(() => new St.Widget());
        Object.assign(this, {_lines: [leftLine, rightLine], _left: left, _right: right});
        this._round();
        /** For the keys that have no partner in the other kind, while they fade. */
        this.ghosts = new Clutter.Actor();
        for (const actor of [this._dark, this._paper, this._ground, ...this._lines, this._left, this._right, this.ghosts])
            this.add_child(actor);
        const fade = () => (this._paper.opacity = this._ground.opacity = strip._grounds.opacity);
        strip._grounds.connectObject('notify::opacity', fade, this);
        fade();
    }

    // The inner corners are round; the lower ones only where the islands have left the edge of the screen.
    _round() {
        const paint = (island, colour, round, left) => {
            const low = this._raise ? round : 0, corners = left ? [0, round, low, 0] : [round, 0, 0, low];
            island.style = `background-color: ${colour}; border-radius: ${corners.map(px => `${px}px`).join(' ')};`;
        };
        this._lines.forEach((line, i) => paint(line, EDGE_LINE, ROUND, !i));
        paint(this._left, DARK, ROUND - 1, true);
        paint(this._right, DARK, ROUND - 1, false);
    }

    get raise() {
        return this._raise;
    }

    set raise(px) {
        const was = this._raise;
        this._raise = px;
        if (!was !== !px)
            this._round();
        this.queue_relayout();
    }

    set islands(px) {
        this._islands = px;
        this.queue_relayout();
    }

    set split(value) {
        this._split = value;
        this.queue_relayout();
    }

    get tall() {
        return this._tall || this.get_parent()?.height || 0;
    }

    set tall(px) {
        this._tall = px;
        this.queue_relayout();
    }

    vfunc_get_preferred_width() {
        return [0, 0];
    }

    vfunc_get_preferred_height() {
        return [0, 0];
    }

    vfunc_allocate() {
        const {width: w, height: h} = this.get_parent();
        const box = (x1, y1, x2, y2) => new Clutter.ActorBox({x1, y1, x2, y2});
        this.set_allocation(box(0, 0, w, h));
        const top = h - this.tall, inner = this.wide ?? [w / 2 + ROUND, w / 2 + ROUND];
        const [left, right] = inner.map(px => lerp(px, islandWidth(), this._split));
        const {x, y, height} = Main.layoutManager.primaryMonitor;
        const [, , paperWidth, paperHeight] = this._paper.get_preferred_size();
        this._paper.allocate(box(-x, h - height - y, paperWidth - x, h - height - y + paperHeight));
        this._paper.set_clip(x, height + y - h + top, w, h - top);
        this._dark.allocate(box(0, top, w, h));
        this._ground.allocate(box(0, top, w, h));
        const above = this._islands ? h - this._islands - this._raise : top, below = h - this._raise;
        this._lines[0].allocate(box(0, above, left, below));
        this._lines[1].allocate(box(w - right, above, w, below));
        const low = this._raise ? below - 1 : below;        // at the edge of the screen there is none
        this._left.allocate(box(0, above + 1, left - 1, low));
        this._right.allocate(box(w - right + 1, above + 1, w, low));
        this.ghosts.allocate(box(0, 0, w, h));
    }
});

// The keys of the page that is shown: where each is on the screen, and its name, the same in both kinds.
function keysOf(kb) {
    return kb._currentPage.get_children().filter(key => key.keyButton).map(key => {
        const rect = actor => {
            const [x, y] = actor.get_transformed_position(), [w, h] = actor.get_transformed_size();
            return {x, y, w, h};
        };
        const button = key.keyButton, name = button.label || button.child?.icon_name || '';
        return {key, button, name: name.toLowerCase(), space: !!key.role?.space, ...rect(key), shown: rect(button)};
    });
}

// A copy of a key to fade away where it was.
function ghostOf({button}) {
    const ghost = new St.Button({style_class: button.get_style_class_name()});
    if (button.label)
        ghost.label = button.label;
    else
        ghost.child = new St.Icon(button.child?.gicon ? {gicon: button.child.gicon} : {icon_name: button.child?.icon_name});
    return ghost;
}

const centre = ({x, y, w, h}) => [x + w / 2, y + h / 2];
const far = (a, b) => Math.hypot(...centre(a).map((v, i) => v - centre(b)[i]));

// Who goes where between the keys of two pages, so that nothing crosses and nothing leaves the dark.
// halves: which kind `now` is. x, width: of the keyboard. Returns from: {keys, the old place of each key of
// `now` that flies, partners: the old keys that are taken, wide: see Backdrop}, and to: where old keys go.
function plan(old, now, halves, x, width) {
    const [inHalves, inWide] = halves ? [now, old] : [old, now];
    const rows = keys => {
        const lowest = Math.max(...keys.map(k => k.y));
        return k => Math.round((lowest - k.y) / k.h);       // counted from below
    };
    const [halfRow, wideRow] = [rows(inHalves), rows(inWide)];
    const middle = x + width / 2, leftHalf = h => centre(h)[0] < middle;
    // a key flies if it keeps to its row and to its side
    const flies = (h, w) => h.name === w.name && !h.space && !w.space && halfRow(h) === wideRow(w) &&
        (leftHalf(h) ? centre(w)[0] < middle + width / 8 && h.x <= w.x + 8
            : centre(w)[0] > middle - width / 8 && h.x >= w.x - 8);
    const pairs = [], keys = new Map(), partners = new Set(), to = new Map();
    for (const k of now) {
        const same = old.filter(o => halves ? flies(k, o) : flies(o, k));
        if (!same.length)
            continue;
        const was = same.reduce((p, q) => far(q, k) < far(p, k) ? q : p);
        keys.set(k.key, was);
        partners.add(was);
        pairs.push(halves ? [k, was] : [was, k]);
    }
    // the islands begin just beyond the outermost letters that are going to be theirs
    const inner = side => Math.max(...pairs.filter(([h]) => leftHalf(h) === !side)
        .map(([, w]) => (side ? x + width - w.x : w.x + w.w - x) + 3));
    const wide = pairs.some(([h]) => leftHalf(h)) && pairs.some(([h]) => !leftHalf(h)) ? [inner(0), inner(1)] : null;
    // the space bar tears: each half of it is what of the wide one lies in its island then
    const bar = inWide.find(k => k.space);
    for (const h of wide && bar ? inHalves.filter(k => k.space) : []) {
        const x1 = leftHalf(h) ? bar.x : Math.max(bar.x, x + width - wide[1] + 3);
        const x2 = leftHalf(h) ? Math.min(bar.x + bar.w, x + wide[0] - 3) : bar.x + bar.w;
        const part = {...bar, x: x1, w: x2 - x1};
        if (halves) {
            keys.set(h.key, part);
            partners.add(bar);
        } else {
            to.set(h, part);
        }
    }
    return {from: {keys, partners, wide}, to};
}

// Follows two fingers that are down, wherever they go: moved() after each of their movements, lifted() when
// one of them is no longer there. Returns the handler on the stage.
function follow(kb, fingers, moved, lifted) {
    return global.stage.connect('captured-event', (_, event) => {
        const type = event.type(), {TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_END, TOUCH_CANCEL} = Clutter.EventType;
        if (![TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_END, TOUCH_CANCEL].includes(type))
            return Clutter.EVENT_PROPAGATE;
        const slot = event.get_event_sequence()?.get_slot() ?? 0;
        const finger = fingers.find(f => f.slot === slot);
        if (type === TOUCH_BEGIN) {
            // other fingers on the keyboard type nothing meanwhile
            return kb.contains(global.stage.get_event_actor(event)) ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }
        if (!finger)
            return Clutter.EVENT_PROPAGATE;
        if (type === TOUCH_UPDATE) {
            [finger.x, finger.y] = event.get_coords();
            moved();
        } else {
            lifted(type === TOUCH_CANCEL);
        }
        return Clutter.EVENT_STOP;
    });
}

/** One change from one kind of keyboard to the other, on its way. */
export class Part {
    /**
     * halves: which kind it goes to. build(halves) shows the pages of that kind, at once, and gives the
     * keyboard its new height. held: the windows make room, so that the dark stays as tall until they do.
     * aim(on): it goes to the new kind from here on; done(): it has arrived, one way or the other.
     */
    constructor({kb, backdrop, halves, build, held, aim, done}) {
        Object.assign(this, {halves, _kb: kb, _backdrop: backdrop, _held: held, _aim: aim, _done: done, p: 0, to: null});
        const old = keysOf(kb), low = backdrop.raise;
        this.from = kb.height;
        kb.set_style('background-color: transparent; border-color: transparent;');     // the islands are its dark meanwhile
        build(halves);
        this.height = kb.height;
        this._raise = [low, backdrop.raise];
        backdrop.visible = true;
        backdrop.tall = this.from;
        kb.get_allocation_box();                                // the new keys have their places at once
        const [x, y] = kb.get_transformed_position();
        const page = this._page = kb._currentPage, [px, py] = page.get_transformed_position();
        const {from: begin, to: end} = plan(old, keysOf(kb), halves, x, kb.width);
        backdrop.wide = begin.wide;
        const froms = new Map([...begin.keys].map(([key, was]) =>
            [key, [was.x - px, was.y - py, was.x - px + was.w, was.y - py + was.h]]));
        this._fresh = keysOf(kb).map(k => k.key).filter(key => !froms.has(key));
        page.between = (key, place) => {
            const from = froms.get(key);
            if (!from)
                return null;
            const [x1, y1, x2, y2] = [place.x1, place.y1, place.x2, place.y2].map((to, i) => Math.round(lerp(from[i], to, this.p)));
            return new Clutter.ActorBox({x1, y1, x2, y2});
        };
        this._ghosts = old.filter(o => !begin.partners.has(o)).map(o => {
            const actor = ghostOf(o), from = [o.shown.x - x, o.shown.y - y, o.shown.w, o.shown.h];
            backdrop.ghosts.add_child(actor);
            // a half of the space bar goes to its part of the wide one, and waits there for it
            const part = end.get(o);
            const to = part && [part.x + o.shown.x - o.x - x, from[1] + part.y - o.y, part.w - (o.w - o.shown.w), from[3]];
            return {actor, from, to};
        });
        this.place(0);
    }

    /** p = 0: everything looks as it did; 1: the new kind is where it belongs. */
    place(p) {
        this.p = p;
        this._page.queue_relayout();
        const split = this.halves ? p : 1 - p;
        // What only the wide keyboard has is gone before the dark has opened under it; what only the halves
        // have comes when its island is nearly there.
        const [wide, halves] = [1 - 6 * split, 4 * split - 3].map(v => Math.round(255 * clamp(v, 0, 1)));
        this._fresh.forEach(key => (key.opacity = this.halves ? halves : wide));
        for (const {actor, from, to} of this._ghosts) {
            const [gx, gy, gw, gh] = to ? from.map((v, i) => Math.round(lerp(v, to[i], p))) : from.map(Math.round);
            actor.set_position(gx, gy);
            actor.set_size(gw, gh);
            actor.opacity = to ? 255 : this.halves ? wide : halves;
        }
        this._backdrop.split = split;
        this._backdrop.raise = lerp(...this._raise, p);
        const tall = lerp(this.from, this.height, p);
        if (!this._held || tall > this._backdrop.tall)
            this._backdrop.tall = tall;
    }

    /** Two fingers lead it, {slot, x0, x} each: apart or together by x0 - x of the left one, or the other way. */
    lead(fingers) {
        const [left, right] = fingers[0].x0 < fingers[1].x0 ? fingers : [fingers[1], fingers[0]];
        const way = this.halves ? 1 : -1;       // apart: the left one goes left
        const out = () => way * ((right.x - right.x0) - (left.x - left.x0)) / 2;
        const start = out(), was = [];
        this._led = follow(this._kb, fingers, () => {
            this.place(clamp((out() - start) / REACH, 0, 1));
            was.push([now(), this.p]);
            was.splice(0, was.length - 6);
        }, cancelled => {
            const [t, p] = was[0] ?? [now(), this.p];
            const speed = (this.p - p) / Math.max(16, now() - t) * 1000;
            const to = cancelled ? 0 : speed > FLICK ? 1 : speed < -FLICK ? 0 : this.p > GO ? 1 : 0;
            this.go(to, speed);
        });
    }

    /** Has it to be the kind it came from again, if it ends now? */
    get undone() {
        return this.to !== 1;
    }

    /** By itself from here: to 1, the new kind, or back to 0. speed: of the fingers, in ways a second. */
    go(to, speed = 0) {
        this._unlead();
        this.to = to;
        const spring = new Spring(this.p, to, RESPONSE);
        spring.speed = speed;
        const timeline = this._timeline = new Clutter.Timeline({
            actor: Main.layoutManager.keyboardBox, duration: 1000, repeat_count: -1,
        });
        timeline.connect('new-frame', () => {
            hush();
            spring.step(Math.min(timeline.get_delta(), 27));
            const there = Math.abs(spring.at - to) < 0.002 && Math.abs(spring.speed) < 0.05;
            this.place(there ? to : clamp(spring.at, 0, 1));
            if (there)
                this._done();
        });
        timeline.start();
        if (to)
            this._aim(to);
    }

    _unlead() {
        if (this._led)
            global.stage.disconnect(this._led);
        this._led = 0;
    }

    /** Nothing moves it any more. */
    halt() {
        this._unlead();
        this._timeline?.stop();
        this._timeline = null;
    }

    /** Leaves every key as it belongs, wherever it was on its way; the keys are kept for the next time. */
    stop() {
        this.halt();
        this._page.between = null;
        this._page.queue_relayout();
        this._fresh.forEach(key => (key.opacity = 255));
        this._ghosts.forEach(({actor}) => actor.destroy());
        this._kb.set_style(null);
    }
}

/**
 * The halves on their way up or down, carried by two thumbs. Board treats it like a Part: only one of
 * the two can be on its way.
 */
export class Raise {
    /**
     * from, most: how high they are and may be, px. held: as for Part. aim(to): the thumbs have let go, and
     * the keyboard is to be laid out with the halves there; done(): they have arrived.
     */
    constructor({kb, backdrop, from, most, held, aim, done}) {
        Object.assign(this, {from, rest: null, undone: false, _kb: kb, _backdrop: backdrop, _most: most,
            _held: held, _aim: aim, _done: done});
        this._layout = kb._currentLayout;
        this._laid = from;                      // px above the corners that the keys are laid out at
        this._base = kb.height - from;          // of the dark of an island
        backdrop.islands = this._base;
        this._spring = new Spring(from, from, FOLLOW);
        this._timeline = new Clutter.Timeline({
            actor: Main.layoutManager.keyboardBox, duration: 1000, repeat_count: -1,
        });
        this._timeline.connect('new-frame', () => {
            hush();
            const spring = this._spring;
            spring.step(Math.min(this._timeline.get_delta(), 27));
            const there = this.rest !== null && Math.abs(spring.at - this.rest) < 0.5 && Math.abs(spring.speed) < 10;
            this.place(there ? this.rest : clamp(spring.at, 0, this._most));
            if (there)
                this._done();
        });
        this._timeline.start();
    }

    /** px above the corners. */
    place(at) {
        this.at = at;
        this._layout.translation_y = Math.round(this._laid - at);
        this._backdrop.raise = Math.round(at);
        const tall = this._base + Math.round(at);
        if (!this._held || tall > this._backdrop.tall)
            this._backdrop.tall = tall;
    }

    /** Two thumbs carry them, {slot, y0, y} each. */
    lead(fingers) {
        const up = () => (fingers[0].y0 - fingers[0].y + fingers[1].y0 - fingers[1].y) / 2;
        this._led = follow(this._kb, fingers, () => (this._spring.to = clamp(this.from + up(), 0, this._most)),
            cancelled => this.go(cancelled ? this.from : Math.min(this._most, Math.round(this._spring.to / STOP) * STOP)));
    }

    /** By itself from here, to the stop at px. */
    go(px) {
        this._unlead();
        this.rest = this._spring.to = px;
        this._aim(px);
        this._laid = px;
        this.place(this.at ?? this.from);
    }

    _unlead() {
        if (this._led)
            global.stage.disconnect(this._led);
        this._led = 0;
    }

    halt() {
        this._unlead();
        this._timeline.stop();
    }

    stop() {
        this.halt();
        this._layout.translation_y = 0;
        this._backdrop.islands = 0;
    }
}

/**
 * The keyboard gets taller or less tall while it is open, and the windows with it: as when it comes up
 * or goes down (rise.js), but from one of its heights to the other.
 */
export class Resize extends Rise {
    /** from, to: heights of the keyboard; change(tall): reserves the greater of them, or the smaller. */
    constructor({from, to, backdrop, ground, change}) {
        const up = to > from, [floor, height] = up ? [from, to] : [to, from];
        super({
            up, height, floor, ground, change,
            // the dark may be taller already, where the fingers have pulled it
            lift: px => (backdrop.tall = up ? Math.max(backdrop.tall, clamp(px, floor, height)) : clamp(px, floor, height)),
            field: () => null, told: () => null, pan: () => {},
        });
        this._spring = new Spring(from, from, this._spring.response);
    }

    aim(up) {
        super.aim(up);
        if (this._ready)
            this._spring.to = up ? this._height : this._floor;
    }
}
