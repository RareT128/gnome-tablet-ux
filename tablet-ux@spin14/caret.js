// Where the text goes: the caret of the focused window, as far as that can be known.
//
// Apps tell the input method, and most of them are right. Those made with Qt do not notice when
// their text field has been moved along with something else, and say nothing when it is tapped
// again. So whatever cannot be taken for sure is looked for on the screen, in advance: when
// everything is at rest, the caret is the only thing that blinks.
//
// X11 apps do not tell the shell anything: they talk to IBus, and GNOME does not care whether one
// of their text fields has the focus. So we listen to IBus as well.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Mtk from 'gi://Mtk';
import {getIBusManager} from 'resource:///org/gnome/shell/misc/ibusManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {isX11, now} from './scene.js';
import {findBlinking, findUpright} from './sight.js';

const REACH = 44;               // px over and under the caret that still belong to its text field
const TOLD_MS = 16;             // apps tell a bit before or after their window has got its new size
const REST_MS = 400;            // so long after the last change there is time to look
const SETTLE_MS = 60;           // the same for a window that has just got the focus
const LAGS = /firefox|mozilla|librewolf|thunderbird|\bzen\b/i;       // see told()

export class Caret {
    /**
     * host: {touches, dock, scene, strip}; isTyping(): a key has been touched last; onTold(): there is
     * news; onLost(): the text field of an X11 app has lost the focus.
     */
    constructor(host, isTyping, onTold, onLost) {
        Object.assign(this, {_host: host, _isTyping: isTyping, _onTold: onTold, _onLost: onLost});
        this.window = null;
        this.inX11 = false;         // has a text field of an X11 app the focus, and does IBus know?
        // also in laptop mode: it may have the focus before the tablet is folded
        getIBusManager().connectObject(
            'focus-in', () => this._enterX11(),
            'focus-out', () => this._leaveX11(),
            'ready', (_, ready) => ready || this._leaveX11(),
            'set-cursor-location', (_, rect) => this._listenToX11(rect),
            this);
        this._tells = false;        // does the app say where it is?
        this._known = null;         // {x, y, height, t, sure}; as if the windows were not lifted, like apps tell it
        this._changedAt = 0;        // when the window has got its size or place
    }

    destroy() {
        getIBusManager().disconnectObject(this);
    }

    enter() {
        Main.inputMethod.connectObject('cursor-location-changed',
            (_, rect) => this._listen(rect.get_x(), rect.get_y(), rect.get_height()), this);
        global.display.connectObject('notify::focus-window', () => this._watch(), this);
        this._watch();
        if (isX11(this.window) && !this.inX11)
            this._remindSoon();     // the screen may have been locked
    }

    leave() {
        Main.inputMethod.disconnectObject(this);
        global.display.disconnectObject(this);
        this.window?.disconnectObject(this);
        this.window = this._known = null;
        this._stop?.();
        this._forget?.();
        this._stop = this._forget = null;
    }

    _watch() {
        const {_app: before, _known: known} = this;
        this.window?.disconnectObject(this);
        this.window = global.display.focus_window;
        this._app = this.window?.get_pid();
        this._tells = false;
        this._known = null;
        this._changedAt = 0;
        this._forget?.();
        this._forget = null;
        if (known && this._app === before && this.window.get_gtk_application_id())
            this._remindSoon();
        const changed = () => {
            this._changedAt = now();
            this._lookSoon();
        };
        this.window?.connectObject('size-changed', changed, 'position-changed', changed, this);
    }

    // Some apps have to be told again that they have the focus, or they do not say that it is in a text field.
    // GTK mixes up two windows of one app: when both have a text field, it says that there is none any more.
    // And X11 apps do not know that IBus has turned to another one meanwhile, see _leaveX11().
    _remindSoon(ms = SETTLE_MS) {
        this._forget?.();
        this._forget = this._host.touches.whenIdle(ms, () => {
            const {window} = this, {display, stage} = global;
            this._forget = null;
            if (this.inField || !window)
                return;
            if (stage.get_grab_actor()) {
                this._remindSoon(REST_MS);      // the overview is still there
            } else if (isX11(window)) {
                const t = display.get_current_time_roundtrip();
                display.unset_input_focus(t);
                window.focus(t);
            } else {
                stage.grab(this._host.strip.actor).dismiss();
            }
        });
    }

    // A text field of an X11 app has the focus; it may be another one than before.
    _enterX11() {
        this.inX11 = !Main.inputMethod.currentFocus;        // the shell uses IBus as well
        if (!this.inX11)
            return;
        // or it would get the keys for the last field of another app: digits only, or an address
        Object.assign(Main.inputMethod, {content_hints: 0, content_purpose: Clutter.InputContentPurpose.NORMAL});
        if (!this.window)
            return;
        if (this._known)
            this._known.sure = false;
        this._lookSoon();
    }

    // IBus has one text field at a time, and the shell may need it for one of its own, like the search of the
    // overview.
    _leaveX11() {
        const {inX11: had, window, _lender: lender} = this, shell = !!Main.inputMethod.currentFocus;
        this.inX11 = false;
        this._lender = had && shell ? window : null;
        if (had)
            this._onLost();
        else if (window && lender === window)
            this._remindSoon();
    }

    /** Has a text field of an app the focus? */
    get inField() {
        return !!Main.inputMethod.currentFocus || this.inX11;
    }

    /** {x, y, height, t}; null if nobody knows since the window has changed. */
    get place() {
        const {_known: known} = this;
        return known && known.t > this._changedAt - TOLD_MS ? known : null;
    }

    /**
     * Is there nothing to go by? GTK apps say where the caret is as soon as they have drawn it. If one does not, it
     * has given the focus to a text field that is out of sight, like the search of GNOME's System Monitor.
     */
    get silent() {
        return !this._known && !this.window?.get_gtk_application_id();
    }

    /**
     * What the app has said since then, whatever has happened to its window; null if that is of no
     * use: Firefox tells where the caret was in the text field before this one.
     */
    told(since) {
        const {_known: known} = this;
        return known?.t >= since && (known.sure || !LAGS.test(this.window.get_wm_class() ?? '')) ? known : null;
    }

    /** Is y in the text field? */
    isAt(y) {
        const {place} = this;
        return !!place && y > place.y - REACH && y < place.y + place.height + REACH;
    }

    // IBus hands on what the shell itself has told it, too.
    _listenToX11({x, y, width, height}) {
        if (Main.inputMethod.currentFocus || !this.inX11 || !this.window)
            return;
        const rect = this.window.protocol_to_stage_rect(new Mtk.Rectangle({x, y, width, height}));
        this._listen(rect.x, rect.y, rect.height);
    }

    _listen(x, y, height) {
        const {place: known} = this;
        if (!this.window)
            return;
        this._tells = true;
        if (height <= 0) {
            this._known = null;     // Firefox starts with an empty one
            return;
        }
        const typing = this._isTyping(), near = known && Math.abs(known.y + known.height / 2 - y - height / 2) < 2 * height;
        const frame = this.window.get_frame_rect();
        // Qt reckons with the place the field had when it got the focus. Text is always typed in sight.
        if (typing && !near && (known?.sure || y < frame.y || y > frame.y + frame.height))
            return;
        this._known = {x, y, height, t: now(), sure: !!(typing && near && known.sure)};
        this._lookSoon();
        this._onTold();
    }

    /** The finger was here, and so is the caret: the app is right. */
    confirm() {
        if (this._known)
            this._known.sure = true;
    }

    /**
     * Looks for it near y, at once. If the app does not tell, it may also be where it has been before.
     * last: nor will there be another look; if it is not there either, nobody knows.
     */
    async seek(y, last) {
        const {_known: known, _tells: tells, window} = this, {seen, told} = this._host.dock.lens;
        if (!known || this.place?.sure)
            return;
        const near = at => findUpright(seen(at), known.height, REACH);
        const found = await near(y) ?? (tells ? null : await near(known.y + known.height / 2));
        if (known !== this._known)
            return;
        if (found)
            this._see(found, window, told);
        else if (last && !tells)
            this._known = null;
    }

    _see(found, window, told) {
        if (window === this.window)
            this._known = {...found, y: told(found.y), t: now(), sure: true};
    }

    /**
     * The window looks different now. where(x, y): what was there before is at this y, or null. anyway: whatever
     * the app has said meanwhile, it was said before it had drawn itself anew in its new place.
     */
    follow(before, where, anyway = false) {
        if (!before || !anyway && this._known !== before)
            return;                 // the app has told itself
        const y = where(before.x, before.y + before.height / 2);
        if (y !== null)
            this._known = {...before, y: y - before.height / 2, t: now()};
    }

    // ---------- when nothing moves ----------
    _lookSoon() {
        this._stop?.();
        this._stop = this._host.touches.whenIdle(REST_MS, () => {
            this._stop = null;
            this._look().catch(e => console.warn('tablet-ux: no look at the caret:', e.message));
        });
    }

    async _look() {
        const {window, _host: {touches, dock, strip}} = this, {_known: known} = this, {seen, told} = dock.lens;
        const isOver = () => window !== this.window || known !== this._known || !!this._stop || touches.touching ||
            !!this._host.scene || !this.inField || Main.overview.visible;
        if (this.place?.sure || !window || !this.inField)
            return;
        if (this._host.scene || touches.touching) {
            this._lookSoon();
            return;
        }
        const {x, y, width, height} = window.get_frame_rect(), {stage} = global;
        const area = {x: Math.max(0, x), y: Math.max(0, Math.round(seen(y)))};
        area.width = Math.min(stage.width, x + width) - area.x;
        area.height = Math.min(stage.height - strip.reserved, Math.round(seen(y + height))) - area.y;
        if (area.width <= 0 || area.height <= 0)
            return;
        const found = await findBlinking(area, isOver);
        if (found && !isOver())
            this._see(found, window, told);
        else if (touches.touching)
            this._lookSoon();
    }
}
