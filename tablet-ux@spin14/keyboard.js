// The on-screen keyboard in tablet mode: GNOME's, but it opens as soon as a text field has been
// tapped, uses the whole width of the screen, and the windows make room for it.
//
// GNOME opens it only if the app asks for it, and apps ask in their own ways: some never do for a
// field that has the focus already. So every tap in a window is looked into: does a text field
// have the focus now, and is it where the finger was?
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Keyboard} from 'resource:///org/gnome/shell/ui/keyboard.js';

import {Caret} from './caret.js';
import {held, Keys} from './keys.js';
import {Backdrop, Part, Raise, remember, remembered, Resize} from './part.js';
import {Elsewhere} from './picture.js';
import {Drift, Rise, ROOM} from './rise.js';
import {clamp, lerp, now} from './scene.js';
import {STRIP_HEIGHT} from './strip.js';

const HEIGHT = 320;             // px: 5 rows of 12 mm keys
const HALVES_HEIGHT = 288;      // px: in two halves there are 4 rows of them
const SUGGESTIONS = 40;         // px on top of them, for input methods that have any
const STEP = 8;                 // the windows change by a multiple of this: whole pixels at any scale
const [LOOK_EVERY_MS, LOOK_MAX_MS] = [12, 360];     // after a tap; apps differ in how long they take
const ANSWER_MS = 2000;         // the longest: the app was busy, but it is still about that tap
const SEEK_MS = [40, 180];      // the app has not told by then where the text goes: see for ourselves
const STAY_MS = 24;             // Firefox asks even if its text field is about to lose the focus...
const GO_MS = 90;               // ...and that takes longer for some things, a list to choose from for example
const GRACE_MS = 120;           // the focus may only be on its way to another field
const PLAIN_MS = 240;
const PULL = 30;                // px
const HEADER = 48;              // px, of nearly every GNOME app
const RECENT_MS = 1000;
const CHANGE_MS = 200;          // another window: whether the keyboard goes away is known by then
const TRUE_MS = 60000;          // for so long it is taken for granted that a window hides its text field
const {INHIBIT_OSK} = Clutter.InputContentHintFlags;
const {TERMINAL} = Clutter.InputContentPurpose;

export class Board {
    /** host: {injections, touches, strip, dock, display, scene, open()}, see extension.js */
    constructor(host) {
        this._host = host;
        this._active = false;
        this._raised = false;       // the windows have made room
        this._askedAt = 0;          // when the windows were told to get another size
        this._tapped = null;        // {x, y, t}
        this._onWindow = false;     // where the last finger went down
        this._wanted = false;       // the app has asked for the keyboard while the finger was down
        this._hidden = false;       // it has been closed by hand, and no window has been touched since
        this._kept = false;         // the windows have kept their size, and have been moved up...
        this._panned = 0;           // ...by so many px
        this._turnedAt = 0;         // when there was another screen, or another window
        this._moved = new Map();    // windows that were in the way of the keyboard, and where they had been
        this._habits = new WeakMap();       // what is known of each window, see _habit()
        this._hooked = new WeakSet();       // keyboards that know about our hooks
        this._caret = new Caret(host, () => !this._onWindow && !!Main.keyboard.visible, () => this._keepInSight(),
            () => this._active && this._leaveSoon());
        this._keys = new Keys(() => this._caret.inX11);
        const {halves, lying, standing} = remembered();
        this._keys.halves = !!halves;
        // px the halves are above the corners. Standing, the thumbs of the one who holds it rest higher.
        this._heights = {lying: Number(lying) || 0, standing: Number(standing ?? 64) || 0};
        this._keys.onHalves = () => (this.halves = !this.halves);
        this._part = this._resizing = null;     // on the way from one kind to the other, and the windows with it
        this._hook(host.injections);
    }

    destroy() {
        this.leave();
        this._caret.destroy();
        this._watched?.disconnectObject(this);
        if (this._keyboard)
            this._keys.forget(this._keyboard);
        this._undress(this._keyboard);
        this._host = null;
    }

    get _keyboard() {
        return Main.keyboard.keyboardActor ?? null;
    }

    get raised() {
        return this._raised;
    }

    /** Where the open keyboard begins on the screen, and each further row of keys: they look so much alike. */
    get rows() {
        const page = this._keyboard._currentLayout?.get_children().find(child => child.mapped), rows = new Map();
        for (const key of page?.get_children().filter(child => child.keyButton) ?? []) {
            const y = key.get_transformed_position()[1];
            rows.set(Math.round(y), y + key.height);
        }
        const [[, first] = [], ...others] = [...rows].sort(([y], [z]) => y - z);
        let end = first;
        return [this._top, ...others.map(([y, next]) => {
            const cut = (end + y) / 2;
            end = next;
            return cut;
        })];
    }

    // ---------- in two halves ----------
    get halves() {
        return this._keys.halves;
    }

    set halves(on) {
        this._switch(!!on)?.go(1);
    }

    // Goes over to the other kind of keyboard: at once if nobody can see it, or else returns the movement.
    _switch(halves) {
        this._endPart();
        if (halves === this._keys.halves)
            return null;
        const kb = this._keyboard;
        this._resizing?.drop();     // it was on its way to the other height
        if (!this._active || !kb?._keyboardVisible || kb._emojiActive || this._rise || this._covered) {
            this._keys.halves = halves;
            remember({halves});
            if (this._active && kb) {
                this._build(kb);
                if (this._raised)
                    this._arrange(true);
            }
            return null;
        }
        return this._part = new Part({
            kb, halves,
            backdrop: kb.tuxBackdrop,
            held: this._raised && !this._kept,      // the windows make room, and get another size for it
            build: on => {
                this._keys.halves = on;
                this._build(kb);
            },
            aim: () => {
                remember({halves});
                this._resize(kb, this._part.from, this._part.height);
            },
            done: () => this._endPart(),
        });
    }

    // Is the screen behind a picture, so that nobody would see the keys move? Our own resize does not count.
    get _covered() {
        const {scene} = this._host;
        return !!scene && !scene.dropped && scene !== this._resizing;
    }

    // Shows the keys of the kind that is chosen now, at once.
    _build(kb) {
        this._building = true;
        kb._updateKeys();
        kb._relayout();
        this._building = false;
        if (kb._keyboardVisible && !this._rise)
            kb.translation_y = -kb.height;
    }

    // A movement is over, or something else is about to happen: it is where it was going to, or, if the
    // fingers had not let it go yet, back where it came from. rebuild: false if the keys are being made anew.
    _endPart(rebuild = true) {
        const part = this._part, kb = this._keyboard;
        if (!part)
            return;
        this._part = null;
        part.stop();
        if (part.undone) {
            this._keys.halves = !part.halves;
            if (rebuild)
                this._build(kb);
        }
        if (kb.tuxBackdrop)
            this._dress(kb);
    }

    // Two fingers that move apart on the keyboard pull it into halves, and towards each other join it;
    // returns what does that, if this is one of those.
    _pull(apart, fingers) {
        const kb = this._keyboard, {x, width} = Main.layoutManager.primaryMonitor, middle = x + width / 2;
        const halves = this._part?.to === 0 ? !this._part.halves : this._keys.halves;      // what it is about to be
        if (apart === halves || this._rise || this._covered || !kb._keyboardVisible ||
            kb._keyboardController.purpose === TERMINAL)
            return null;
        const [left, right] = fingers[0].x0 < fingers[1].x0 ? fingers : [fingers[1], fingers[0]];
        if (!apart && !(left.x0 < middle && right.x0 > middle))
            return null;
        return () => this._switch(apart)?.lead(fingers);
    }

    // Two thumbs that move up or down together on the halves carry them there; returns what does that, if
    // this is one of those.
    _raise(up, fingers) {
        const kb = this._keyboard, {x, width} = Main.layoutManager.primaryMonitor, middle = x + width / 2;
        if (this._rise || this._covered || !kb._keyboardVisible || kb._emojiActive || !this._keys.split(kb) ||
            !fingers.some(f => f.x0 < middle) || !fingers.some(f => f.x0 >= middle))
            return null;
        const from = this._keys.raised, most = this._most(kb);
        if (up ? from >= most : from <= 0)
            return () => {};        // nowhere to go, but two thumbs that do this do not mean to type
        return () => {
            this._endPart();
            this._resizing?.drop();
            this._part = new Raise({
                kb, from, most,
                backdrop: kb.tuxBackdrop,
                held: this._raised && !this._kept,
                aim: to => {
                    if (to === from)
                        return;
                    const before = kb.height;
                    this._heights[held()] = to;
                    remember({[held()]: to});
                    kb._relayout();
                    kb.translation_y = -kb.height;
                    this._resize(kb, before, kb.height);
                },
                done: () => this._endPart(),
            });
            this._part.lead(fingers);
        };
    }

    // How high the halves can be: the keyboard takes half of the screen at most.
    _most(kb) {
        const room = Main.layoutManager.keyboardMonitor.height / 2 - HALVES_HEIGHT -
            (kb._suggestions?.visible ? SUGGESTIONS : 0);
        return Math.max(0, Math.floor(room / STEP) * STEP);
    }

    // The keyboard gets another height while it is open, and the windows with it: once, behind their picture.
    _resize(kb, from, to) {
        const {strip, dock, instantly} = this._host;
        if (!this._raised || from === to)
            return;
        if (this._kept || instantly || this._covered || !this._pushes) {
            this._arrange(true);
            return;
        }
        const {keyboardBox} = Main.layoutManager, backdrop = kb.tuxBackdrop;
        keyboardBox.opacity = 0;        // the first picture is of the windows, without what the fingers have pulled up
        dock.putAway();
        const resize = this._resizing = this._host.open(() => new Resize({
            from, to, backdrop, ground: strip.color,
            change: tall => {
                this._askedAt = now();
                strip.reserve(tall ? Math.max(from, to) : Math.min(from, to));
                this._moveFloating(false);
                this._moveFloating(true);
            },
        }));
        keyboardBox.opacity = 255;
        resize.finished.then(() => {
            if (this._resizing !== resize)
                return;
            this._resizing = null;
            if (kb.tuxBackdrop === backdrop && !this._part)
                backdrop.tall = 0;
        });
        resize.run().catch(e => {
            console.error('tablet-ux: keyboard:', e);
            resize.drop();
        });
    }

    // The backdrop of the halves, as it is at rest.
    _dress(kb) {
        if (!kb.tuxBackdrop) {
            kb.tuxBackdrop = new Backdrop(this._host.strip);
            kb.insert_child_at_index(kb.tuxBackdrop, 0);
            kb.tuxPull = (apart, fingers) => this._pull(apart, fingers);
            kb.tuxRaise = (up, fingers) => this._raise(up, fingers);
        }
        kb.tuxBackdrop.visible = this._keys.split(kb);
        kb.tuxBackdrop.split = 1;
        kb.tuxBackdrop.raise = this._keys.split(kb) ? this._keys.raised : 0;
        if (!this._resizing)
            kb.tuxBackdrop.tall = 0;
    }

    _undress(kb) {
        kb?.tuxBackdrop?.destroy();
        if (kb)
            kb.tuxBackdrop = kb.tuxPull = kb.tuxRaise = null;
    }

    // ---------- tablet mode ----------
    enter() {
        if (this._active)
            return;
        this._active = true;
        this._renew();
        this._host.touches.connectObject(
            'down', (_, x, y, actor) => {
                this._onWindow = this._isWindow(actor);
                this._wanted = false;
                this._hidden &&= !this._onWindow;
                if (this._raised && this._host.dock.isShield(actor))
                    this._keyboard?.close(true);        // everything is where it belongs then, for the next touch
            },
            'tap', (_, x, y) => this._onTap(x, y),
            this);
        global.display.connectObject(
            'notify::focus-window', () => this._changeSoon(),
            'in-fullscreen-changed', () => this._onFullscreen(),
            this);
        // together with the search field, or it would lie over the app for half a second
        Main.overview.connectObject('hiding', () => this._keyboard?.close(true), this);
        this._caret.enter();
        this._restyle();
        // ready below the edge of the screen: showing it takes longer than moving it
        Main.layoutManager.keyboardBox.add_effect(this._elsewhere = new Elsewhere());
        Main.layoutManager.keyboardBox.show();
    }

    leave() {
        if (!this._active)
            return;
        const {_keyboard: kb} = this;
        this._endPart();
        this._stopLooking();
        this._stay();
        this._notNow();
        this._host.touches.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        if (this._changing)
            GLib.source_remove(this._changing);
        this._changing = 0;
        this._caret.leave();
        this._stopMoving();
        if (kb?._keyboardVisible) {
            this._host.instantly = true;
            kb.close(true);
            this._host.instantly = false;
        }
        this._finishClosing(kb);
        Main.layoutManager.keyboardBox.hide();
        if (this._elsewhere)
            Main.layoutManager.keyboardBox.remove_effect(this._elsewhere);
        this._elsewhere = null;
        this._active = false;
        this._restyle();
    }

    // GNOME's keyboard binds its handlers when it is made. One that is older than our hooks, from the
    // lock screen for example, would never know about them; and what GNOME has begun with an open one
    // would never end. So there will be a new one.
    _renew() {
        const {keyboard, layoutManager: {keyboardBox}} = Main, {_keyboard: kb} = this;
        const shown = !!kb && (kb._keyboardVisible || !!kb.get_transition('translation_y'));
        if (!kb || (!shown && this._hooked.has(kb)))
            return;
        if (shown)
            global.compositor.enable_unredirect();
        if (kb._keyboardHeightNotifyId)
            keyboardBox.disconnect(kb._keyboardHeightNotifyId);
        kb._clearKeyboardRestTimer();
        kb.destroy();
        keyboard._keyboard = null;
        keyboard._syncEnabled();
    }

    /** GNOME makes its keyboard at the first touch after a mouse was used. It is to be there before that. */
    prepare() {
        const {keyboard} = Main, {TOUCHSCREEN_DEVICE} = Clutter.InputDeviceType;
        const screen = keyboard._seat.list_devices().find(d => d.get_device_type() === TOUCHSCREEN_DEVICE);
        if (this._keyboard || !screen)
            return;
        keyboard._lastDevice = screen;
        keyboard._syncEnabled();
    }

    // Gives the keyboard that is there already the right keys.
    _restyle() {
        const {_keyboard: kb} = this;
        if (!kb)
            return;
        if (!this._active) {
            this._undress(kb);
            this._keys.giveBack(kb);
            kb.remove_style_class_name('tux-keyboard');
        }
        kb._updateKeys();
        kb._relayout();
    }

    // Changes GNOME's keyboard; all of this only counts in tablet mode.
    _hook(injections) {
        const board = this;
        const inTablet = (name, ours) => injections.overrideMethod(Keyboard.prototype, name, original => function (...args) {
            return board._active ? ours.call(this, original.bind(this), ...args) : original.apply(this, args);
        });
        injections.overrideMethod(Keyboard.prototype, '_setupKeyboard', original => function () {
            board._hooked.add(this);
            original.call(this);
            // GNOME 51 forgets this one: a keyboard that is gone would go on answering to every text field
            this.connect('destroy', () => {
                this.tuxBackdrop = null;            // it goes with its parent
                if (this._surroundingTextId)
                    Main.inputMethod.disconnect(this._surroundingTextId);
                this._surroundingTextId = 0;
            });
            // GNOME 51 wants to mark the section of emoji that is shown, but its signal loses the name
            const {_emojiPager: pager, _sections: sections} = this._emojiSelection;
            pager.connect('page-changed', () =>
                sections.forEach(s => s.button.setLatched(s === pager._pages[pager._curPage].section)));
            if (board._active)
                Main.layoutManager.keyboardBox.show();      // a new one after a mouse, see enter()
        });
        inTablet('_updateLayout', function (original, group, purpose) {
            this.add_style_class_name('tux-keyboard');
            if (!board._building)
                board._endPart(false);
            const height = this.height;
            if (!board._keys.show(this, group, purpose))
                original(group, purpose);
            if (board._part)
                return;
            board._dress(this);
            // a terminal or a pad has no halves: then the keyboard is of the other height
            if (!board._building && this._keyboardVisible && this._aspectContainer) {
                this._relayout();
                if (this.height !== height && !board._rise) {
                    this.translation_y = -this.height;
                    if (board._raised)
                        board._arrange(true);
                }
            }
        });
        // GNOME 51 looks at a purpose it never sets, and so has no key for emoji any more
        inTablet('_shouldShowEmoji', function () {
            const {NORMAL, ALPHA} = Clutter.InputContentPurpose, {purpose} = this._keyboardController;
            return !(this._contentHints & Clutter.InputContentHintFlags.NO_EMOJI) &&
                (purpose === NORMAL || purpose === ALPHA);
        });
        inTablet('_setActiveLevel', function (original, level) {
            original(level);
            if (Keys.isPad(this._keyboardController.purpose))
                return;
            // As wide as there is room. The emoji's lower row too: the key that leads back to the
            // letters has to be where the one was that has led away.
            this._aspectContainer.setRatio(100, 1);
            this._emojiSelection._bottomRow.setRatio(100, 1);
        });
        inTablet('_relayout', function (original) {
            const monitor = Main.layoutManager.keyboardMonitor;
            if (!monitor)
                return original();
            const split = board._keys.split(this), extra = this._suggestions?.visible ? SUGGESTIONS : 0;
            const wish = (split ? HALVES_HEIGHT + board._heights[held()] : HEIGHT) + extra;
            const most = Math.min(wish, monitor.height / 2) - STRIP_HEIGHT;
            this.width = monitor.width;
            this.height = STRIP_HEIGHT + Math.floor(most / STEP) * STEP;
            board._keys.raised = split ? Math.max(0, this.height - HALVES_HEIGHT - extra) : 0;
            if (this.tuxBackdrop)
                this.tuxBackdrop.raise = board._keys.raised;
            this._currentLayout?.get_children().forEach(page => page.queue_relayout());
            // the screen has been turned, and the halves are not as high as they were
            if (this._keyboardVisible && this.translation_y && !board._rise && !this.get_transition('translation_y'))
                this.translation_y = -this.height;
        });
        inTablet('open', function (original) {
            board._stay();
            const before = this._keyboardVisible;
            original(true);
            if (before && !board._raised)
                board.refresh();        // it was open in the overview; now there is an app
        });
        inTablet('_onKeyboardStateChanged', function (original, controller, state) {
            const {ON, TOGGLE} = Clutter.InputPanelState;
            if (state !== ON && (state !== TOGGLE || this._keyboardVisible))
                board._leaveSoon();
            else if (board._onWindow && board._host.touches.touching)
                board._wanted = true;       // it may be going to scroll; we will see when it is lifted
            else if (!board._hidden && board._host.touches.idle < ANSWER_MS)
                board._openSoon();          // GTK asks at every tap, but that arrives with whatever it says next
        });
        // For a field that wants capitals at the beginning of sentences, as all of them do in Chromium, GNOME
        // turns to the letters after every character: so the second symbol in a row would become a letter.
        inTablet('_updateLevelFromHints', function (original, ...args) {
            if (this._currentPage !== this._layers.opt)
                original(...args);
        });
        // it is not the window that makes room any more, and its content may move
        inTablet('_animateWindow', () => {});
        inTablet('_onFocusWindowMoving', () => {});
        // pulled up from the edge of the screen in a dialog of the system, where the pill is out of reach
        inTablet('gestureProgress', function (original, way) {
            if (way > PULL)
                this.open();
        });
        inTablet('gestureActivate', function () {
            this.open();
        });
        inTablet('gestureCancel', () => {});
        inTablet('_animateShow', function () {
            board._move(this, true);
        });
        inTablet('_animateHide', function () {
            board._move(this, false);
        });
    }

    // ---------- when to open ----------
    _isWindow(actor) {
        return !!actor && [global.window_group, global.top_window_group].some(group => group.contains(actor));
    }

    _onTap(x, y) {
        this._stopLooking();
        if (!this._onWindow)
            return;
        y = this._host.dock.lens.told(y);
        const tap = this._tapped = {x, y, t: now()}, seek = [...SEEK_MS];
        if (Main.keyboard.visible || Main.actionMode !== Shell.ActionMode.NORMAL)
            return;
        let sought = false;
        this._looking = GLib.timeout_add(GLib.PRIORITY_HIGH, LOOK_EVERY_MS, () => {
            const waited = now() - tap.t;
            if (this._isField(tap, sought && waited < LOOK_MAX_MS)) {
                this._looking = 0;
                this.open();
                return GLib.SOURCE_REMOVE;
            }
            if (waited >= seek[0] && this._caret.inField && !this._host.dock.moving) {     // or a frame would be late
                while (waited >= seek[0])
                    seek.shift();
                this._caret.seek(tap.y, !seek.length)
                    .catch(e => console.warn('tablet-ux: no look at the caret:', e.message))
                    .then(() => (sought = true));
            }
            if (waited < ANSWER_MS)
                return GLib.SOURCE_CONTINUE;
            this._looking = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopLooking() {
        if (this._looking)
            GLib.source_remove(this._looking);
        this._looking = 0;
    }

    // Has a text field been tapped, and does it have the focus? sought: it cannot be seen there.
    _isField(tap, sought) {
        const im = Main.inputMethod, {_caret: caret} = this, {place} = caret;
        if (!caret.inField || (im.currentFocus && (im.content_hints & INHIBIT_OSK) !== 0))
            return false;
        if (caret.isAt(tap.y)) {
            caret.confirm();
            return true;
        }
        // a terminal is one big text field, but its caret stays where it is
        if (im.currentFocus && im.content_purpose === TERMINAL && tap.y > caret.window.get_frame_rect().y + HEADER)
            return true;
        // the app has asked for the keyboard, or never tells; or it was tapped below the end of a text
        return sought && (this._wanted || caret.silent || (place?.t >= tap.t && place.y < tap.y));
    }

    open() {
        this._stopLooking();
        this._notNow();
        Main.keyboard.open(Main.layoutManager.primaryIndex);
    }

    _openSoon() {
        // while we are still looking, the tap has not been where the caret is
        this._asked ||= GLib.timeout_add(GLib.PRIORITY_HIGH, this._looking ? GO_MS : STAY_MS, () => {
            this._asked = 0;
            if (this._hasText)
                this.open();
            return GLib.SOURCE_REMOVE;
        });
    }

    _notNow() {
        if (this._asked)
            GLib.source_remove(this._asked);
        this._asked = 0;
    }

    /** Is there a text field that has the focus? */
    get typing() {
        return this._hasText;
    }

    // Is there a text field that has the focus, in an app or in the shell?
    get _hasText() {
        return global.stage.key_focus instanceof Clutter.Text || this._caret.inField;
    }

    /** Where the text goes, as far as that is known: {x, y, height}. The finger was in the field, mostly. */
    get _field() {
        const {_caret: caret, _tapped: tap} = this;
        if (!tap || now() - tap.t > RECENT_MS || caret.isAt(tap.y))
            return caret.place;
        return caret.told(tap.t) ?? {x: tap.x, y: tap.y - 12, height: 24, guess: true};
    }

    // ---------- when to close ----------
    _leaveSoon() {
        this._notNow();
        this._leaving ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, GRACE_MS, () => {
            this._leaving = 0;
            if (!this._hasText) {
                this._keyboard?.close(true);
                this._hidden = false;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _stay() {
        if (this._leaving)
            GLib.source_remove(this._leaving);
        this._leaving = 0;
    }

    // ---------- how it moves ----------
    // GNOME's _animateShow() and _animateHide().
    _move(kb, up) {
        // GNOME may still have been about to close one that it has taken away
        if (kb !== this._keyboard || kb._keyboardVisible === up)
            return;
        this._endPart();
        this._creep?.drop();
        kb.remove_all_transitions();
        if (up && !this._shown) {
            this._shown = true;
            global.compositor.disable_unredirect();
            Main.layoutManager.keyboardBox.show();      // it is, unless somebody has hidden it
            kb.opacity = 255;
            this._watch(kb);
        }
        kb._keyboardVisible = up;
        Shell.util_set_hidden_from_pick(kb, !up);       // on its way down it would still take touches meant for the pill
        this._hidden = !up;
        kb.emit('visibility-changed');
        if (this._rise)
            this._rise.aim(up);
        else if (this._host.instantly || this._host.scene)
            this._jump(kb, up);
        else if (up ? this._pushes && this._keeps(TRUE_MS) : this._kept)
            this._drift(kb, up);
        else if (up ? this._pushes : this._raised)
            this._push(kb, up);
        else
            this._slide(kb, up);
    }

    // GNOME takes the keyboard away when a mouse is used.
    _watch(kb) {
        if (this._watched === kb)
            return;
        this._watched = kb;
        kb.connectObject('destroy', () => {
            this._part?.halt();
            if (this._part?.undone)
                this._keys.halves = !this._part.halves;
            this._part = null;
            this._watched = null;
            this._stopMoving();
            this._finishClosing(null);
        }, this);
    }

    _stopMoving() {
        this._endPart();
        this._creep?.drop();
        this._rise?.drop();
    }

    // Do windows make room? Not in the overview, nor for a dialog of the shell.
    get _pushes() {
        return this._host.display.alone && this._host.strip.shown && Main.actionMode === Shell.ActionMode.NORMAL &&
            !!global.display.focus_window;
    }

    // Is it a window that should not get lower? One that fills the screen has no reason to, others cannot
    // get that low, and some have left their text field hidden when they did: how long ago may that be?
    _keeps(ms) {
        const {window} = this._caret;
        if (!window || window.is_fullscreen())
            return !!window;
        const [, , least] = window.get_min_size(), seen = this._habits.get(window)?.hides.get(window.title);
        // lying, a half is as tall as the full screen
        const tall = window.is_maximized() || !this._host.pairs.upright && !!this._host.pairs.where(window);
        return (tall && least > this._top) ||
            (!!seen && now() - seen < ms && this._needed() > 0);
    }

    // Where the open keyboard begins.
    get _top() {
        return Main.layoutManager.primaryMonitor.height - this._keyboard.height;
    }

    _jump(kb, up) {
        kb.translation_y = up ? -kb.height : 0;
        if (up ? this._pushes : this._raised)
            this._arrange(up);
        if (!up)
            this._finishClosing(kb);
    }

    _slide(kb, up) {
        kb.ease({
            translation_y: up ? -kb.height : 0,
            duration: PLAIN_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => up || this._finishClosing(kb),
        });
    }

    // hides: when windows with these titles have left a text field hidden as they got lower; late: see rise.js
    _habit(window) {
        if (!this._habits.has(window))
            this._habits.set(window, {late: false, hides: new Map()});
        return this._habits.get(window);
    }

    _push(kb, up) {
        const {strip, dock} = this._host, {window} = this._caret, habit = window ? this._habit(window) : {};
        const {press} = dock, field = this._field, {_tapped: tap} = this;
        const moved = this._watchMove(window);
        dock.putAway();
        const rise = this._host.open(() => new Rise({
            up, press, height: kb.height, floor: STRIP_HEIGHT, ground: strip.color, late: habit.late,
            // something else may have been tapped, that has led to a text field
            field: () => (field?.guess && this._caret.told(tap.t)) || field,
            told: () => {
                const by = moved();
                return by === null ? this._caret.told(this._askedAt) : field && {...field, y: field.y + by};
            },
            lift: px => (kb.translation_y = -px),
            change: to => this._makeRoom(to),
            pan: px => {
                habit.hides?.set(window.title, now());
                if (px)
                    this._lift(px);
                else
                    this._makeRoom(false);
            },
        }));
        this._follow(kb, rise, (x, y) => moved() === null ? rise.follow(x, y) : y + moved());
        rise.finished.then(() => (habit.late = rise.late));
        rise.run().catch(e => {
            console.error('tablet-ux: keyboard:', e);
            rise.drop();
        });
    }

    // Apps do not tell when a window with their text field has only been moved, as dialogs are.
    // Returns a function: how far that was, or null if the window has got another height.
    _watchMove(window) {
        const before = window?.get_frame_rect();
        return () => {
            const after = before && window.get_compositor_private() ? window.get_frame_rect() : null;
            return after && after.height === before.height ? after.y - before.y : null;
        };
    }

    // How far the windows have to go up for the text field to be seen.
    _needed() {
        const {_field: field, _keyboard: kb} = this;
        return field ? clamp(field.y + field.height / 2 + ROOM - this._top, 0, kb.height - STRIP_HEIGHT) : 0;
    }

    _drift(kb, up) {
        const {dock} = this._host, from = dock.lifted, to = up ? this._needed() : 0;
        if (up)
            this._lift(to);
        this._follow(kb, new Drift({up, height: kb.height, place: p => {
            kb.translation_y = -kb.height * p;
            dock.raise(up ? lerp(from, to, p) : from * p);
        }}));
    }

    // There is news of the caret. It must not get out of sight: in a text of many lines while the windows are
    // up, or in one that has got lower because the screen has been turned.
    _keepInSight() {
        const {_field: field, _keyboard: kb, _panned: from} = this, {dock, scene} = this._host;
        if (!this._raised || this._rise || !kb?._keyboardVisible || !field || field.guess)
            return;
        if (!this._kept && (now() - this._turnedAt > RECENT_MS || field.y + field.height <= this._top))
            return;
        const to = field.y < from ? Math.max(0, field.y - ROOM) : Math.max(from, this._needed());
        if (Math.abs(to - from) < 1)
            return;
        const at = dock.lifted;
        this._creep?.drop();
        this._lift(to);
        if (scene)
            return;                     // nobody sees it yet
        this._creep = new Drift({up: true, height: kb.height, place: p => dock.raise(lerp(at, to, p))});
    }

    // where(x, y): where something is afterwards, see Caret.follow(); not needed if no window gets another size
    _follow(kb, rise, where = null) {
        const {place} = this._caret;
        this._rise = rise;
        rise.finished.then(() => {
            if (this._rise !== rise)
                return;
            this._rise = null;
            if (this._watched !== kb)
                return;                 // GNOME has taken it away
            const shown = !!kb._keyboardVisible;
            kb.translation_y = shown ? -kb.height : 0;          // it may have been dropped halfway
            if (this._raised !== shown)
                this._arrange(shown);
            else
                this._host.dock.raise(this._panned);
            if (where)
                this._caret.follow(place, where, rise.stacked);
            if (!shown)
                this._finishClosing(kb);
        });
    }

    _finishClosing(kb) {
        if (this._raised)
            this._makeRoom(false);
        this._last = null;
        if (!this._shown)
            return;
        this._shown = false;
        if (kb) {
            kb.translation_y = 0;
            Shell.util_set_hidden_from_pick(kb, false);
            if (kb._currentPage === kb._layers.opt) {
                kb._setActiveLevel('default');      // the next time it begins with letters
                kb._updateLevelFromHints(true);
            }
        }
        global.compositor.enable_unredirect();
    }

    // ---------- room for it ----------
    // At once, in the way that suits the window. Nobody looks here whether the text field can still be seen
    // afterwards, so what was found out about the window counts, however long ago.
    _arrange(up) {
        if (up && this._keeps(Infinity))
            this._lift(this._needed());
        else
            this._makeRoom(up);
    }

    // The windows get lower, or have their old size again.
    _makeRoom(up) {
        const {strip, dock} = this._host;
        Object.assign(this, {_raised: up, _kept: false, _panned: 0, _askedAt: now()});
        dock.raise(0);
        if (up)
            dock.putAway();
        strip.reserve(up ? this._keyboard.height : STRIP_HEIGHT);
        this._moveFloating(up);
    }

    // The windows keep their size and are moved up.
    _lift(px) {
        const {strip, dock} = this._host;
        Object.assign(this, {_raised: true, _kept: true, _panned: px});
        this._last = {where: this._where, px};
        dock.putAway();
        strip.reserve(STRIP_HEIGHT);
        this._moveFloating(false);
        dock.raise(px);
    }

    // What the place of a text field on the screen depends on.
    get _where() {
        const {window} = this._caret;
        return `${window?.get_id()} ${window?.is_fullscreen()} ${global.display.get_size()}`;
    }

    // A window fills the screen now, or it does not any more. Then mutter gives it the size that it had
    // before, and that may have been with the keyboard.
    _onFullscreen() {
        const {window} = this._caret;
        if (window?.is_maximized() && !window.is_fullscreen()) {
            const {x, y, width, height} = window.get_work_area_current_monitor();
            window.move_resize_frame(false, x, y, width, height);
        }
        this._changeSoon();
    }

    // If the keyboard stays, another window has to make room now, or in another way.
    _changeSoon() {
        this._changing ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, CHANGE_MS, () => {
            if (this._rise || this._host.scene)
                return GLib.SOURCE_CONTINUE;
            this._changing = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** The screen has been turned, or there is another window: the text field is somewhere else now. */
    refresh() {
        if (!this._raised && !(this._keyboard?._keyboardVisible && this._pushes))
            return;
        this._stopMoving();
        this._turnedAt = now();
        if (this._raised && this._last?.where === this._where)
            this._lift(this._last.px);      // a turn that has been called off: nothing must have changed
        else
            this._arrange(true);
    }

    // Windows that do not fill the screen, dialogs mostly, are moved out of the way.
    _moveFloating(up) {
        if (!up) {
            this._moved.forEach(({x, y, to}, window) => {
                if (window.get_compositor_private() && window.get_frame_rect().y === to)
                    window.move_frame(true, x, y);
            });
            this._moved.clear();
            return;
        }
        const window = global.display.focus_window;
        if (!window || window.is_maximized() || window.is_fullscreen())
            return;
        const {x, y, height} = window.get_frame_rect();
        if (y + height <= this._top)
            return;
        const to = Math.max(0, this._top - height);
        this._moved.set(window, {x, y, to});
        window.move_frame(true, x, to);
    }
}
