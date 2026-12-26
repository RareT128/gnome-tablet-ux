// A finger that goes along the pill winds through everything there is: the apps, and the pairs, each as it was
// left. The pill opens into one segment for each of them, so that the one of what is seen is right under the
// finger; from then on finger and segment are one, and the screen follows where the finger stays. The segments
// around it rise, the one it is on takes the colour of its app, and over the finger, which hides it, is the icon.
//
// The dock says what the finger does (down, take, move, release); a swipe beside the pill stays one step.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {TURN} from './ink.js';
import {attempt, clamp, hush, lerp, now} from './scene.js';
import {STRIP_HEIGHT} from './strip.js';
import {Tour} from './tour.js';

const BESIDE = 24;              // px on either side of the pill where it can be taken too
const [SWELL_MS, HOLD_MS] = [90, 200];      // a finger that rests there: the pill swells, and then it opens
const [OPEN_MS, CLOSE_MS, CROSS_MS] = [220, 260, 200];
const STAY_MS = 120;            // for so long the finger is on a segment before the screen follows
const PITCH = 44;               // from one segment to the next; less if they would leave the screen
const BETWEEN = 3;              // px of air between two
const [LOW, HIGH] = [5, 20];    // px, how high a segment is at rest (as the pill), and right under the finger
const WAVE = 1.5;               // segments to either side that rise with the one under the finger
const RESTING = 0.45;           // the opacity of the ink of one that is far from it
const FLOOR = 9.5;              // px from the lower edge of the screen to the feet of the segments
const [EDGE, CLOCK] = [8, 140]; // px left free at the ends of the screen, and for the time and the battery
const NARROW = 32;              // px: if it would have to be narrower between them, the row rises above the strip instead
const LAYER = 60;               // px from the lower edge that they are drawn in
const PLATE = 90;               // px from the lower edge to the middle of the icon over the finger
const [UP, HYSTERESIS] = [90, 3];       // px: so far up it is back where it began; so far past a border it has crossed it
const [FLICK, FLICK_MS] = [0.3, 300];   // px/ms and ms: so quick and short a swipe goes one on
const ICON = 40;
const GREY = [0.62, 0.62, 0.65];

const easeOut = t => 1 - (1 - t) ** 3;
const smooth = t => t * t * (3 - 2 * t);
const appOf = window => Shell.WindowTracker.get_default().get_window_app(window);

// ---------- the colour of an app's icon ----------
const colours = new Map();      // app id → [r, g, b], 0..1. It is kept while the screen is locked.

// The most present strong hue of the picture, neither too dark nor too light to be told from the ground.
function hueOf(pixbuf) {
    const pixels = pixbuf.get_pixels(), line = pixbuf.get_rowstride(), n = pixbuf.get_n_channels();
    const bins = Array.from({length: 18}, () => [0, 0, 0, 0]);
    let solid = 0;
    for (let y = 0; y < pixbuf.get_height(); y++) {
        for (let i = y * line, end = i + pixbuf.get_width() * n; i < end; i += n) {
            if (n === 4 && pixels[i + 3] < 128)
                continue;
            solid++;
            const r = pixels[i] / 255, g = pixels[i + 1] / 255, b = pixels[i + 2] / 255;
            const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
            const s = d / (1 - Math.abs(2 * l - 1) || 1);
            if (s < 0.35 || d < 0.25 || l < 0.15 || l > 0.85)
                continue;       // grey, or a pale or dark shade of anything
            // the stronger a colour is, the more it counts: a little bright one is what one remembers
            const hue = max === r ? (g - b) / d + 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
            const bin = bins[Math.floor(hue * 3) % 18];
            [d * d, r * d * d, g * d * d, b * d * d].forEach((v, k) => (bin[k] += v));
        }
    }
    // a hue and the ones beside it: a shaded surface spreads over them
    const around = i => [17, 0, 1].reduce((all, j) => all.map((v, k) => v + bins[(i + j) % 18][k]), [0, 0, 0, 0]);
    const [w, ...sum] = bins.map((_, i) => around(i)).reduce((a, b) => b[0] > a[0] ? b : a);
    if (w < solid * 0.01)
        return GREY;
    const rgb = sum.map(v => v / w), max = Math.max(...rgb), min = Math.min(...rgb), l = (max + min) / 2;
    const to = clamp(l, 0.45, 0.75);
    // the same hue and saturation at another lightness
    const share = (1 - Math.abs(2 * to - 1)) / (1 - Math.abs(2 * l - 1) || 1);
    return rgb.map(v => clamp(to + (v - l) * share, 0, 1));
}

function learnColour(app) {
    if (!app || colours.has(app.get_id()))
        return;
    let colour = GREY;
    try {
        const icon = app.get_icon();
        const info = icon && new St.IconTheme().lookup_by_gicon(icon, 48, St.IconLookupFlags.FORCE_SIZE);
        if (info)
            colour = hueOf(info.load_icon());
    } catch (e) {
        console.warn(`tablet-ux: no colour of ${app.get_id()}: ${e.message}`);
    }
    colours.set(app.get_id(), colour);
}

// ---------- the screen ----------
// The tour of a swipe, but it goes to any stop: the new one fades in over the other. It waits until the finger
// stays somewhere, and one fade never cuts another short: light and dark apps in turn would be flashes. Windows
// get no other size before one is chosen.
class Winding extends Tour {
    constructor(host) {
        super(host);
        // a pair is one stop here, with the face it was left with; its other faces are a step beside the pill
        const here = this._stops[this._at];
        this._stops = this._stops.filter(({pair, face}) => !pair || face === pair.face);
        this._at = Math.max(0, this._stops.indexOf(here));
        this.start = this._at;
        this.count = this._stops.length;
        this._seen = new Map(this._here ? [[this._at, this._here]] : []);
        [this._base, this._top, this._want, this._t] = [this._at, null, this._at, 0];
        this._stay = 0;             // the timer that runs while the finger may still be only passing
        this._chosen = null;
        if (this._here)
            this._floor();
    }

    stop(i) {
        return this._stops[i];
    }

    move() {
        // the finger does not drag the windows along here
    }

    // The segments stand for the stops as they were: when an app is closed, that is the end of this.
    _onClosed(window) {
        if (this._stops[this._chosen]?.windows.includes(window))
            this._chosen = null;
        this.drop();
    }

    /** The finger is on stop i. The screen follows when it stays there, or `atOnce`. */
    see(i, atOnce = false) {
        if (this.gone || (i === this._want && !atOnce))
            return;
        this._want = i;
        this._passOn();
        if (atOnce) {
            this._follow();
            return;
        }
        this._stay = GLib.timeout_add(GLib.PRIORITY_DEFAULT, STAY_MS, () => {
            this._stay = 0;
            this._follow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _passOn() {
        if (this._stay)
            GLib.source_remove(this._stay);
        this._stay = 0;
    }

    // To the stop the finger is on. While another one is still coming in, that has to wait.
    _follow() {
        const i = this._want;
        if (this._stay || this._top !== null)
            return;
        if (i === this._base) {
            if (this._chosen !== null)
                this._over();
            return;
        }
        let view = this._seen.get(i);
        if (!view)
            this._seen.set(i, view = this._view(this._stops[i]));
        [this._top, this._t] = [i, 0];
        this.actor.set_child_above_sibling(view.actor, null);
        view.actor.show();
        this._step(0);
        if (!St.Settings.get().enable_animations) {
            this._arrived(i);
            return;
        }
        const timeline = this._crossing = new Clutter.Timeline({actor: this.actor, duration: CROSS_MS});
        timeline.connect('new-frame', () => {
            hush();
            this._step(timeline.get_progress());
        });
        timeline.connect('completed', () => this._arrived(i));
        timeline.start();
    }

    _step(progress) {
        const t = smooth(progress);
        this._seen.get(this._top).actor.opacity = 255 * t;
        this._floor(t);
    }

    _arrived(i) {
        this._crossing?.stop();
        this._crossing = null;
        this._base = i;
        this._top = null;
        for (const [j, {actor}] of this._seen)
            actor.set({visible: j === i, opacity: 255});
        this._floor();
        this._follow();         // the finger may be somewhere else by now
    }

    // The strip goes on with the lower edge of what is seen, or of both while one gives way to the other.
    _floor(t = 0) {
        const parts = this._ground(this._seen.get(this._base), 0);
        if (this._top !== null)
            parts.push(...this._ground(this._seen.get(this._top), 0).map(part => ({...part, alpha: t})));
        this._host.strip.aside(parts);
        this.onGround?.();
    }

    /** The finger has left on stop i: that is what there is now. */
    choose(i) {
        if (this.gone)
            return;
        this._chosen = i;
        this.see(i, true);
    }

    // The windows become what is seen of them, and then the pictures give way as after a swipe.
    _over() {
        const i = this._chosen, view = this._seen.get(i);
        for (const other of this._seen.values()) {
            if (other !== view)
                other.actor.destroy();
        }
        this._seen = new Map([[i, view]]);
        this._here = view;
        this._at = i;
        this._commit();
        this.end(0).catch(e => console.error('tablet-ux: scrub:', e));
    }

    _commit() {
        const i = this._chosen, {pairs} = this._host;
        this._chosen = null;
        if (i === null || i === this.start)
            return;
        const {pair, face, windows: [window]} = this._stops[i];
        if (!window.get_compositor_private())
            return;                 // it has been closed meanwhile
        if (pair && pairs.of(window) === pair)
            pairs.show(pair, face);
        else
            Main.activateWindow(window);
    }

    // Also when another swipe does not wait for the end: what has been chosen is chosen.
    drop() {
        if (this.gone)
            return;
        attempt(
            () => this._commit(),
            () => this._passOn(),
            () => this._crossing?.stop());
        super.drop();
    }
}

// ---------- the row of segments, and the icon over the finger ----------
class Row {
    // x: where the finger is; the segment of `at` comes to lie right under it. icons: where the small ones end
    constructor(strip, stops, at, x, icons) {
        this._strip = strip;
        this._monitor = Main.layoutManager.primaryMonitor;
        const {width, height, x: left} = this._monitor, n = stops.length;
        // to each side of the finger there is so much room, from `from` to `to`
        const room = (from, to) => Math.min((x - left - from) / (at + 0.5), (left + width - to - x) / (n - at - 0.5));
        const between = room(icons + EDGE, CLOCK);
        this.lift = between < NARROW ? STRIP_HEIGHT + 2 - FLOOR : 0;      // then nothing lies on anything
        this.pitch = Math.min(PITCH, this.lift ? room(EDGE, EDGE) : between);
        this.left = x - left - (at + 0.5) * this.pitch;
        this.count = n;
        this.x = x - left;          // of the finger, from the left edge of the screen
        this.open = 0;              // 0: it is the pill, 1: it is all there
        this.index = at;
        const {pill} = strip;
        this._pill = [pill.width * pill.scale_x, pill.height * pill.scale_y];    // it may have swollen
        this._colours = stops.map(({windows}) => windows.map(w => colours.get(appOf(w)?.get_id()) ?? GREY));

        this.actor = new Clutter.Actor({x: left, y: this._monitor.y, width, height});
        this._area = new St.DrawingArea({y: height - LAYER, width, height: LAYER});
        this._area.connect('repaint', () => this._paint());
        this.actor.add_child(this._area);
        // the plate is as wide as its icons, and stays in the middle of its holder
        this._plate = new St.BoxLayout({style_class: 'tux-scrub-plate', x_align: Clutter.ActorAlign.CENTER});
        this._icons = stops.map(({windows}) => {
            const icons = new St.BoxLayout({style_class: 'tux-scrub-icons', visible: false});
            for (const window of windows) {
                icons.add_child(appOf(window)?.create_icon_texture(ICON) ??
                    new St.Icon({icon_name: 'application-x-executable', icon_size: ICON}));
            }
            this._plate.add_child(icons);
            return icons;
        });
        this._holder = new St.Bin({width: 160, height: 80, child: this._plate});
        this._holder.set_pivot_point(0.5, 0.5);
        this.actor.add_child(this._holder);
        Main.layoutManager.uiGroup.add_child(this.actor);
        pill.set_clip(0, 0, 0, 0);      // it is what the segments are made of
    }

    destroy() {
        this._strip.pill?.remove_clip();
        this.actor.destroy();
    }

    /** The stop the finger is on, at x. */
    under(x) {
        const at = x - this._monitor.x - this.left, border = this.index * this.pitch;
        if (at >= border - HYSTERESIS && at <= border + this.pitch + HYSTERESIS)
            return this.index;
        return clamp(Math.floor(at / this.pitch), 0, this.count - 1);
    }

    /** The finger between the segments: 0 is the middle of the first one, 1 of the second. */
    get place() {
        return clamp((this.x - this.left) / this.pitch - 0.5, 0, this.count - 1);
    }

    draw() {
        const {_strip: strip, open} = this, {width, height} = this._monitor;
        this._icons.forEach((icons, i) => (icons.visible = i === this.index));
        // it goes with the strip when the taskbar comes up, and fades like the pill
        const up = strip.actor.translation_y + strip.pill.translation_y;
        this._area.translation_y = up;
        this.actor.opacity = strip.pill.opacity;
        const half = this._holder.width / 2;
        this._holder.set_position(clamp(this.x, half, width - half) - half, height - PLATE - this._holder.height / 2 + up);
        this._holder.set({opacity: 255 * open, scale_x: 0.8 + 0.2 * open, scale_y: 0.8 + 0.2 * open});
        this._area.queue_repaint();
    }

    // Is the ink white at x? Like all that is written on the strip it is the opposite of what is behind.
    _white(x) {
        const column = this._strip.columns.findLast(([x0, x1]) => x0 <= x && x < x1);
        return (column?.[2] ?? 0) < TURN;
    }

    _paint() {
        const cr = this._area.get_context(), {open, pitch, count: n} = this;
        const [wide, high] = this._pill, pill = this._monitor.width / 2 - wide / 2;
        const middle = LAYER - STRIP_HEIGHT / 2, floor = LAYER - FLOOR - this.lift;
        const finger = clamp(this.x, this.left + pitch / 2, this.left + (n - 0.5) * pitch);
        for (let i = 0; i < n; i++) {
            const centre = this.left + (i + 0.5) * pitch;
            const near = open * Math.cos(Math.PI / 2 * Math.min(1, Math.abs(centre - finger) / (WAVE * pitch))) ** 2;
            // from its part of the pill to its place in the row
            const x = lerp(pill + i * wide / n, this.left + i * pitch + BETWEEN / 2, open);
            const w = lerp(wide / n, pitch - BETWEEN, open);
            const h = lerp(high, LOW + (HIGH - LOW) * near, open);
            const y = lerp(middle + high / 2, floor, open) - h;
            const r = Math.min(h / 2, w / 2, 8);
            // inside the pill the parts have no corners where they meet
            const [rl, rr] = [i === 0, i === n - 1].map(end => end ? r : r * open);
            cr.newSubPath();
            cr.arc(x + rl, y + rl, rl, Math.PI, 1.5 * Math.PI);
            cr.arc(x + w - rr, y + rr, rr, 1.5 * Math.PI, 2 * Math.PI);
            cr.arc(x + w - rr, y + h - rr, rr, 0, 0.5 * Math.PI);
            cr.arc(x + rl, y + h - rl, rl, 0.5 * Math.PI, Math.PI);
            cr.closePath();
            const white = this._white(x + w / 2), ink = white ? 1 : 0;
            const alpha = lerp(1, white ? RESTING : 0.8 * RESTING, open);
            // one colour at a time, the one of the icon: more would be toy bricks, half a colour only mud
            const mine = i === this.index, tints = this._colours[i];
            cr.save();
            cr.clip();
            tints.forEach((tint, k) => {        // a pair in both halves has both colours, side by side
                const [red, green, blue] = mine ? tint.map(c => lerp(ink, c, open)) : [ink, ink, ink];
                cr.setSourceRGBA(red, green, blue, lerp(alpha, 1, mine ? open : near));
                cr.rectangle(x + k * w / tints.length, y, w / tints.length, h);
                cr.fill();
            });
            cr.restore();
        }
        cr.$dispose();
    }
}

// ---------- the finger ----------
export class Scrub {
    /** host: {touches, strip, minis, pairs, chooser, settings}; clear(): ends what a swipe has left to do; cancel(): the pull */
    constructor(host, clear, cancel) {
        Object.assign(this, {_host: host, _clear: clear, _cancel: cancel});
        this._held = false;         // is a finger on the pill?
        this._taken = false;        // ...that is winding
        this._opened = false;       // has it opened under this finger? Then lifting it is no tap.
        this._timers = [];
        this._samples = [];
        this._row = this._tour = null;
        host.touches.connectObject('rest', () => {
            this._onRest();
            this._learnSoon();
        }, this);
        global.display.connectObject('window-created', () => this._learnSoon(), this);
        this._learnSoon();
    }

    destroy() {
        this.stop({now: true});
        this._stopLearning?.();
        this._host.touches.disconnectObject(this);
        global.display.disconnectObject(this);
    }

    // Reading the icons takes a while: it is done when nothing moves.
    _learnSoon() {
        this._stopLearning?.();
        this._stopLearning = this._host.touches.whenIdle(800, () => {
            this._stopLearning = null;
            global.get_window_actors().forEach(actor => learnColour(appOf(actor.meta_window)));
        });
    }

    /** A finger has come down at x, y; may: a pull could start there, with the taskbar away. */
    down(x, y, may) {
        const {touches, strip} = this._host, m = Main.layoutManager.primaryMonitor;
        if (this._held && touches.touching && !touches.single) {        // a second finger
            this._held = false;
            this._cancel();
            this.stop();
            return;
        }
        this._unwait();
        this._opened = false;
        this._held = may && strip.actor.visible && y >= m.y + m.height - STRIP_HEIGHT &&
            Math.abs(x - m.x - m.width / 2) <= strip.pill.width / 2 + BESIDE;
        this._x = x;
        this._since = now();
        if (!this._held || this._host.chooser?.shown)
            return;
        const after = (ms, fn) => this._timers.push(GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers.shift();
            fn();
            return GLib.SOURCE_REMOVE;
        }));
        after(SWELL_MS, () => strip.pill.ease({scale_x: 1.12, scale_y: 1.5, duration: HOLD_MS - SWELL_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD}));
        after(HOLD_MS, () => this._open() || this._unswell());
    }

    _unwait() {
        this._timers.splice(0).forEach(id => GLib.source_remove(id));
    }

    _unswell() {
        this._host.strip.pill.ease({scale_x: 1, scale_y: 1, duration: 160});
    }

    _onRest() {
        if (!this._held)
            return;
        this._held = false;
        this._unwait();
        if (!this._taken)
            this._opened ? this.stop() : this._unswell();
    }

    /** A tap on the strip: true if it was the end of holding the pill, which is nothing. */
    tapped() {
        if (!this._opened)
            return false;
        this._opened = false;
        if (!this._taken)
            this.stop();
        return true;
    }

    /** The finger goes aside: true if it winds from now on. */
    take() {
        if (!this._held)
            return false;
        this._unwait();
        if (!this._row || this._row.closing) {
            const afterHold = this._host.settings?.get_boolean('scrub-after-hold') ?? false;
            if (afterHold || !this._open()) {
                this._held = false;
                return false;
            }
        }
        this._taken = true;
        this._samples = [];
        return true;
    }

    // false: there is only one stop, nothing to wind through
    _open() {
        this._clear();
        this._remove();
        const tour = new Winding(this._host);
        if (tour.count < 2) {
            tour.drop();
            return false;
        }
        this._tour = tour;
        tour.onGround = () => this._row?.draw();    // the ink of the segments goes by what is under them
        const stops = Array.from({length: tour.count}, (_, i) => tour.stop(i));
        const row = this._row = new Row(this._host.strip, stops, tour.start, this._x, this._host.minis.end);
        this._opened = true;
        this._host.strip.pill.remove_all_transitions();
        this._host.strip.pill.set({scale_x: 1, scale_y: 1});
        this._run(OPEN_MS, t => (row.open = t));
        return true;
    }

    /** The finger is at x, and so many px above where it came down. */
    move(x, up) {
        const row = this._row, tour = this._tour;
        if (!this._taken || !row || row.closing)
            return;
        if (tour.gone) {            // a window has been closed
            this.stop();
            return;
        }
        const t = now();
        this._samples.push([t, x]);
        while (this._samples.length > 2 && t - this._samples[0][0] > 80)
            this._samples.shift();
        const high = up > UP, {index} = row;
        row.x = x - Main.layoutManager.primaryMonitor.x;
        row.index = high ? tour.start : row.under(x);
        if (row.index !== index)
            tour.see(row.index);
        if (!high)
            this._mark(row.place);
        else if (!row.high)
            this._host.minis.settle();      // it runs back to what has the focus
        row.high = high;
        row.draw();
    }

    // The mark under the small icons rests under an icon while the finger is near the middle of a segment, and
    // runs to the next one as it gets to the border.
    _mark(place) {
        const tour = this._tour, i = Math.min(Math.floor(place), tour.count - 2);
        this._host.minis.between(tour.stop(i).windows, tour.stop(i + 1).windows, smooth(clamp((place - i - 0.2) / 0.6, 0, 1)), 1);
    }

    /** The finger is lifted, or what it does does not count. */
    release(cancelled) {
        const row = this._row, tour = this._tour;
        this._taken = false;
        if (!row || row.closing)
            return;
        const [first, last] = [this._samples[0], this._samples.at(-1)];
        const speed = last && last[0] > first[0] && now() - last[0] < 60 ? (last[1] - first[1]) / (last[0] - first[0]) : 0;
        let i = cancelled || row.high ? tour.start : row.index;
        if (!cancelled && !row.high && i === tour.start && Math.abs(speed) > FLICK && now() - this._since < FLICK_MS)
            i = clamp(i + Math.sign(speed), 0, tour.count - 1);
        row.index = i;
        const from = row.place;
        this._close(row.high || cancelled ? null : t => this._mark(lerp(from, i, t)));
        tour.choose(i);
    }

    // The segments run together into the pill again. way(t): what else goes with that.
    _close(way = null) {
        const row = this._row, from = row.open;
        row.closing = true;
        this._run(CLOSE_MS, t => {
            row.open = from * (1 - t);
            if (way && !this._tour.gone)
                way(t);
        }, () => this._remove());
    }

    // Kept in a field, or the collector would stop it halfway.
    _run(ms, step, done) {
        const row = this._row;
        this._timeline?.stop();
        const frame = t => {
            hush();
            step(t);
            row.draw();
        };
        if (!St.Settings.get().enable_animations) {
            frame(1);
            done?.();
            return;
        }
        const timeline = this._timeline = new Clutter.Timeline({actor: row.actor, duration: ms});
        timeline.connect('new-frame', () => frame(easeOut(timeline.get_progress())));
        timeline.connect('completed', () => {
            frame(1);
            done?.();
        });
        frame(0);
        timeline.start();
    }

    _remove() {
        this._timeline?.stop();
        this._timeline = null;
        this._row?.destroy();
        this._row = null;
    }

    /** Whatever there is, is over; now: without the way back into the pill. */
    stop({now: atOnce = false} = {}) {
        this._unwait();
        this._taken = false;
        this._tour?.drop();
        if (atOnce)
            this._remove();
        else if (this._row && !this._row.closing)
            this._close();
    }
}
