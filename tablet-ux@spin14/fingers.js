// Typing. GNOME's keys are buttons, and a press is lost if it comes while another one is still
// held, which is how everybody types when it has to be fast. So the fingers are looked
// after here, for all keys together:
//   * a key counts when it is let go, or as soon as the next one goes down;
//   * every spot belongs to some key, and a finger may slide from one letter to another;
//   * a held key offers its variants, chosen by sliding; delete and the arrows repeat;
//   * Shift answers as soon as it is touched, and may be held while another finger types;
//   * sliding along the space bar moves the caret;
//   * two fingers that move apart sideways pull the keyboard into halves, and towards each other
//     join it (part.js), and two that move up or down together carry the halves there. Then nothing is typed.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

const HOLD_MS = 360;
const POPUP_MS = 120;           // let go so soon after the variants have opened, nobody has read them
const REST_MS = 800;            // a key that writes nothing and was held so long was only rested on
const REPEAT_MS = 55;
const SLACK = 8;                // px a finger may leave its key before the next one counts
const AWAY = 48;                // px from its key means that it was not meant after all
const EDGE = 12;                // px from a side of the screen: there the hands that hold it may touch
const [CARET_AFTER, CARET_STEP] = [22, 11];     // px along the space bar
const [PULL_PX, PULL_MS] = [40, 700];           // each of two fingers, sideways or up and down, within that time
const STILL = 10;               // px a finger may move and still be a finger that types
const WAIT_MS = 340;            // for so long a letter waits to see whether a second finger means to pull

const later = (ms, fn) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, fn);
const now = () => GLib.get_monotonic_time() / 1000;

export class Fingers {
    /**
     * Looks after the keys in actor, a parent of all pages. Every key has `role`:
     * {page, action, char, space, repeat}; `page` knows where they are, see keys.js.
     * onShift() is what a tap on Shift does; inTurn(fn) runs fn() when the text typed before has gone out.
     */
    constructor(kb, actor, onShift, inTurn) {
        this._kb = kb;
        this._onShift = onShift;
        this._inTurn = inTurn;
        this._down = new Map();         // fingers by their slot
        actor.connect('captured-event', (_, event) => this._onEvent(event));
        actor.connect('destroy', () => this.drop());
    }

    /** Forgets about every finger. */
    drop() {
        this._down.forEach(finger => this._letGo(finger));
        this._down.clear();
    }

    _onEvent(event) {
        const type = event.type();
        const {TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_END, TOUCH_CANCEL} = Clutter.EventType;
        if (type !== TOUCH_BEGIN && type !== TOUCH_UPDATE && type !== TOUCH_END && type !== TOUCH_CANCEL)
            return Clutter.EVENT_PROPAGATE;
        const slot = event.get_event_sequence()?.get_slot() ?? 0;
        const [x, y] = event.get_coords();
        if (type === TOUCH_BEGIN) {
            this._begin(slot, x, y);
        } else {
            const finger = this._down.get(slot);
            if (finger && type === TOUCH_UPDATE) {
                this._move(finger, x, y);
            } else if (finger) {
                this._down.delete(slot);
                this._end(finger, type === TOUCH_END);
            }
        }
        return Clutter.EVENT_STOP;
    }

    _begin(slot, x, y) {
        const shift = this._holdsShift;
        const others = [...this._down.values()].filter(finger => finger !== shift && finger.state !== 'done');
        // The two may be about to pull: the first one's letter must not be out yet, or the pull would type it.
        if (others.length === 1 && this._mayWait(others[0], x, y))
            this._wait(others[0]);
        else
            others.forEach(finger => this._end(finger, true));
        const [, px] = this._kb.transform_stage_point(x, y);
        const edge = px < EDGE || px > this._kb.width - EDGE;
        const finger = {slot, x0: x, y0: y, x, y, t0: now(), edge, key: null, state: 'down', timer: 0, waits: false};
        this._down.set(slot, finger);
        const key = this._kb._currentPage.keyAt(x, y);
        // at the edge Shift waits to be let go, like other keys
        if (key?.role.action === 'shift' && !shift && !edge) {
            finger.state = 'shift';
            this._onShift();
            return;
        }
        if (shift && !shift.used && key?.role.char) {
            shift.used = true;
            this._kb._setActiveLevel('shift');
            this._kb._latched = true;           // GNOME would let it go after the first letter
            this._press(finger, this._kb._currentPage.keyAt(x, y));
        } else {
            this._press(finger, key);
        }
    }

    // Only a letter that changes nothing for the next finger can wait: not one that Shift is over after, nor
    // one that leads to another page, nor one that a Shift which follows would be taken back by.
    _mayWait(finger, x, y) {
        const {_kb: kb} = this, {key, state, waits} = finger;
        return state === 'down' && !waits && !!(key?.role.char || key?.role.space) &&
            (kb._latched || kb._currentPage === kb._layers.default) &&
            kb._currentPage.keyAt(x, y)?.role.action !== 'shift';
    }

    // Its key is decided, as if it had been let go; it only goes out a moment later.
    _wait(finger) {
        this._stopWaiting(finger);
        finger.waits = true;
        finger.timer = later(WAIT_MS, () => {
            finger.timer = 0;
            if (![...this._down.values()].some(f => this._moved(f) > STILL))
                this._end(finger, true);
            return GLib.SOURCE_REMOVE;
        });
    }

    // The fingers that wait were there first.
    _flush(except) {
        this._down.forEach(finger => finger !== except && finger.waits && this._end(finger, true));
    }

    _moved(finger) {
        return Math.hypot(finger.x - finger.x0, finger.y - finger.y0);
    }

    // Two fingers that have moved far enough, sideways in opposite directions, or up or down together?
    _pull() {
        const fingers = [...this._down.values()], t = now();
        // one that is moving the caret, or choosing among variants, is busy with that
        const free = f => f.state !== 'caret' && f.state !== 'choose';
        const [dx, dy] = [f => f.x - f.x0, f => f.y - f.y0];
        const far = (f, along, across) => Math.abs(along(f)) >= PULL_PX && Math.abs(along(f)) > Math.abs(across(f));
        for (const a of fingers) {
            for (const b of fingers) {
                if (a.x0 >= b.x0 || t - Math.max(a.t0, b.t0) > PULL_MS || !free(a) || !free(b))
                    continue;
                let go = null;
                if (far(a, dx, dy) && far(b, dx, dy) && dx(a) * dx(b) < 0)
                    go = this._kb.tuxPull?.(dx(a) < 0, [a, b]);
                else if (far(a, dy, dx) && far(b, dy, dx) && dy(a) * dy(b) > 0)
                    go = this._kb.tuxRaise?.(dy(a) < 0, [a, b]);
                if (go) {
                    this.drop();
                    go();
                    return true;
                }
            }
        }
        return false;
    }

    get _holdsShift() {
        return [...this._down.values()].find(finger => finger.state === 'shift');
    }

    _press(finger, key) {
        this._letGo(finger);
        finger.key = key;
        if (!key)
            return;
        key.keyButton.add_style_pseudo_class('active');
        finger.timer = later(HOLD_MS, () => {
            finger.timer = 0;
            this._hold(finger);
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopWaiting(finger) {
        if (finger.timer)
            GLib.source_remove(finger.timer);
        finger.timer = 0;
    }

    _letGo(finger) {
        this._stopWaiting(finger);
        finger.waits = false;
        finger.key?.keyButton.remove_style_pseudo_class('active');
        if (finger.state === 'choose')
            finger.key?._hideSubkeys();
        finger.key = null;
    }

    _move(finger, x, y) {
        Object.assign(finger, {x, y});
        if (this._pull())
            return;
        const {key, state} = finger;
        if (!key || finger.waits)
            return;
        if (state === 'choose') {
            this._choose(finger, x);
        } else if (state === 'caret') {
            this._moveCaret(finger, x);
        } else if (state === 'down' && key.role.space && Math.abs(x - finger.x0) > CARET_AFTER &&
            // not while this may be one half of a pull
            ![...this._down.values()].some(f => f !== finger && (f.waits || this._moved(f) > STILL))) {
            finger.state = 'caret';
            finger.from = finger.x0 + Math.sign(x - finger.x0) * CARET_AFTER;
            this._stopWaiting(finger);
            this._moveCaret(finger, x);
        } else if (state === 'down') {
            const away = key.role.page.distance(key, x, y);
            const next = away > SLACK ? key.role.page.keyAt(x, y) : key;
            if (next !== key && next?.role.char && key.role.char && key.role.page.visible)
                this._press(finger, next);
            // one that began in the gap is far from its key at once: it has to have gone somewhere too
            else if (away > AWAY && Math.hypot(x - finger.x0, y - finger.y0) > AWAY)
                this._letGo(finger);
        }
    }

    // It has been held for a while.
    _hold(finger) {
        const {key} = finger, {action, repeat} = key.role;
        if (finger.edge)
            return this._letGo(finger);     // it lies there: only a tap counts at the edge
        if (this._down.size > 1 && this._moved(finger) > STILL)
            return;             // it is on its way, not held
        this._flush(finger);
        if (action === 'delete' || action === 'language') {
            finger.state = 'held';
            key.emit('long-press');
        } else if (repeat) {
            finger.state = 'held';
            finger.timer = later(REPEAT_MS, () => {
                key.emit('keyval', key._keyval);
                return GLib.SOURCE_CONTINUE;
            });
        } else if (key._extendedKeys.length) {
            finger.state = 'choose';
            finger.opened = now();
            key._ensureExtendedKeysPopup();
            this._arrange(key);
            key._showSubkeys();
            this._choose(finger, finger.x0);
        }
    }

    // The first variant opens right above the finger, the others lie where there is room.
    _arrange(key) {
        const {_menu: menu, _extendedKeys: variants} = key;
        const [x] = key.get_transformed_position(), [width] = key.get_transformed_size();
        const toTheRight = x + variants.length * width < global.stage.width;
        const buttons = menu.box.get_children().filter(v => v.extendedKey);
        buttons.sort((a, b) => variants.indexOf(a.extendedKey) - variants.indexOf(b.extendedKey));
        buttons.forEach((button, i) => {
            menu.box.set_child_at_index(button, toTheRight ? i : 0);
            button.set_size(...key.keyButton.allocation.get_size());
        });
        // GNOME keeps the arrow well away from the corners: with the arrow at an end of the popup the
        // first variant comes closest to being above the finger. A single one is just in the middle.
        menu._arrowAlignment = buttons.length === 1 ? 0.5 : toTheRight ? 0 : 1;
    }

    // The variant that is nearest to the finger.
    _choose(finger, x) {
        const variants = finger.key._menu.box.get_children().filter(v => v.extendedKey);
        const off = v => {
            v.get_allocation_box();     // it may have to be laid out first
            const [left] = v.get_transformed_position(), [width] = v.get_transformed_size();
            return Math.abs(left + width / 2 - x);
        };
        const nearest = variants.reduce((p, q) => off(q) < off(p) ? q : p);
        if (nearest === finger.variant)
            return;
        finger.variant?.remove_style_pseudo_class('active');
        nearest.add_style_pseudo_class('active');
        finger.variant = nearest;
    }

    _moveCaret(finger, x) {
        const {_keyboardController: typing} = this._kb;
        for (; Math.abs(x - finger.from) >= CARET_STEP; finger.from += Math.sign(x - finger.from) * CARET_STEP) {
            const arrow = x > finger.from ? Clutter.KEY_Right : Clutter.KEY_Left;
            typing.keyvalPress(arrow);
            typing.keyvalRelease(arrow);
        }
    }

    /** meant: false if the system has taken the finger away. */
    _end(finger, meant) {
        if (meant && !finger.waits)
            this._flush(finger);
        const {key, variant} = finger;
        let {state} = finger;
        finger.state = 'done';
        if (state === 'shift' && finger.used) {
            this._kb._setLatched(false);
            this._kb._setActiveLevel('default');
        }
        if (key && state === 'choose') {
            variant?.remove_style_pseudo_class('active');
            if (meant && now() - finger.opened < POPUP_MS)
                state = 'down';             // it is still the letter
            else if (meant)
                variant?.emit('clicked', 1);
            key._hideSubkeys();
        }
        this._letGo(finger);
        if (!key)
            return;
        // The ball of a thumb that lies on ?123 or on Enter would be taken for a tap on it when the next key goes
        // down. Ctrl and Alt of a terminal may well be held for long before the key they are for.
        const {char, space, action} = key.role;
        const tapped = meant && state === 'down' && (char || space || action === 'modifier' || now() - finger.t0 < REST_MS);
        // GNOME has to know that delete has been let go, however it ends
        if (tapped || (state === 'held' && key.role.action === 'delete')) {
            const click = () => key.keyButton.emit('clicked', 1);
            if (key.role.action === 'delete' || (key._keyval && !key.role.action))
                this._inTurn(click);
            else
                click();
        }
        // Shift was for this letter; GNOME would only notice after the next one has been looked up
        if (key.role.char && !this._kb._latched && this._kb._currentPage === this._kb._layers.shift)
            this._kb._setActiveLevel('default');
    }
}
