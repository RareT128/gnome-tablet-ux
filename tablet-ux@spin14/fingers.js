// Typing. GNOME's keys are buttons, and a press is lost if it comes while another one is still
// held, which is how everybody types when it has to be fast. So the fingers are looked
// after here, for all keys together:
//   * a key counts when it is let go, or as soon as the next one goes down;
//   * every spot belongs to some key, and a finger may slide from one letter to another;
//   * a held key offers its variants, chosen by sliding; delete and the arrows repeat;
//   * Shift answers as soon as it is touched, and may be held while another finger types;
//   * sliding along the space bar moves the caret.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

const HOLD_MS = 360;
const REPEAT_MS = 55;
const SLACK = 8;                // px a finger may leave its key before the next one counts
const AWAY = 48;                // px from its key means that it was not meant after all
const [CARET_AFTER, CARET_STEP] = [22, 11];     // px along the space bar

const later = (ms, fn) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, fn);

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
        this._down.forEach(finger => finger !== shift && this._end(finger, true));
        const finger = {x0: x, y0: y, key: null, state: 'down', timer: 0};
        this._down.set(slot, finger);
        const key = this._kb._currentPage.keyAt(x, y);
        if (key?.role.action === 'shift' && !shift) {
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
        finger.key?.keyButton.remove_style_pseudo_class('active');
        if (finger.state === 'choose')
            finger.key?._hideSubkeys();
        finger.key = null;
    }

    _move(finger, x, y) {
        const {key, state} = finger;
        if (!key)
            return;
        if (state === 'choose') {
            this._choose(finger, x);
        } else if (state === 'caret') {
            this._moveCaret(finger, x);
        } else if (state === 'down' && key.role.space && Math.abs(x - finger.x0) > CARET_AFTER) {
            finger.state = 'caret';
            finger.from = finger.x0 + Math.sign(x - finger.x0) * CARET_AFTER;
            this._stopWaiting(finger);
            this._moveCaret(finger, x);
        } else if (state === 'down') {
            const away = key.role.page.distance(key, x, y);
            const next = away > SLACK ? key.role.page.keyAt(x, y) : key;
            if (next !== key && next?.role.char && key.role.char && key.role.page.visible)
                this._press(finger, next);
            else if (away > AWAY)
                this._letGo(finger);
        }
    }

    // It has been held for a while.
    _hold(finger) {
        const {key} = finger, {action, repeat} = key.role;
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
        const first = 0.5 / buttons.length;
        menu._arrowAlignment = toTheRight ? first : 1 - first;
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
        const {key, state, variant} = finger;
        finger.state = 'done';
        if (state === 'shift' && finger.used) {
            this._kb._setLatched(false);
            this._kb._setActiveLevel('default');
        }
        if (key && state === 'choose') {
            variant?.remove_style_pseudo_class('active');
            if (meant)
                variant?.emit('clicked', 1);
            key._hideSubkeys();
        }
        this._letGo(finger);
        if (!key)
            return;
        // GNOME has to know that delete has been let go, however it ends
        if ((meant && state === 'down') || (state === 'held' && key.role.action === 'delete')) {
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
