// The keyboard comes up, or goes down, and takes the windows with it.
//
//   Rise   the apps get another height. Their header stays where it is, the text field rides on the
//          keyboard, and whatever is between gives way;
//   Drift  the windows keep their size and are moved: for a text field that would stay hidden.
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {clamp, hush, lerp, now, paint, Scene, Spring, tell} from './scene.js';
import {compare, follow, layout} from './view.js';

const RESPONSE = 0.32;          // s, of the spring
const PEEK_RESPONSE = 0.24;     // s, of the first bit over the strip: until the apps are ready
const PATIENCE_MS = 130;
const [QUIET_MS, ENOUGH_MS] = [17, 27];         // a bit more than a frame, and two frames
const LATE_QUIET_MS = 40;       // the same for apps that paint their new layout only later
const SURE_MS = 150;            // for so long an app may still turn out to be one of them...
const SURE_X11_MS = 320;        // ...and an X11 app, which does not tell when it has painted
const MIX_MS = 90;              // for the app's own picture of its new height to replace what it was made of
const LATE_MS = 500;            // an app gets so much more time once everything has arrived
const LATE_FADE_MS = 140;
const NEAR = 3;                 // px from its place the live windows take over: there may be typing
const ABOVE_FIELD = 34;         // px over the caret where a guess cuts the window
export const ROOM = 40;         // px between the middle of a text field and the keyboard

const chunks = (list, n) => Array.from({length: list.length / n}, (_, i) => list.slice(i * n, i * n + n));

/**
 * The apps get their new size at once, behind a picture of how they looked. Meanwhile the keyboard
 * has already started: the strip at the bottom is ours, and there is nothing to wait for. When the
 * apps are ready, their content moves on together with the keyboard, see view.js. An app that takes
 * too long is not waited for: everything from the text field down rides then.
 */
export class Rise extends Scene {
    /**
     * up: where to; height: of the keyboard; floor: of what stays at the bottom without it
     * lift(px): puts the keyboard so far above the edge of the screen
     * change(up): makes room for it in the windows, or gives the room back
     * field(): where the text went, or null: {x, y, height}; told(): where the app says it goes now
     * pan(px): the text field stays hidden: the windows get their size back and go up by so much
     * press: the height the windows had for the taskbar until now; ground: [r, g, b], the colour below them
     * late: these windows are known to paint their new layout later than their new size
     */
    constructor({up, height, floor, lift, change, field, told, pan, press = 1, ground, late = false}) {
        const screen = Main.layoutManager.primaryMonitor;
        const room = {taken: up ? floor : height};
        super({
            turn: 0, above: Main.layoutManager.keyboardBox.get_parent(),
            area: () => [screen.width, screen.height - room.taken],
        });
        Object.assign(this, {_up: up, _height: height, _floor: floor, _lift: lift, _field: field, _says: told, _pan: pan, _press: press, late});
        this._change = to => {
            room.taken = to ? height : floor;
            this._told = to;
            this._changedAt = now();
            change(to);
        };
        this._told = !up;
        [this._tall, this._low] = up ? [this._old, this._new] : [this._new, this._old];
        this._sheet.set_child_above_sibling(this._low, null);
        this._mix = up ? 0 : 1;             // how much there is to see of the low window's picture
        // as large as it can get: what is outside of an actor may not be painted
        for (const actor of [this._cover, this._sheet, this._old, this._new])
            actor.height = screen.height - floor;
        this._cover.background_color = paint(ground);
        this._sheet.set_pivot_point(0, 0);
        this._sheet.scale_y = press;
        this._spring = new Spring(up ? 0 : height, up ? floor : height, PEEK_RESPONSE);
        this._animate(ms => this._step(ms));
    }

    async run() {
        if (await this.prepare(() => this._change(this._up))) {
            this._tall.lap = true;          // it lies below the other one
            this._low.lap = this._guessed;
            if (this._up && this._told && !this._guessed)       // it may have been called back already
                this._keepInSight();
            this._mark('ready');
            this._frames = [];              // the journal is about what comes now
            this._shown = [];
            this._ready = now();
            this.aim(this._up);
        }
        await this.finished;
    }

    get _kind() {
        return this._up ? 'up' : 'down';
    }

    /** Where to; it may change on the way. */
    aim(up) {
        this._up = up;
        if (!this._ready || this._given)
            return;
        if (up !== this._told)
            this._change(up);
        this._arrived = null;
        this._spring.response = RESPONSE;
        this._spring.to = up ? this._height : 0;
    }

    _step(ms) {
        const {_spring: s} = this;
        if (this._ready)
            ms = Math.min(ms, now() - this._ready);     // the last frame was before the work was done
        s.step(ms);
        if (this._ready && !this._guessed)
            this._mix = clamp(this._mix + (this._up ? ms : -ms) / MIX_MS, 0, 1);
        this._place(s.at);
        if (this._given || this._checking || !this._ready || Math.abs(s.at - s.to) > NEAR)
            return;
        this._arrived ??= now();
        const settled = this._settled();
        if (settled && this._doubt && this._up) {
            this._check().catch(e => {
                if (!this.dropped)
                    console.warn('tablet-ux: no look at the text field:', e.message);
                this.drop();
            });
        } else if (settled || now() - this._arrived > LATE_MS) {
            this._given = true;         // it goes on for as long as the picture fades
            this._handOver(this._guessed || !settled ? LATE_FADE_MS : undefined);
        }
    }

    /** Are there two apps one above the other, see _stacked()? */
    get stacked() {
        return !!this._stack;
    }

    get _at() {
        return this._spring.at;
    }

    get _heights() {
        return [Math.max(this._h0, this._h), Math.min(this._h0, this._h)];
    }

    _place(rise) {
        this._lift(rise);
        if (this._press < 1)
            this._sheet.scale_y = lerp(this._press, 1, clamp(rise / this._floor / 2, 0, 1));
        if (!this._cells || this._checking)
            return;
        const [tall, low] = this._heights;
        const p = clamp((rise - this._floor) / (this._height - this._floor), 0, 1);
        if (!this._stack && this._tall.visible)
            layout(this._cells, 'tall', p, tall, low, this._tall.pieces);
        if (!this._stack && this._low.visible)
            layout(this._cells, 'low', p, tall, low, this._low.pieces, !this._tall.visible);
        if (this._stack) {
            this._layOut('tall', p, this._tall);
            this._layOut('low', p, this._low, !this._tall.visible);
        }
        this._low.opacity = Math.round(255 * this._mix);
        this._cover.queue_redraw();
    }

    // The first picture may show the old layout, only cut off: browsers paint the new one a few
    // frames later, and X11 apps whenever they get to it. By the time that is known, they have,
    // mostly. If the text field cannot be seen in it, one has to be sure: the windows would be moved
    // up instead, and that is remembered.
    async _look() {
        const since = now(), inX11 = global.display.focus_window?.get_client_type() === Meta.WindowClientType.X11;
        const isCutOff = () => this._cells.every(({top, foot, by}) => !top && !foot && !by);
        await super._look();
        while (isCutOff() && now() - since < (inX11 ? SURE_X11_MS : SURE_MS)) {
            const {_lookedAt: looked, _paintedAt: painted = 0} = this, hidden = this._up && this._missing() > 0;
            if (painted > looked && (hidden || !this._log.twice)) {
                await super._look();
                this.late = true;
                this._log.twice = true;
            } else if (hidden && (inX11 || now() - Math.max(looked, painted) < LATE_QUIET_MS)) {
                await this._sleep(8);
            } else {
                break;
            }
        }
    }

    _match(a, b) {
        const [tall, low] = this._told ? [a, b] : [b, a];
        this._stack = this._stacked(tall, low);
        if (this._stack)
            return this._stack;
        const {bands, share} = compare(tall, low, a.scale);
        this._log.same = `${Math.round(share * 100)} %`;
        this._log.bands = bands.length;
        return bands;
    }

    // Two apps one above the other, as in a pair while the screen stands: both get lower, and the lower one moves up.
    // Each is compared with itself. [{bands, tall: [y, height], low: [y, height]}], or null.
    _stacked(tall, low) {
        const windows = this.halves(), was = windows.map(w => this._stood.get(w)), is = windows.map(w => w.get_frame_rect());
        const [from, to] = this._told ? [was, is] : [is, was];
        if (windows.length !== 2 || !was.every(Boolean) || from[0].y === from[1].y || to.some((r, i) => r.height >= from[i].height))
            return null;
        const cut = ({dots, line, w, scale}, {y, height}) =>
            ({dots: dots.subarray(Math.round(y / scale) * line), line, w, h: Math.round(height / scale)});
        return from.map((r, i) => ({
            bands: compare(cut(tall, r), cut(low, to[i]), tall.scale).bands,
            tall: [r.y, r.height], low: [to[i].y, to[i].height],
        }));
    }

    // Their pieces of one of the two pictures, each half where it is by now.
    _layOut(which, p, actor, fill = false) {
        if (!actor.visible)
            return;
        const {pieces: out} = actor;
        out.length = 0;
        for (const {bands, tall, low} of this._stack) {
            const at = lerp(tall[0], low[0], p), own = which === 'tall' ? tall[0] : low[0];
            for (const [x0, y0, x1, y1, u0, v0, u1, v1] of chunks(layout(bands, which, p, tall[1], low[1], [], fill), 8))
                out.push(x0, y0 + at, x1, y1 + at, u0, v0 + own, u1, v1 + own);
        }
    }

    // Where what was at (x, y) is in the other picture, toLow: in the low one; null if it cannot be seen there.
    _followed(x, y, toLow) {
        const [tall, low] = this._heights;
        if (!this._stack)
            return follow(this._cells, x, y, tall, low, toLow);
        const half = this._stack.find(({tall: t, low: l}, i) => i || y < (toLow ? t[0] + t[1] : l[0] + l[1]));
        const [from, to] = toLow ? [half.tall, half.low] : [half.low, half.tall];
        const at = follow(half.bands, x, y - from[0], half.tall[1], half.low[1], toLow);
        return at === null ? null : at + to[0];
    }

    // How far the windows have to go up for the text field to be seen: a page in a browser does not
    // scroll to it when it gets lower. Other apps say that the caret is still where it was, but the
    // pictures show that it has moved.
    _missing() {
        const field = this._field(), told = this._says(), [tall, low] = this._heights;
        const middle = c => c.y + c.height / 2;
        // the lower one of two has moved before it has drawn itself lower: then what it tells is off by that
        const news = told && !this._stack && !(field && Math.abs(middle(told) - middle(field)) < NEAR), at = news ? told : field;
        if (!at)
            return 0;
        const y = news ? middle(told) : this._followed(field.x, middle(field), true) ?? low;
        return y + at.height / 2 <= low ? 0 : clamp(middle(at) + ROOM - low, 0, tall - low);
    }

    _keepInSight() {
        const {_w: w} = this, by = this._missing();
        if (!by)
            return;
        this._log.pan = Math.round(by);
        this._panned = true;
        if (!this._guessed) {           // or the guess fades into it
            this._stack = null;
            this._cells = [{x0: 0, x1: w, top: 0, foot: 0, by, skip: [0, 0]}];
            this._low.hide();
        }
        this._change(false);
        this._change = to => {
            this._told = to;
            this._changedAt = now();
            this._pan(to ? by : 0);
        };
        this._change(true);
    }

    get _patience() {
        return PATIENCE_MS;
    }

    get _pace() {
        return this.late ? [LATE_QUIET_MS, LATE_QUIET_MS] : [QUIET_MS, ENOUGH_MS];
    }

    // The app is late: there is only the picture of how it was.
    _guess() {
        const field = this._field(), [tall, low] = this._heights, height = this._h0;
        const seam = field ? clamp(height - field.y + ABOVE_FIELD, 0, low - 60) : 0;
        // whatever can be seen anyway stays where it is
        const foot = this._up && field && field.y + field.height + ROOM < low ? 0 : seam;
        this._cells = [{x0: 0, x1: this._w, top: 0, foot, by: 0, skip: [0, 0]}];
        this._new.hide();           // not by `_up`: it may have been called off meanwhile
        this._mix = 1;
        this._guessed = true;
        this._doubt = !!foot;
        return true;
    }

    // The app has done it at last. Its text field was taken for riding on the keyboard: if it has
    // stayed where it was, it is hidden now.
    async _check() {
        const guess = this._cells;
        this._doubt = false;
        this._checking = true;
        await this._look();
        (await this._before.small).release();
        if (this._up)
            this._keepInSight();
        this._cells = guess;
        this._checking = false;
    }

    /** Where something that was at (x, y) before is now; null if it is not known. */
    follow(x, y) {
        if (this._panned)
            return y;
        return this._cells && !this._guessed && this._told === this._up ? this._followed(x, y, this._h < this._h0) : null;
    }
}

export class Drift {
    /** height: of the keyboard; place(p): puts everything on its way between 0, down, and 1, up. */
    constructor({up, height, place}) {
        Object.assign(this, {_height: height, _place: place});
        this.finished = new Promise(resolve => (this._resolve = resolve));
        this._spring = new Spring(up ? 0 : 1, up ? 1 : 0, RESPONSE);
        this._frames = [];
        const timeline = this._timeline = new Clutter.Timeline({
            actor: Main.layoutManager.keyboardBox, duration: 1000, repeat_count: -1,
        });
        timeline.connect('new-frame', () => {
            hush();
            this._frames.push(now());
            this._step(Math.min(timeline.get_delta(), 27));
        });
        timeline.start();
    }

    aim(up) {
        this._spring.to = up ? 1 : 0;
    }

    _step(ms) {
        const {_spring: s} = this;
        s.step(ms);
        if (Math.abs(s.at - s.to) * this._height < 0.5) {
            s.at = s.to;
            this._place(s.at);
            this.drop();
        } else {
            this._place(s.at);
        }
    }

    drop() {
        if (this._timeline)
            tell('drift', {}, this._frames);
        this._timeline?.stop();
        this._timeline = null;
        this._resolve();
    }
}
