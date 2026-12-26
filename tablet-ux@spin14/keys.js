// Puts the layouts of layouts.js into GNOME's keyboard. Its keys, its popups and its way of sending
// text to the apps stay; the pages are ours, and what Shift, Caps and the language key do.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import IBus from 'gi://IBus';
import St from 'gi://St';
import {getIBusManager} from 'resource:///org/gnome/shell/misc/ibusManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getInputSourceManager} from 'resource:///org/gnome/shell/ui/status/keyboard.js';

import {Fingers} from './fingers.js';
import {layoutFor} from './layouts.js';
import {isX11} from './scene.js';
import {STRIP_HEIGHT} from './strip.js';

const DOUBLE_MS = 350;          // two taps on Shift within this time keep it on
const GO_ON_MS = 200;           // after the first letter, before a held delete key takes more
const {DIGITS, NUMBER, PHONE, EMAIL, URL, TERMINAL} = Clutter.InputContentPurpose;
const ARROWS = new Set(['0xff51', '0xff52', '0xff53', '0xff54']);
const KINDS = new Map([[EMAIL, 'email'], [URL, 'url'], [TERMINAL, 'terminal']]);
// In halves: how wide a column is (11 mm lying; standing the thumbs do not get so far in), how far the keys
// keep from the edges of the keyboard, and how far into the gap a touch is still meant for the key next to it.
const COLUMN = {lying: 58, standing: 50};
const EDGE = {side: 3, top: 4, foot: STRIP_HEIGHT};
const REACH = 8;
// Thumbs land lower than they mean to, and a touch counts as if it were so many px higher. The keys of the
// last row that type nothing begin lower still: by a slip onto one the keyboard goes away, or a message.
const [LOW, GUARD] = [5, 8];

const now = () => GLib.get_monotonic_time() / 1000;

/** How the screen is held now: 'lying' or 'standing'. */
export function held() {
    const {width, height} = Main.layoutManager.primaryMonitor;
    return width > height ? 'lying' : 'standing';
}

/** How far a half reaches in from its edge of the screen, in px. */
export const island = () => 6 * COLUMN[held()] + 2 * EDGE.side;

// Text goes to the app in portions, and mutter hands them over when it has nothing better to do. A
// portion that comes before that would take the place of the last one. Keys go another way: after a
// moment in which the shell stood still, Backspace would get there before the letters it is meant for.
const sender = {
    HANDED_OVER: 5,             // the priority of a moment that is late enough
    KEY_MS: 20,                 // the same for a key; IBus is asked about it first
    waiting: [],
    busy: false,

    /** what: text, or a function that presses a key. */
    send(what) {
        this.waiting.push(what);
        if (!this.busy)
            this.next();
    },

    next() {
        const {waiting} = this;
        this.busy = waiting.length > 0;
        if (!this.busy)
            return;
        const next = () => {
            this.next();
            return GLib.SOURCE_REMOVE;
        };
        if (typeof waiting[0] === 'function') {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, this.KEY_MS, next);
            waiting.shift()();
            return;
        }
        let text = '';
        while (typeof waiting[0] === 'string')
            text += waiting.shift();
        GLib.idle_add(this.HANDED_OVER, next);
        Main.inputMethod.commit(text);
    },
};

/**
 * Sends text to the app; instead of the method of GNOME's KeyboardController. That one presses a
 * key for every character the input method has no use for, and those that the current language
 * has no key for are lost. inX11(): a text field of an X11 app has the focus; IBus reaches it.
 */
async function commit(inX11, text, modifiers) {
    const {inputMethod} = Main, plain = this._currentSource?.type !== 'ibus';
    // IBus hands it to whoever said last that it has the focus, and that may be something in the background
    if (plain && !modifiers?.size && !inputMethod.currentFocus && inX11() && isX11(global.display.focus_window))
        return getIBusManager()._panelService.commit_text(IBus.Text.new_from_string(text));
    if (!inputMethod.currentFocus || modifiers?.size)
        return Object.getPrototypeOf(this).commit.call(this, text, modifiers);
    if (plain)
        return sender.send(text);
    for (const char of text) {
        const [keyval] = this._getKeyvalsFromString(char);
        // eslint-disable-next-line no-await-in-loop
        if (!keyval || !await inputMethod.handleVirtualKey(keyval))
            sender.send(char);
    }
}

/**
 * Delete; instead of the method of GNOME's KeyboardController. That one has the app remove what is
 * selected, or else the letter before the caret. But not every app tells that something is selected:
 * in Firefox the letter before it was gone then, and the selection still there. The key itself is right
 * everywhere, so it comes first. GNOME's way is for more, as long as the key is held: it takes whole words
 * after a while.
 */
function toggleDelete(enabled) {
    const {toggleDelete: theirs} = Object.getPrototypeOf(this), {inputMethod} = Main;
    if (!enabled) {
        if (this._goOn)
            GLib.source_remove(this._goOn);
        this._goOn = 0;
        theirs.call(this, false);
    } else if (!inputMethod.currentFocus || inputMethod.hasPreedit() || this._purpose === TERMINAL) {
        theirs.call(this, true);        // there it is the key anyway
    } else if (!this._goOn && !this._deleteEnabled) {
        this.keyvalPress(Clutter.KEY_BackSpace);
        this.keyvalRelease(Clutter.KEY_BackSpace);
        this._goOn = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GO_ON_MS, () => {
            this._goOn = 0;
            theirs.call(this, true);
            return GLib.SOURCE_REMOVE;
        });
    }
}

/** One level of a layout: keys in rows, each as wide as it says. Stands in for GNOME's KeyContainer. */
const Page = GObject.registerClass(
class TabletUXPage extends St.Widget {
    _init(keys) {
        super._init({x_expand: true, y_expand: true, visible: false});
        this._keys = keys;
        this.shiftKeys = [];
        this._places = [];
        this._rows = this._columns = this._at = 0;
        this._split = 0;        // the column where the right half begins, if the page is in halves
    }

    get split() {
        return !!this._split;
    }

    appendRow() {
        this._rows++;
        this._at = 0;
    }

    appendKey(key, width = 1, _height, leftOffset) {
        if (leftOffset)
            this._split = this._at;
        this._places.push([key, this._rows - 1, this._at, width]);
        this._at += width;
        this._columns = Math.max(this._columns, this._at);
        this.add_child(key);
    }

    // What holding a key gives, small in its corner: nothing else would tell that holding does anything.
    hint(key, text) {
        key.tuxHint = new St.Label({style_class: 'tux-hint', text});
        this.add_child(key.tuxHint);
    }

    getRatio() {
        return [this._columns, this._rows];
    }

    /** The key a finger means by touching the screen here: there are no gaps between them. */
    keyAt(x, y) {
        if (!this.visible)
            return null;        // the emoji are in front of it, and between those there are gaps
        const [, px, py] = this.transform_stage_point(x, y), [width, height] = this.get_size();
        if (this._split && py > height - this._keys.raised)
            return null;        // below the raised halves
        const {side, top, w, h, gap} = this._measure(width, height);
        let along = px - side, down = py - top;
        if (this._split) {
            const end = this._split * w;        // of the left half
            const into = Math.min(along - end, end + gap - along), left = along < end + gap / 2;
            if (into > REACH + w)
                return null;
            // Deeper beside a half, a thumb looks for what a real keyboard has there: the other half.
            if (into > REACH)
                along = left ? end + 1 : end - 1;
            else
                along = left ? Math.min(along, end - 1) : Math.max(along - gap, end + 1);
            down -= LOW;
        }
        const column = Math.min(this._columns - 0.01, Math.max(0, along / w));
        const row = y => Math.min(this._rows - 1, Math.max(0, Math.floor(y / h)));
        const keyIn = n => this._places.find(([, r, at, width]) => r === n && column >= at && column < at + width)?.[0] ?? null;
        const key = keyIn(row(down));
        return this._split && row(down) === this._rows - 1 && key && !key.role.char && !key.role.space
            ? keyIn(row(down - GUARD)) : key;
    }

    /** How far a point is from the place of a key. */
    distance(key, x, y) {
        const [, px, py] = this.transform_stage_point(x, y), box = key.get_allocation_box();
        return Math.max(box.x1 - px, px - box.x2, box.y1 - py, py - box.y2, 0);
    }

    // Where the keys are in a page of this size: all over it, or in two halves in the lower corners,
    // and what is left of the width between them.
    _measure(width, height) {
        const {side, top, foot} = this._split ? {...EDGE, foot: EDGE.foot + this._keys.raised} : {side: 0, top: 0, foot: 0};
        const free = width - 2 * side;
        const w = this._split ? Math.min(COLUMN[held()], free / this._columns) : free / this._columns;
        return {side, top, w, h: (height - top - foot) / this._rows, gap: free - this._columns * w};
    }

    vfunc_get_preferred_width() {
        return [0, 0];
    }

    vfunc_get_preferred_height() {
        return [0, 0];
    }

    vfunc_allocate(box) {
        this.set_allocation(box);
        const {side, top, w, h, gap} = this._measure(box.get_width(), box.get_height());
        const place = new Clutter.ActorBox();
        for (const [key, row, at, width] of this._places) {
            const x = side + at * w + (this._split && at >= this._split ? gap : 0);
            place.x1 = Math.round(x);
            place.x2 = Math.round(x + width * w);
            place.y1 = Math.round(top + row * h);
            place.y2 = Math.round(top + (row + 1) * h);
            // part.js may have it on its way from the other kind of keyboard
            const box = this.between?.(key, place) ?? place;
            key.allocate(box);
            if (key.tuxHint) {
                const [, , width, height] = key.tuxHint.get_preferred_size(), x2 = box.x2 - 8, y1 = box.y1 + 5;
                key.tuxHint.allocate(new Clutter.ActorBox({x1: x2 - width, y1, x2, y2: y1 + height}));
            }
        }
    }
});

export class Keys {
    /** inX11(): see commit() */
    constructor(inX11) {
        this._inX11 = inX11;
        this._made = new WeakMap();     // what has been built for each keyboard; building takes a while
        this.halves = false;            // the letters in two halves; counts at the next show()
        this.raised = 0;                // px the halves are above the lower corners; the board says so
        this.onHalves = () => {};       // the key that goes from one kind to the other has been pressed
    }

    /** Is what the keyboard shows now in halves? Pads, terminals and other languages never are. */
    split(kb) {
        return kb.has_style_class_name('tux-halves');
    }

    /** Is this a pad of digits, which should not be drawn out to the whole width? */
    static isPad(purpose) {
        return purpose === DIGITS || purpose === NUMBER || purpose === PHONE;
    }

    /** Instead of GNOME's _updateLayout(); false if there is no layout of ours for this. */
    show(kb, group, purpose) {
        this._release(kb);
        this._takeOver(kb);
        if (Keys.isPad(purpose))
            return false;
        const sources = getInputSourceManager();
        const kind = KINDS.get(purpose) ?? 'text', emoji = kb._shouldShowEmoji();
        const several = Object.keys(sources.inputSources).length > 1;
        const name = several && (kind === 'text' || kind === 'terminal')
            ? sources.currentSource?.displayName.replace(/\s*\(.*\)/, '') ?? '' : '';
        const {halves} = this;
        const id = [group, kind, emoji, name, halves].join('|');
        const made = this._shelf(kb);
        if (!made.has(id)) {
            const rows = layoutFor(group, kind, {name, emoji, halves});
            made.set(id, rows && this._build(kb, rows));
        }
        const layout = made.get(id);
        if (!layout)
            return false;
        layout.fingers.drop();
        kb._disableAllModifiers();
        kb._currentLayout?.destroy();
        kb._aspectContainer.insert_child_at_index(layout.actor, 0);     // below the emoji
        kb._currentLayout = layout.actor;
        kb._layers = layout.levels;
        kb._modifierKeys = layout.modifiers;
        kb._emojiVisible = emoji;
        if (layout.levels.default.split)
            kb.add_style_class_name('tux-halves');
        return true;
    }

    /** Makes it GNOME's keyboard again. */
    giveBack(kb) {
        this._release(kb);
        const typing = kb._keyboardController;
        delete typing.commit;
        delete typing.toggleDelete;
        delete typing.setOskCompletion;
        kb._suggestions?.show();
    }

    // Takes our layout out of the keyboard before GNOME can destroy it.
    _release(kb) {
        kb._keyboardController.toggleDelete(false);     // or it would go on for ever, in the next text field too
        kb.remove_style_class_name('tux-halves');
        const ours = [...this._shelf(kb).values()].find(l => l && l.actor === kb._currentLayout);
        if (!ours)
            return;
        ours.fingers.drop();
        kb._disableAllModifiers();
        kb._setLatched(false);
        kb._aspectContainer.remove_child(ours.actor);
        kb._currentLayout = null;
        kb._modifierKeys = new Map();       // GNOME empties it before it builds a pad, and that one is ours
    }

    // GNOME would load a helper that suggests words each time the keyboard opens. It takes seconds
    // and never gets to see a key, so there is nothing to suggest either, except by input methods.
    _takeOver(kb) {
        const typing = kb._keyboardController;
        if (!Object.hasOwn(typing, 'commit'))
            typing.setOskCompletion(false);
        typing.commit = commit.bind(typing, this._inX11);
        typing.toggleDelete = toggleDelete;
        typing.setOskCompletion = async () => {};
        kb._suggestions.visible = getInputSourceManager().currentSource?.type === 'ibus';
    }

    _shelf(kb) {
        let made = this._made.get(kb);
        if (!made) {
            this._made.set(kb, made = new Map());
            kb.connectObject('destroy', () => {
                kb._keyboardController.toggleDelete(false);
                this.forget(kb);
            }, this);
        }
        return made;
    }

    /** Takes away everything that has been built for a keyboard; it has to be GNOME's again. */
    forget(kb) {
        kb.disconnectObject(this);
        this._made.get(kb)?.forEach(layout => layout?.actor.destroy());
        this._made.delete(kb);
    }

    _build(kb, rows) {
        // only reactive actors are asked about events on their way down to the key
        const actor = new Clutter.Actor({
            layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true, reactive: true,
        });
        const levels = {};
        const modifiers = kb._modifierKeys = new Map();
        for (const [level, keys] of Object.entries(rows)) {
            const page = levels[level] = new Page(this);
            for (const row of keys) {
                page.appendRow();
                for (const model of row) {
                    const space = model.strings?.[0] === ' ', digit = model.strings?.[1];   // GNOME takes them out
                    kb._addRowKeys([model], page, true);
                    const key = page.get_last_child();
                    this._setUp(kb, page, level, model, key, space);
                    // only in halves are there letters with a digit behind them
                    if (row === keys[0] && /^\d$/.test(digit))
                        page.hint(key, digit);
                }
            }
            actor.add_child(page);
        }
        return {actor, levels, modifiers, fingers: new Fingers(kb, actor, () => this._onShift(kb), press => sender.send(press))};
    }

    _setUp(kb, page, level, model, key, space) {
        const to = next => {
            kb._setLatched(false);
            kb._setActiveLevel(next);
        };
        const {action, keyval, strings} = model;
        key.role = {page, action, space, char: !!strings && !space, repeat: !action && ARROWS.has(keyval)};
        if (space) {
            key.keyButton.add_style_class_name('tux-space');
            if (level === 'opt')
                key.connect('commit', () => to('default'));
        }
        if (action === 'level') {
            key.connect('released', () => {
                to(model.level);
                if (kb._surroundingTextId)      // GNOME would turn to the letters when the app tells its text
                    Main.inputMethod.disconnect(kb._surroundingTextId);
                kb._surroundingTextId = 0;
            });
        }
        if (action === 'halves') {
            // our own picture: it lies beside this file, and no theme knows it
            const file = Gio.File.new_for_uri(import.meta.url).get_parent().get_child(`${model.iconName}.svg`);
            key.keyButton.child.gicon = new Gio.FileIcon({file});
            // when the finger has been dealt with: the pages change under it
            key.connect('released', () => Promise.resolve().then(() => this.onHalves()));
        }
        if (action === 'language') {
            key.connect('released', () => this._nextLanguage());
            key.connect('long-press', () => kb._popupLanguageMenu(key));
        }
        if (action === 'shift') {
            key.connect('released', () => this._onShift(kb));
            if (level === 'shift') {
                key.keyButton.add_style_class_name('tux-on');
                page.shiftKeys.push(key);
            }
        }
        if (action === 'caps') {
            key.connect('released', () => {
                const on = !kb._latched;
                to(on ? 'shift' : 'default');
                kb._setLatched(on);
            });
            if (level === 'shift')      // GNOME would give it the icon of Shift
                page.shiftKeys.push({setLatched: on => key.setLatched(on), set iconName(_) {}});
        }
    }

    // Shift is for one letter; it stays on after a double tap, until the next one.
    _onShift(kb) {
        const on = kb._currentPage === kb._layers.shift;
        if (on && !kb._latched && now() - this._shifted < DOUBLE_MS) {
            kb._setLatched(true);
            return;
        }
        kb._setLatched(false);
        kb._setActiveLevel(on ? 'default' : 'shift');
        this._shifted = now();
    }

    _nextLanguage() {
        const sources = getInputSourceManager(), {inputSources, currentSource} = sources;
        const all = Object.values(inputSources);
        if (all.length > 1)
            sources.activateInputSource(all[(all.indexOf(currentSource) + 1) % all.length], true);
    }
}
