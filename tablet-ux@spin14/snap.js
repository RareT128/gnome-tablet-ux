// In tablet mode a window that is brought by its header into a half of the screen goes there: standing, the half the
// finger is in; lying, the one at whose end it is. A flick towards a half will do as well.
//
// Mutter does the dragging. Here the finger is followed beside it: a preview offers the half it would go into,
// and on release a picture of the window flies to its new place, while the app behind it draws itself anew. Mutter's
// own tiling at the very edge is undone, and GNOME's preview of it is not shown.
//
// Mutter takes a window off the full screen only when it is pulled down. Pulled sideways, it follows the finger here.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {TilePreview} from 'resource:///org/gnome/shell/ui/windowManager.js';

import {TURN} from './ink.js';

const ZONE = .2;            // of the long side, from either end
const TOP = .12;            // of a standing screen; a window let go above this fills it again
const MIDDLE = .45;         // and above this it goes into the upper half, below into the lower one
const HOLD = .02;           // of the screen, on either side of those lines, so that the preview does not flicker
const FLICK = .8;           // px/ms along the long side, over the last
const FLICK_MS = 80;
const FLICK_WAY = 80;       // px, at least, that the finger has come that way
const TOWARDS = 60;         // px; an end counts once the finger has come that much nearer to it than it was before
const CARRIED = .15;        // of the long side: one of a pair, carried that far into the middle, leaves it
const OWN = .35;            // of the long side, from its own end: up to here it is still in its half
const GROW_MS = 220;
const GIVE_MS = 200;
const FLY_MS = 260;
const FADE_MS = 140;
const GONE_MS = 160;        // the preview, when the window has been let go
const INSET = 8;            // px, of the preview inside its half
const LATE_MS = 350;        // an app that has not drawn its new size by then is not waited for
const EDGE = 48;            // px from a side of the screen; let go there, mutter tiles the window itself
const SLACK = 24;           // px sideways before a full window goes with the finger
const BACK_MS = 200;

const MOVES = [Meta.GrabOp.MOVING, Meta.GrabOp.MOVING_UNCONSTRAINED];
const {TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_END, TOUCH_CANCEL, MOTION, BUTTON_RELEASE, KEY_PRESS} = Clutter.EventType;

const rectOf = ({x, y, width, height}) => ({x, y, width, height});

export class Snap {
    constructor(host) {
        this._host = host;
        this._drag = null;
        this._flights = new Set();      // what ends each of them at once
        this._shade = null;             // the preview
    }

    /** Tablet mode. */
    enter() {
        const snap = this, {injections} = this._host;
        injections.overrideMethod(TilePreview.prototype, 'open', () => function () {});
        // Torn off a window that was moved aside, the shell would take its picture like that, and lead it on from
        // where it would have been otherwise.
        injections.overrideMethod(Object.getPrototypeOf(Main.wm), '_prepareAnimationInfo', original => function (...args) {
            const [, actor, old] = args, drag = snap._drag;
            if (!drag?.follows || drag.window.get_compositor_private() !== actor)
                return original.apply(this, args);
            const by = actor.translation_x;
            actor.translation_x = 0;
            original.apply(this, args);
            actor.translation_x = by;
            actor.__animationInfo.clone.x += by;
            actor.__animationInfo.oldRect = {...rectOf(old), x: old.x + by};
        });
        Main.layoutManager.connectObject('monitors-changed', () => this._stop(), this);
    }

    leave() {
        this._host.injections.restoreMethod(TilePreview.prototype, 'open');
        this._host.injections.restoreMethod(Object.getPrototypeOf(Main.wm), '_prepareAnimationInfo');
        Main.layoutManager.disconnectObject(this);
        this._stop();
    }

    /** A grab has begun. Only a window that fills the screen, or a half of it, is looked after. */
    begin(window, op) {
        this._stop();
        const pair = window && this._host.pairs.of(window);
        if (!window || !(pair || window.maximized_vertically || window.maximized_horizontally))
            return;
        const {chooser} = this._host, laid = !pair && chooser.shown;
        if (laid)           // it leaves its half again, so there is nobody to choose a partner for
            chooser.close({fill: false});
        const drag = this._drag = {window, pair, laid, aim: null, farthest: {}, filter: 0};
        const finger = this._host.touches.single;
        if (!MOVES.includes(op) || !finger && this._host.touches.touching)
            return;     // nothing to offer; end() still puts it back
        const [x, y] = finger ? [finger[1].x, finger[1].y] : global.get_pointer();
        const start = this._host.pairs.upright ? y : x;
        Object.assign(drag, {slot: finger?.[0] ?? null, x, y, x0: x, y0: y, trail: [], min: start, max: start});
        drag.filter = Clutter.Event.add_filter(null, event => this._onEvent(drag, event));
        // mutter tears it off its full size only after it has heard of the finger
        window.connectObject('position-changed', () => {
            this._follow(drag);
            this._look(drag);
        }, this);
    }

    /** The grab has ended. */
    end(window) {
        const drag = this._drag;
        if (!drag || drag.window !== window)
            return;
        this._forgetDrag();
        const {pairs} = this._host, {pair, laid, cancelled} = drag, aim = cancelled ? null : drag.aim;
        const halved = pair?.face === 'both';
        // it stays where it is and fades: running back, it would go against the window that comes
        this._shade?.ease({opacity: 0, duration: GONE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        const actor = window.get_compositor_private();
        if (!actor)         // it has been closed meanwhile
            return;
        if (!aim && !halved && !laid) {
            this._glideBack(drag);
            window.maximize();          // as ever, with the shell's own movement
            return;
        }

        const from = rectOf(window.get_frame_rect());
        if (drag.follows) {             // it flies from where it is seen
            from.x += actor.translation_x;
            actor.translation_x = 0;
        }
        const picture = actor.paint_to_content(window.get_frame_rect());
        const other = pair && (pair.first === window ? pair.second : pair.first), partner = halved && other;
        const partnerFrom = partner && rectOf(partner.get_frame_rect());
        const partnerPicture = partner && partner.get_compositor_private().paint_to_content(partner.get_frame_rect());
        // at the very edge mutter has tiled it (or maximized it, at the top), and only maximizing gets it out of that
        if (drag.x < EDGE || drag.x >= global.display.get_size()[0] - EDGE || drag.y < 1)
            this._quietly(window, () => window.maximize());

        const own = pair && (pair.first === window ? 'first' : 'second');
        let to, still = null;
        if (aim === 'whole') {
            to = window.get_work_area_current_monitor();
            // the other one is to stay where it is until it is covered
            still = this._fly(partner, partnerFrom, partnerFrom, partnerPicture);
            pairs.part(pair, window);
        } else if (!aim && laid) {
            pairs.lay(window, null);
            to = window.get_work_area_current_monitor();
        } else if (!aim) {
            to = pairs.half(own);
            pairs.place();
        } else if (pair) {
            to = pairs.half(aim);
            if (aim === own)
                pairs.show(pair, 'both');
            else
                pairs.join(aim === 'first' ? window : other, aim === 'first' ? other : window);
            if (partner && aim !== own)
                this._fly(partner, partnerFrom, pairs.half(own), partnerPicture);
        } else if (this._host.chooser.open(window, aim)) {
            to = pairs.half(aim);
        } else {
            window.maximize();
            to = window.get_work_area_current_monitor();
        }
        this._fly(window, from, to, picture, still);
    }

    // Everything as if nothing were going on.
    _stop() {
        if (this._drag) {
            if (this._drag.follows)
                this._drag.window.get_compositor_private()?.set({translation_x: 0});
            this._forgetDrag();
        }
        this._shade?.destroy();
        this._shade = null;
        this._flights.forEach(land => land());
    }

    _forgetDrag() {
        const {window, filter} = this._drag;
        if (filter)
            Clutter.Event.remove_filter(filter);
        window.disconnectObject(this);
        this._drag = null;
    }

    // Mutter's grab hides the finger from the stage, but nothing from a filter.
    _onEvent(drag, event) {
        const type = event.type();
        if (type === KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
            this._cancel(drag);
        } else if (type === TOUCH_BEGIN || type === TOUCH_UPDATE || type === TOUCH_END || type === TOUCH_CANCEL) {
            const slot = event.get_event_sequence().get_slot();
            if (slot !== drag.slot) {
                if (type === TOUCH_BEGIN)
                    this._cancel(drag);         // a second finger
            } else if (type === TOUCH_CANCEL) {
                this._cancel(drag);
            } else {
                this._move(drag, event, type === TOUCH_END);
            }
        } else if (drag.slot === null && (type === MOTION || type === BUTTON_RELEASE)) {
            this._move(drag, event, type === BUTTON_RELEASE);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _move(drag, event, released) {
        [drag.x, drag.y] = event.get_coords();
        const at = this._host.pairs.upright ? drag.y : drag.x;
        drag.trail.push([event.get_time(), at]);
        drag.min = Math.min(drag.min, at);
        drag.max = Math.max(drag.max, at);
        if (released)
            drag.flick = this._flick(drag);
        this._follow(drag);
        this._look(drag);
        // the shell would animate mutter's tiling, which is undone a moment later
        if (released && drag.aim && !drag.window.is_maximized())
            Main.wm.skipNextEffect(drag.window.get_compositor_private());
    }

    // Has it been flung towards an end of the long side as it was let go? Returns the half there, or null.
    _flick({trail, min, max}) {
        const [time, at] = trail.at(-1), from = time - FLICK_MS;
        const i = trail.findLastIndex(([t]) => t <= from);
        const [t0, p0] = trail[Math.max(i, 0)], [t1, p1] = trail[i + 1] ?? trail[0];
        const then = i < 0 ? p0 : p0 + (p1 - p0) * (from - t0) / (t1 - t0);
        const speed = (at - then) / FLICK_MS;
        if (Math.abs(speed) < FLICK || (speed > 0 ? at - min : max - at) < FLICK_WAY)
            return null;
        return speed > 0 ? 'second' : 'first';
    }

    _cancel(drag) {
        drag.cancelled = true;
        this._glideBack(drag);
        this._look(drag);
    }

    // Lying, a full window goes sideways with the finger, until mutter takes it off.
    _follow(drag) {
        const {window, x, x0, cancelled} = drag, actor = window.get_compositor_private();
        if (!actor || cancelled)
            return;
        if (!window.is_maximized()) {
            if (!drag.follows)
                return;
            drag.follows = false;
            if (!actor.__animationInfo)         // else the shell leads it on from where it is seen
                actor.translation_x = 0;
            if (this._shade)
                global.window_group.set_child_below_sibling(this._shade, actor);
            return;
        }
        const far = Math.abs(x - x0) - SLACK;
        if (this._host.pairs.upright || !drag.follows && far < 0)
            return;
        drag.follows = true;
        actor.remove_transition('translation-x');
        actor.translation_x = Math.sign(x - x0) * Math.max(0, far);
    }

    _glideBack(drag) {
        if (!drag.follows)
            return;
        drag.follows = false;
        drag.window.get_compositor_private()?.ease(
            {translation_x: 0, duration: BACK_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
    }

    // What letting go here would do: 'first' or 'second' half, the 'whole' screen for one of a pair, or nothing.
    _aimOf(drag) {
        const {window, pair, x, y, x0, y0, farthest, cancelled, flick} = drag;
        if (cancelled || window.is_maximized() && !drag.follows)      // still where it was
            return null;
        const [width, height] = global.display.get_size(), {upright} = this._host.pairs;
        const own = pair && (pair.first === window ? 'first' : 'second'), halved = pair?.face === 'both';
        if (flick) {
            if (halved)
                return flick === own ? null : flick;
            return upright && flick === 'first' ? null : flick;     // back up: it fills the screen again
        }
        // standing, a full window goes where the finger is
        if (upright && !halved) {
            const sides = [null, 'first', 'second'], now = sides.indexOf(drag.aim);
            const passed = [TOP, MIDDLE].filter((line, i) => y / height > line + (now > i ? -HOLD : HOLD));
            return sides[passed.length];
        }
        const length = upright ? height : width, moved = upright ? y - y0 : x - x0;
        const at = (upright ? y : x) / length, start = (upright ? y0 : x0) / length;
        let end = null;
        for (const side of ['first', 'second']) {
            // how far the finger is from that end, and how far it has been: the header of an upright screen is at
            // one end from the start, and pulling it down a little is not meant to choose that half
            const away = side === 'first' ? at : 1 - at;
            farthest[side] = Math.max(farthest[side] ?? (side === 'first' ? start : 1 - start), away);
            if (away < ZONE && (farthest[side] - away) * length >= TOWARDS)
                end = side;
        }
        if (!halved)
            return end;
        const first = own === 'first';
        if (end)
            return end === own ? null : end;
        return (first ? moved : -moved) > CARRIED * length && (first ? at : 1 - at) > OWN ? 'whole' : null;
    }

    _look(drag) {
        const aim = this._aimOf(drag);
        if (aim === drag.aim)
            return;
        drag.aim = aim;
        if (aim)
            this._showPreview(drag.window, aim);
        else
            this._hidePreview();
    }

    _showPreview(window, aim) {
        const {pairs} = this._host;
        const half = aim === 'whole' ? window.get_work_area_current_monitor() : pairs.half(aim);
        const rect = {x: half.x + INSET, y: half.y + INSET, width: half.width - 2 * INSET, height: half.height - 2 * INSET};
        let shade = this._shade;
        if (!shade) {
            shade = this._shade = new St.Widget({style_class: 'tux-preview'});
            global.window_group.add_child(shade);
        }
        // in the ink that the strip has under that half
        const columns = this._host.strip.columns ?? [], across = [1, 3, 5, 7, 9].map(i => half.x + half.width * i / 10);
        const light = across.filter(x => columns.findLast(([x0, x1]) => x0 <= x && x < x1)?.[2] >= TURN).length > 2;
        shade.style_class = light ? 'tux-preview on-light' : 'tux-preview';
        // standing, it glides from one half to the other
        const jumps = shade.side !== aim && aim !== 'whole' && shade.side !== 'whole' && !pairs.upright;
        if (!shade.opacity || !shade.visible || jumps) {
            // it grows out of its end of the screen; the whole screen grows out of the window
            const start = aim === 'whole' ? rectOf(window.get_frame_rect()) : this._squeeze(rect, aim, 0);
            shade.remove_all_transitions();
            shade.set_position(start.x, start.y);
            shade.set_size(start.width, start.height);
            shade.opacity = 0;
        }
        shade.side = aim;
        shade.show();
        // under the window; over one that still is as large as the screen, or nobody would see it
        const actor = window.get_compositor_private();
        if (window.is_maximized() && aim !== 'whole')
            global.window_group.set_child_above_sibling(shade, actor);
        else
            global.window_group.set_child_below_sibling(shade, actor);
        shade.ease({...rect, opacity: 255, duration: GROW_MS, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
    }

    // It gives way towards its end and is gone.
    _hidePreview() {
        const shade = this._shade;
        if (!shade)
            return;
        const {x, y, width, height} = shade;
        const rect = shade.side === 'whole' ? {x, y, width, height} : this._squeeze({x, y, width, height}, shade.side, .7);
        shade.ease({...rect, opacity: 0, duration: GIVE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    // The part of rect that stays with `part` of its length, at its end of the screen.
    _squeeze({x, y, width, height}, side, part) {
        const far = side === 'second' ? 1 - part : 0;
        return this._host.pairs.upright
            ? {x, y: y + height * far, width, height: height * part}
            : {x: x + width * far, y, width: width * part, height};
    }

    // A picture of the window goes from where it was to where it will be, and turns into the window as the app draws
    // it for its new place. The window itself is not seen meanwhile. Returns what ends it at once.
    _fly(window, from, to, picture, arrive = null) {
        const actor = window.get_compositor_private();
        const box = new St.Widget({clip_to_allocation: true});
        const old = new Clutter.Actor({content: picture});
        box.add_child(old);
        let fresh = null, there = false, progress = 0, wait = 0, done = false;

        const isThere = () => {
            const {width, height} = window.get_frame_rect();
            return width === to.width && height === to.height;
        };
        // Never stretched: it covers the box, and its header stays at the top. `frame` is what is to be seen of it,
        // at dx, dy in the child, which is larger for a window: it has its shadows around it.
        const fit = (child, frame, dx, dy, width, height) => {
            const scale = Math.max(box.width / frame.width, box.height / frame.height);
            child.set_size(width * scale, height * scale);
            child.set_position((box.width - frame.width * scale) / 2 - dx * scale, -dy * scale);
        };
        const step = () => {
            const mix = key => from[key] + (to[key] - from[key]) * progress;
            box.set_position(mix('x'), mix('y'));
            box.set_size(mix('width'), mix('height'));
            if (!there)
                fit(old, from, 0, 0, from.width, from.height);
            if (fresh) {
                const frame = window.get_frame_rect(), buffer = window.get_buffer_rect();
                fit(fresh, frame, frame.x - buffer.x, frame.y - buffer.y, buffer.width, buffer.height);
            }
        };
        const appear = () => {
            if (fresh || !isThere())
                return;
            fresh = new Clutter.Clone({source: actor, opacity: 0});
            box.add_child(fresh);
            step();
            fresh.ease({
                opacity: 255, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                onComplete: () => {
                    there = true;
                    old.destroy();      // left there, it would shine through once more as the box goes
                    if (progress === 1)
                        reveal();
                },
            });
        };
        step();
        actor.opacity = 0;
        // over the windows, under the strip and all that is on it
        Main.layoutManager.uiGroup.insert_child_below(box, this._host.strip.actor);

        const timeline = new Clutter.Timeline({actor: box, duration: FLY_MS});
        timeline.set_progress_mode(Clutter.AnimationMode.EASE_OUT_CUBIC);
        const forget = () => {
            if (wait)
                GLib.source_remove(wait);
            wait = 0;
            window.disconnectObject(box);
        };
        const land = () => {
            if (done)
                return;
            done = true;
            this._flights.delete(land);
            timeline.stop();
            forget();
            box.destroy();
            actor.opacity = 255;
            arrive?.();
        };
        this._flights.add(land);

        // There: the box gives way to the window itself, which is behind it, drawn anew by now. An app that is late
        // has not been seen in it yet, so that one fades.
        const reveal = () => {
            if (done || fresh && !there)        // it is still coming to be seen
                return;
            forget();
            // mutter may have put it where it was before; a move of its own is heeded by now
            const {x, y} = window.get_frame_rect(), astray = isThere() && (x !== to.x || y !== to.y);
            if (astray)
                window.move_frame(false, to.x, to.y);
            if (there && !astray)
                return land();
            actor.opacity = 255;
            arrive?.();
            arrive = null;
            box.ease({opacity: 0, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD, onStopped: land});
        };
        window.connectObject(
            'unmanaged', land,
            'size-changed', () => {
                appear();
                if (there && progress === 1)
                    reveal();
            }, box);
        timeline.connect('new-frame', () => {
            progress = timeline.get_progress();
            step();
        });
        timeline.connect('completed', () => {
            progress = 1;
            step();
            if (fresh)
                return reveal();        // or when it has come to be seen
            wait = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LATE_MS, () => {
                wait = 0;
                reveal();
                return GLib.SOURCE_REMOVE;
            });
        });
        appear();
        timeline.start();
        return land;
    }

    // The flight is the animation; the shell's own one would only be in its way.
    _quietly(window, change) {
        const actor = window.get_compositor_private();
        Main.wm.skipNextEffect(actor);
        change();
        Main.wm._skippedActors.delete(actor);
    }
}
