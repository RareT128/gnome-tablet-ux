// What stands at the two ends of the strip: the key for the keyboard on the left, the time and the battery on the right.
//
// The time and the battery are those of the taskbar: as it is pulled out they grow with the finger and take their
// places in it. When they have nearly arrived the rest comes out of them, in its own time: the date out of the time,
// the language of the keys out of the date, the other signs (sound, wifi, …) out of the battery. The key leaves the
// screen meanwhile, and on the same clock the button for all apps comes in from where it has gone: the two ends mirror
// each other. When the taskbar goes, all of it goes back the same way.
//
// The scene that changes the mode (grow.js) uses a StatusFlight, beside the Flight of the small icons and just like it.
// After `status.appear()` it is made while the strip is there; `rehearse(there, bar)` tells it what `taskbar.status`
// was while the taskbar was there, and how high; then fly(p). The strip is photographed without `status.actor`, the
// taskbar without `StatusFlight.away(there)`.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GnomeDesktop from 'gi://GnomeDesktop';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Ink} from './ink.js';
import {clamp, hush, lerp} from './scene.js';
import {JOINED, STRIP_HEIGHT} from './strip.js';
import {foot} from './taskbar.js';

const REVEAL_MS = 250;
const GONE = 0.5;               // how far the taskbar is out when the key has left the screen...
const NEAR = 0.9;               // how far it is out when what flies has nearly arrived: then the rest comes out of it...
const OUT_MS = 400;             // ...in this time, for the whole way of the finger is over in 50 ms...
                                // ...and goes in again with the finger: all of it is in at GONE, before the key is back
const LATE = 0.75;              // the same in the scene that changes the mode, whose end is slow enough for it
const SMALL = 0.4;              // of its size in the taskbar an app icon has on the strip, see minis.js
const SPECK = 10;               // px; less of a letter or a sign is only a speck, and comes softly
const CHARGING = 1, FULL = 4;   // UPower's
// The light behind on which the ink is at its full strength, like the white of the taskbar, see ink.js.
const [DARK, STRONG] = [0.25, 0.46];

const smooth = t => t * t * (3 - 2 * t);

// In American English GNOME writes a ratio sign for the colon in the one clock, but not in the other.
const plain = text => text?.replaceAll('\u2236', ':');

// The colour of something in the taskbar. A sign is a box, and only the icon in it knows: that of an open microphone is orange.
const colour = source => {
    const icon = source instanceof Clutter.Text ? source.get_parent() : source.get_children().find(child => child.visible && child instanceof St.Icon);
    return (icon ?? source).get_theme_node().get_foreground_color();
};

/** All that can be seen, wherever it is on its way. */
class Row {
    constructor() {
        this._p = 0;                // how far the taskbar is out
        this._clones = new Map();   // of what is in the taskbar, see _clone()
        this.actor = new Clutter.Actor({visible: false});
        this._inked = new Clutter.Actor();
        this._colored = new Clutter.Actor();    // signs with a colour of their own, like that of an open microphone
        this._row = new St.BoxLayout({style_class: 'tux-strip-row', height: STRIP_HEIGHT});
        const label = () => new St.Label({style_class: 'tux-strip-text', y_align: Clutter.ActorAlign.CENTER});
        this._keyboard = new St.Button({
            style_class: 'tux-strip-button', y_expand: true, accessible_name: 'Keyboard',
            child: new St.Icon({style_class: 'tux-strip-icon', icon_name: 'input-keyboard-symbolic'}),
        });
        this._time = label();
        this._battery = new St.BoxLayout({style_class: 'tux-strip-battery', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._batteryIcon = new St.Icon({style_class: 'tux-strip-icon'});
        this._batteryText = label();
        this._battery.add_child(this._batteryIcon);
        this._battery.add_child(this._batteryText);
        // in the order of the taskbar, which comes up in its place: what one can do, what there is to know
        for (const part of [this._keyboard, new St.Widget({x_expand: true}), this._time, this._battery])
            this._row.add_child(part);
        this._inked.add_child(this._row);
        this.actor.add_child(this._inked);
        this.actor.add_child(this._colored);
        this._inked.add_effect(this._ink = new Ink());
    }

    // Are the pictures there? The icons get them some time after they have been shown for the first time.
    get _loaded() {
        return [this._keyboard.child, ...this._battery.visible ? [this._batteryIcon] : []].every(icon => icon.get_first_child()?.content);
    }

    // Along the lower edge of the screen, as high as the taskbar.
    _lie({x, y, width, height}, bar) {
        const high = Math.max(STRIP_HEIGHT, bar);
        this.actor.set({x, y: y + height - high, width, height: high});
        this._inked.set_size(width, high);
        this._row.set({y: high - STRIP_HEIGHT, width});
    }

    // Something that is in the taskbar, alive, to be shown wherever it is just now. It stays from one flight to the next.
    _clone(source, key = source) {
        let clone = this._clones.get(key);
        if (!clone) {
            clone = Object.assign(new Clutter.Clone({source, opacity: 0}), {of: source});
            this._clones.set(key, clone);
        }
        if (!clone.opacity) {           // it sets out: its colour may be another one than the last time
            const {red, green, blue} = colour(source), layer = Math.max(red, green, blue) - Math.min(red, green, blue) > 30 ? this._colored : this._inked;
            if (clone.get_parent() !== layer) {
                clone.get_parent()?.remove_child(clone);
                layer.add_child(clone);
            }
            clone.queue_relayout();     // the taskbar has been away meanwhile: without it the icons, not the texts, stay unseen
            clone.opacity = 255;
        }
        clone.set_size(source.width, source.height);
        this._used.add(key);
        return clone;
    }

    _drop(key) {
        this._clones.get(key)?.destroy();
        this._clones.delete(key);
    }

    // there: what the taskbar has, see Taskbar.status; told: how much of what comes out of the others has come out, 0..1
    _draw(p, {clock, icon, percent, signs = [], language, all}, told) {
        const t = smooth(p), {x: left, y: top, height} = this.actor;        // as with the small icons
        this._used = new Set();
        this._row.get_allocation_box();         // lays it out now, if it has to be
        const home = actor => {
            let [x, y] = [0, 0];
            for (let a = actor; a !== this._inked; a = a.get_parent())
                [x, y] = [x + a.x, y + a.y];
            return {x, y: y + foot(actor)};
        };
        const rise = (STRIP_HEIGHT - height) / 2 * t;       // from the middle of the strip to that of the taskbar
        // Takes something from its place on the strip to the one it has in the taskbar: `width` px of that from `from` on are the
        // same as the whole of this one. What is not there is gone before the others come past.
        const go = (own, there, from = 0, width = there?.width) => {
            const flies = p > 0 && !!there;
            own.set({opacity: flies ? 0 : 255 * clamp(1 - p / JOINED, 0, 1), translation_y: rise});
            if (!flies)
                return null;
            const {x, y} = home(own), clone = this._clone(there.actor), scale = lerp(own.width / width, 1, t);
            const at = {x: lerp(x, there.x - left + from, t) - from * scale, y: lerp(y, there.y - top + there.foot, t), scale};
            clone.set({scale_x: scale, scale_y: scale, translation_x: at.x, translation_y: at.y - foot(there.actor) * scale});
            return at;
        };
        // To the left of `x` they come out, one after the other, each cut off where the one before it begins.
        const unfold = (things, x, {y, scale}) => things.forEach(({there, key, way}, i) => {
            const out = way * smooth(clamp((told * (things.length + 1) - i) / 2, 0, 1)), clone = this._clone(there.actor, key);
            x -= out * scale;
            clone.set({scale_x: scale, scale_y: scale, translation_x: x, translation_y: y - foot(there.actor) * scale, opacity: 255 * clamp(out / SPECK, 0.01, 1)});
            clone.set_clip(0, 0, out, there.height);
        });

        const {text} = clock?.actor ?? {}, found = plain(text)?.lastIndexOf(plain(this._time.text)) ?? -1;
        if (found >= 0)         // when the minute is over the two clocks tell it one after the other; meanwhile it is where it was
            this._last = text.length - found;
        const begin = clock && this._last ? text.length - this._last : -1;
        const at = i => clock.actor.position_to_coords(i)[1];
        if (begin >= 0) {
            const cut = begin && (at(text.slice(0, begin).trimEnd().length) + at(begin)) / 2;      // between the date and the time
            const time = go(this._time.clutter_text, clock, at(begin), at(text.length) - at(begin));
            if (time) {
                this._clones.get(clock.actor).set_clip(cut, 0, clock.width - cut, clock.height);
                unfold([...cut ? [{there: clock, key: 'date', way: cut}] : [], ...language?.x < clock.x ? [{there: language, way: clock.x - language.x}] : []],
                    time.x + cut * time.scale, time);
            }
        } else {
            go(this._time.clutter_text, null);
        }
        go(this._batteryText.clutter_text, percent);
        const battery = go(this._batteryIcon, this._battery.visible ? icon : null);
        if (battery) {
            const all = [icon, ...signs];
            unfold(signs.map((there, i) => ({there, way: all[i].x - there.x})), battery.x, battery);
        }

        const key = this._keyboard.child;
        this._keyboard.set({
            translation_x: -smooth(clamp(p / GONE, 0, 1)) * (this._keyboard.x + key.x + key.width), translation_y: rise,
        });
        if (p > 0 && all) {     // in the row of the app icons, and as large as they are just now
            const scale = lerp(SMALL, 1, t);
            let x = all.x - left + all.width * (1 - scale) / 2, seen = (p - GONE) / (1 - GONE) * 2;
            // At the left end it comes in from where the key has gone, as the others come out on the right.
            if (all.x - left < all.width) {
                x = lerp(-all.width * scale, x, smooth(told));
                seen = (x + all.width * scale) / SPECK;
            }
            this._clone(all.actor).set({
                scale_x: scale, scale_y: scale, opacity: 255 * clamp(seen, 0.01, 1),
                translation_x: x, translation_y: lerp(height - STRIP_HEIGHT / 2, all.y - top + all.foot, t) - all.foot * scale,
            });
        }
        for (const [k, clone] of this._clones) {
            if (!p)
                clone.opacity = 0;      // until the next time
            else if (!this._used.has(k))
                this._drop(k);
        }
    }

    destroy() {
        this.actor.destroy();
        this.actor = null;
    }
}

export class Status extends Row {
    /** host: {strip, minis, taskbar, board}, see extension.js */
    constructor(host) {
        super();
        this._host = host;
        this._shown = false;
        this._borrowed = new Set();     // actors of the taskbar whose place is empty while they are on the way
        this._keyboard.connect('clicked', () => host.board.open());
        this._clock = new GnomeDesktop.WallClock({time_only: true});
        this._clock.connectObject('notify::clock', () => {
            this._time.text = this._clock.clock;
            this._soon();
        }, this);
        this._time.text = this._clock.clock;
        this._watchBattery();
        Main.layoutManager.uiGroup.add_child(this.actor);
    }

    destroy() {
        this.hide();
        this._clock.disconnectObject(this);
        this._clock = null;
        this._power?.disconnectObject(this);
        this._cancellable.cancel();
        super.destroy();
    }

    _watchBattery() {
        this._cancellable = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            'org.freedesktop.UPower', '/org/freedesktop/UPower/devices/DisplayDevice',
            'org.freedesktop.UPower.Device', this._cancellable, (_, result) => {
                try {
                    this._power = Gio.DBusProxy.new_for_bus_finish(result);
                } catch {
                    return;     // no battery to show then
                }
                const sync = () => {
                    const get = name => this._power.get_cached_property(name)?.unpack();
                    this._battery.visible = !!get('IsPresent');
                    const percent = get('Percentage') ?? 0, state = get('State'), level = 10 * Math.floor(percent / 10);
                    this._batteryText.text = `${Math.round(percent)}%`;
                    // the same picture as in the taskbar, see PowerToggle in GNOME's status/system.js
                    this._batteryIcon.icon_name = state === FULL || state === CHARGING && level === 100
                        ? 'battery-level-100-charged-symbolic'
                        : `battery-level-${level}${state === CHARGING ? '-charging' : ''}-symbolic`;
                    this._batteryIcon.fallback_icon_name = get('IconName') || 'battery-symbolic';
                    this._soon();
                };
                this._power.connectObject('g-properties-changed', sync, this);
                sync();
            });
    }

    /** Where there is room beside the key for the keyboard: the open apps come there. */
    get margin() {
        return this._keyboard.width;
    }

    show() {
        if (this._shown)
            return;
        this._shown = true;
        this._p = this._told = 0;
        this._row.opacity = 0;          // see reveal()
        this._host.strip.actor.connectObject('notify::visible', () => this._look(), this);
        this.place();
    }

    hide() {
        if (!this._shown)
            return;
        this._shown = false;
        this._host.strip.actor?.disconnectObject(this);
        if (this._later)
            global.compositor.get_laters().remove(this._later);
        this._later = 0;
        this._hold();
        this._giveBack();
        [...this._clones.keys()].forEach(key => this._drop(key));
        this.actor.hide();
    }

    /** It comes last, when nothing else moves (and the icons have been loaded). */
    reveal() {
        if (this._shown && !this._p)
            this._row.ease({opacity: 255, duration: REVEAL_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    /** The screen has another size, or the taskbar. */
    place() {
        const {primaryMonitor: monitor} = Main.layoutManager;
        if (!monitor || !this._shown)
            return;
        this._lie(monitor, this._host.taskbar.height);
        this._look();
    }

    /** p: how far the taskbar is out, 0..1; there and back all of it is here, in it they are its own. */
    fly(p) {
        const {actor: bar} = this._host.taskbar;
        if (!this._shown || p === this._p && (p === 0 || this._done || p === 1 && bar === this._bar))
            return;
        const first = !this._bar || p === this._p;      // or again: that is another one now
        if (p === 1 && !this._p)
            this._told = 1;             // nothing has flown, as when the overview opens at once
        this._p = p;
        this._tell();
        if (p > 0) {
            this._row.remove_all_transitions();
            this._row.opacity = 255;
        }
        if (p === 0 || this._done)
            this._giveBack();
        if (first) {
            this._bar?.disconnectObject(this);
            this._bar = this._done ? null : bar;
            this._there = null;
            this._bar?.connectObject('queue-relayout', () => {
                this._there = null;
                this._soon();       // while the finger holds still
            }, this);
            this.place();
        } else {
            this._look();
        }
    }

    // All of it is in the taskbar.
    get _done() {
        return this._p === 1 && this._told === 1;
    }

    // Starts, or stops, what comes out of the others.
    _tell() {
        const {_p: p, _host: {strip: {actor}}} = this;
        this._told = p >= NEAR && !(actor.visible && St.Settings.get().enable_animations) ? 1
            : Math.min(this._told, clamp((p - GONE) / (NEAR - GONE), 0, 1));
        if (p < NEAR || this._told === 1) {
            this._hold();
            return;
        }
        if (this._timeline)
            return;
        const from = this._told, timeline = this._timeline = new Clutter.Timeline({actor, duration: Math.max(1, OUT_MS * (1 - from))});
        timeline.connect('new-frame', () => {
            hush();
            this._told = lerp(from, 1, timeline.get_progress());
            this._look();
        });
        timeline.connect('completed', () => {
            this._timeline = null;
            this._told = 1;
            this._look();       // if the taskbar is out it has all of it now
        });
        timeline.start();
    }

    _hold() {
        this._timeline?.stop();
        this._timeline = null;
    }

    /** What lies behind it has moved, or become something else; told by the strip. */
    ink(ms) {
        const {_p: p, _host: {strip, taskbar}} = this;
        this._ink.set({
            columns: strip.columns, edge: p > 0 ? this.actor.height - p * taskbar.height : null, bar: lerp(DARK, STRONG, p),
        }, ms);
    }

    /** All at once, for the picture of tablet mode that a scene is about to take; false if there is nothing to show yet. */
    appear() {
        if (!this._shown || !this._loaded)
            return false;
        this._row.remove_all_transitions();
        this._row.opacity = 255;
        return true;
    }

    // Beneath a full-screen window there is no strip: there the taskbar brings its own.
    _look() {
        const {strip, taskbar} = this._host;
        this.actor.visible = this._shown && !this._done && strip.actor.visible;
        if (!this.actor.visible) {
            this._giveBack();
            return;
        }
        this._over();
        this._draw(this._p, this._p > 0 ? this._there ??= taskbar.status : {}, this._told);
        this.ink();
    }

    // Right over the small icons, which are always over the right thing, see there.
    _over() {
        const {actor} = this._host.minis;
        if (this.actor.get_previous_sibling() !== actor)
            Main.layoutManager.uiGroup.set_child_above_sibling(this.actor, actor);
    }

    // Something has changed in the taskbar, or here.
    _soon() {
        if (!this._shown || !this._p)
            return;
        this._later ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._later = 0;
            this._look();
            return false;
        });
    }

    // Its place in the taskbar is empty meanwhile.
    _clone(source, key = source) {
        if (![...this._clones.values()].some(({of}) => of === source)) {
            source.connectObject('destroy', () => {
                this._borrowed.delete(source);
                [...this._clones.keys()].filter(k => this._clones.get(k).of === source).forEach(k => this._drop(k));
                this._soon();       // there may be another one in its place
            }, this);
        }
        if (!this._borrowed.has(source)) {
            this._borrowed.add(source);
            source.opacity = 0;
        }
        return super._clone(source, key);
    }

    _drop(key) {
        const {of: source} = this._clones.get(key);
        super._drop(key);
        if ([...this._clones.values()].some(({of}) => of === source))
            return;
        source.disconnectObject(this);
        if (this._borrowed.delete(source))
            source.opacity = 255;
    }

    _giveBack() {
        this._bar?.disconnectObject(this);
        this._bar = this._there = null;
        this._last = 0;
        this._borrowed.forEach(source => (source.opacity = 255));
        this._borrowed.clear();
        this._clones.forEach(clone => (clone.opacity = 0));
    }

    /** Whatever will fly is made before anybody pulls: in the first frame of the way it would take as long as all the rest. */
    prepare() {
        if (!this._shown || this._p || !this.actor.visible)
            return;
        this._draw(0.5, this._host.taskbar.status, 0.5);
        this._draw(0, {}, 0);
        this._giveBack();
    }
}

/**
 * The same once more for the scene that changes the mode, over its cover. It is a copy of the strip as it is at this moment, and is gone
 * with the cover. What there is in the taskbar is only seen through clones, so it does not matter that this is hidden then.
 */
export class StatusFlight extends Row {
    constructor(status, cover) {
        super();
        this._status = status;
        for (const [name, properties] of [['_time', ['text']], ['_battery', ['visible']], ['_batteryText', ['text']], ['_batteryIcon', ['icon_name', 'fallback_icon_name']]])
            properties.forEach(property => (this[name][property] = status[name][property]));
        this._columns = status._host.strip.columns;
        cover.add_child(this.actor);
        this.actor.show();          // now the icons get their pictures, which the strip has loaded already
        const loaded = this._loaded;
        this.actor.hide();
        if (!loaded)
            throw new Error('an icon of the strip has lost its picture');
    }

    /** The actors that fly, and so have to be out of the picture of the taskbar. */
    static away({clock, icon, percent, signs = [], language, all}) {
        return [clock, icon, percent, ...signs, language, all].filter(there => there).map(({actor}) => actor);
    }

    /** there: Taskbar.status, from when the taskbar was there; bar: its height. What can fail on the way has to fail here. */
    rehearse(there, bar) {
        Object.assign(this, {_there: there, _bar: bar});
        this._lie(Main.layoutManager.primaryMonitor, bar);
        this.actor.show();
        [0, 0.5, 1].forEach(p => this.fly(p));
        this.actor.hide();
        return true;
    }

    fly(p) {
        this._draw(p, this._there, clamp((p - LATE) / (1 - LATE), 0, 1));
        this._ink.set({columns: this._columns, edge: this.actor.height - p * this._bar, bar: lerp(DARK, STRONG, p)});
    }
}
