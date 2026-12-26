// What the fingers are doing, for everybody who needs to know.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

const TAP_SLOP = 14;            // px a tap may move
const TAP_MAX_MS = 600;
const LOST_MS = 100;            // after a finger has left, the stage should have heard of it

const now = () => GLib.get_monotonic_time() / 1000;
// every event comes with a new wrapper of its sequence, so the slot is what tells fingers apart
const slotOf = event => event.get_event_sequence()?.get_slot() ?? 0;

/** Signals: 'down' (x, y, actor), 'tap' (x, y, actor), 'rest' when the last finger has left. */
export class Touches extends EventEmitter {
    constructor() {
        super();
        this._points = new Map();       // where and when each finger went down
        this._last = 0;
        this._waiting = new Set();
        this._id = global.stage.connect('captured-event', (_, event) => this._onEvent(event));
        // no stage: Clutter complains about the first touch of all, which is not over anything yet
        this._filter = Clutter.Event.add_filter(null, event => this._onAnyEvent(event));
    }

    destroy() {
        global.stage.disconnect(this._id);
        Clutter.Event.remove_filter(this._filter);
        this._waiting.forEach(stop => stop());
        this.disconnectAll();
    }

    /** Is there a finger on the screen? */
    get touching() {
        return this._points.size > 0;
    }

    /** [slot, {x, y} where it went down] of the only finger on the screen, or null. */
    get single() {
        return this._points.size === 1 ? [...this._points][0] : null;
    }

    /** Milliseconds since the screen was last touched. */
    get idle() {
        return this._points.size ? 0 : now() - this._last;
    }

    /** Runs fn once nobody has touched the screen for `ms` from now on. Returns a function that calls it off. */
    whenIdle(ms, fn) {
        let id = 0;
        const start = now();
        const stop = () => {
            if (id)
                GLib.source_remove(id);
            id = 0;
            this._waiting.delete(stop);
        };
        const look = () => {
            const rest = ms - Math.min(this.idle, now() - start);
            if (rest <= 0) {
                this._waiting.delete(stop);
                fn();
                return;
            }
            id = GLib.timeout_add(GLib.PRIORITY_LOW, Math.max(20, rest), () => {
                id = 0;
                look();
                return GLib.SOURCE_REMOVE;
            });
        };
        this._waiting.add(stop);
        look();
        return stop;
    }

    // Once a gesture or a grab has taken a touch over, the stage does not hear of it any more, not
    // even of its end. Nothing is hidden from a filter; but it is asked first, so wait a little.
    _onAnyEvent(event) {
        const type = event.type();
        if (type !== Clutter.EventType.TOUCH_END && type !== Clutter.EventType.TOUCH_CANCEL)
            return Clutter.EVENT_PROPAGATE;
        const slot = slotOf(event), point = this._points.get(slot);
        if (point) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOST_MS, () => {
                this._waiting.delete(stop);
                if (this._points.get(slot) === point)
                    this._onEnd(slot);
                return GLib.SOURCE_REMOVE;
            });
            const stop = () => GLib.source_remove(id);
            this._waiting.add(stop);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onEvent(event) {
        const type = event.type();
        const {TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_END, TOUCH_CANCEL, BUTTON_PRESS} = Clutter.EventType;
        if (type === BUTTON_PRESS) {
            this.emit('down', ...event.get_coords(), global.stage.get_event_actor(event));
        } else if (type === TOUCH_BEGIN) {
            const [x, y] = event.get_coords();
            this._last = now();
            this._points.set(slotOf(event), {x, y, t: this._last});
            this.emit('down', x, y, global.stage.get_event_actor(event));
        } else if (type === TOUCH_UPDATE) {
            this._last = now();
        } else if (type === TOUCH_END || type === TOUCH_CANCEL) {
            this._onEnd(slotOf(event), type === TOUCH_END ? event : null);
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onEnd(slot, event = null) {
        this._last = now();
        const start = this._points.get(slot);
        this._points.delete(slot);
        if (event && start && this._last - start.t < TAP_MAX_MS) {
            const [x, y] = event.get_coords();
            if (Math.hypot(x - start.x, y - start.y) < TAP_SLOP)
                this.emit('tap', x, y, global.stage.get_event_actor(event));
        }
        if (!this._points.size)
            this.emit('rest');
    }
}
