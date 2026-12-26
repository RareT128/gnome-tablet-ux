// Tablet mode for a convertible: the screen turns with the hand, windows make room for the
// keyboard, and the taskbar gives way to a thin strip with a pill to pull at. In laptop mode
// everything is as it was, except that the screen always returns to its normal side.
//
// Tablet mode is on when mutter says so (its panel-orientation-managed): there is an accelerometer,
// and the tablet switch is on. On the Acer Spin 14 both come from the spin14-sensors service.
// `override.tablet` replaces that in tests.
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Display} from './display.js';
import {Chooser} from './chooser.js';
import {Dock} from './dock.js';
import {Grow} from './grow.js';
import {Board} from './keyboard.js';
import {Minis} from './minis.js';
import {Windows} from './mode.js';
import {Motion} from './motion.js';
import {Pairs} from './pairs.js';
import {fetch} from './picture.js';
import {Rotation} from './rotation.js';
import {attempt, Scene} from './scene.js';
import {Snap} from './snap.js';
import {Status} from './status.js';
import {Strip, STRIP_HEIGHT} from './strip.js';
import {Taskbar} from './taskbar.js';
import {Touches} from './touches.js';

const CATCH_UP_MS = 1500;       // at rest for so long, there is time for work that was put off

class Host {
    constructor(settings) {
        this.settings = settings;       // null: there are none, everything is as it is by default
        this.override = {tablet: null};
        this._monitors = global.backend.get_monitor_manager();
        this.injections = new InjectionManager();
        this.scene = null;
        this._settled = false;          // the state things are in: tablet or not
        try {
            this._build();
        } catch (e) {
            this.destroy();     // GNOME does not turn off what could not be turned on
            throw e;
        }
    }

    _build() {
        this.display = new Display();
        this.touches = new Touches();
        this.touches.connect('down', () => this.tablet && fetch());
        this.taskbar = new Taskbar(() => this.dock?.refresh());
        this.strip = new Strip(this);
        this.minis = new Minis(this);
        this.status = new Status(this);
        this.dock = new Dock(this);
        this.board = new Board(this);
        this.snap = new Snap(this);
        this.windows = new Windows(this);
        this.pairs = new Pairs();
        this.chooser = new Chooser(this);
        this.rotation = new Rotation(this);
        this.motion = new Motion(() => this.rotation.look());

        this._monitors.connectObject('notify::panel-orientation-managed', () => {
            this._own();
            this.sync();
        }, this);
        Main.layoutManager.connectObject('monitors-changed', () => this._onMonitors(), this);
        this._onMonitors();
        this._start(this.tablet);
    }

    destroy() {
        this._destroyed = true;
        this._monitors.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        attempt(
            () => this.motion?.destroy(),
            () => this.rotation?.destroy(),
            () => this.scene?.drop(),
            () => this.chooser?.destroy(),
            () => this._settle(false),
            () => this.windows?.destroy(),      // it needs the pairs
            () => this.pairs?.destroy(),
            () => this.board?.destroy(),
            () => this.dock?.destroy(),
            () => this.status?.destroy(),
            () => this.minis?.destroy(),
            () => this.strip?.destroy(),
            () => this.taskbar?.destroy(),
            () => this.touches?.destroy(),
            () => this.injections.clear(),
            () => this.display?.destroy());
    }

    get tablet() {
        return this.override.tablet ?? this._monitors.panel_orientation_managed;
    }

    get keyboardShown() {
        return !!Main.keyboard.visible;
    }

    /** Covers the screen while something changes behind it; one scene at a time. */
    open(make = options => new Scene(options)) {
        this.scene?.drop();
        const scene = this.scene = make({
            turn: this.display.turn ?? 0,
            parts: () => {      // the strip, or the taskbar or the keyboard in its place, stay at the lower edge
                if (this.board.raised)
                    return this.board.rows;
                const bar = this.strip.shown ? this.strip.reserved : this.taskbar.height;
                return bar ? [global.display.get_size()[1] - bar] : [];
            },
            // in laptop mode it can be seen, so it has to be right in the new picture
            hold: () => this.tablet ? this.taskbar.hold() : () => {},
        });
        scene.half = window => this.pairs?.where(window);
        scene.halves = () => {
            const windows = this.pairs?.seen(global.display.focus_window);
            return windows?.length === 2 ? windows : [];
        };
        scene.finished.then(() => {
            if (this.scene !== scene)
                return;
            this.scene = null;
            this.report = scene.report;
            if (this._destroyed)
                return;
            this.strip.look();
            this.rotation.look();       // it had to wait
            this._stopCatchingUp?.();          // once is enough, after the last of many turns
            this._stopCatchingUp = null;
            if (this.taskbar.stale)
                this._stopCatchingUp = this.touches.whenIdle(CATCH_UP_MS, () => this.scene || this.taskbar.stale && this.taskbar.rebuild());
        });
        return scene;
    }

    // We have been turned on (which also happens when the screen is unlocked), or something has
    // failed: no animation, just the state that is right.
    _start(tablet) {
        this._settle(tablet);
        attempt(
            () => tablet ? this.windows.enter() : this.windows.leave(),
            () => tablet && this.pairs.place(),
            () => this.windows.settle(),
            // After unlocking, all of it is known: it is there in the first frame that can be seen, without an entrance.
            () => this.strip.remembered && this.status.appear(),
            () => this.strip.remembered && this.minis.appear(),
            () => this.status.reveal(),
            () => this.minis.reveal());
    }

    // Puts everything into the state for tablet or laptop mode, at once.
    _settle(tablet) {
        if (tablet === this._settled)
            return;
        this._settled = tablet;
        if (tablet) {
            try {
                this.taskbar.take();
                this.strip.show();
                attempt(() => this.minis.show());       // it works without them as well
                this.status.show();
                this.dock.enter();
                this.board.enter();
            } catch (e) {
                this._settle(false);        // better all of GNOME's way than half of ours
                throw e;
            }
        } else {
            attempt(
                () => this.chooser?.close({now: true}),
                () => this.board?.leave(),
                () => this.dock?.leave(),
                () => this.status?.hide(),
                () => this.minis?.hide(),
                () => this.strip?.hide(),
                () => this.taskbar?.give());
            Main.layoutManager._updateRegions();
        }
    }

    /** The device has been folded or unfolded. */
    sync() {
        const {tablet} = this;
        if (this._destroyed || tablet === this._settled)
            return;
        this._change(tablet).catch(e => {
            console.error('tablet-ux: mode:', e);
            if (!this._destroyed)
                this._start(this.tablet);
        });
    }

    async _change(tablet) {
        // at the end of tablet mode mutter turns the panel back itself, as soon as we return
        const turn = tablet || this.override.tablet !== null ? this.display.turn ?? 0 : 0;
        // with something else over the windows, there is only a plain change of the picture
        const plain = this.board.raised || this.dock.lifted > 0 || Main.overview.visible;
        const finish = () => tablet ? this.strip.match() : this.windows.settle();
        const scene = this.open(options => plain ? new Scene({...options, finish}) : new Grow({
            ...options, finish, into: tablet, bar: this.taskbar.height, strip: STRIP_HEIGHT, host: this,
        }));
        const ready = await scene.prepare(async () => {
            this._settle(tablet);
            return tablet ? this.windows.enter() : this.windows.leave();
        }, turn);
        if (ready)
            scene.play();
        await scene.finished;
        if (this._destroyed)
            return;
        this.windows.settle();      // if the scene could not
        this.status.reveal();
        this.minis.reveal();
        this.sync();                // it may have been folded back meanwhile
        this.rotation.settle();
    }

    // Mutter turns the panel in tablet mode only. In laptop mode it has to be left alone: it lets go of the
    // sensor once it has read it, and with its handlers blocked it never would.
    _own() {
        this.display.own(this.tablet && this.display.alone);
    }

    _onMonitors() {
        this.chooser.close({later: true});
        this._own();
        this.windows.place();
        if (this._settled)
            this.pairs.place();
        this.strip.place();
        this.minis.place();
        this.status.place();
        this.board.refresh();
        this.dock.refresh();
        this.display.refresh().then(() => {
            if (!this._destroyed)
                this.rotation.settle();
        }).catch(e => this._destroyed || console.error('tablet-ux: display:', e));
    }
}

export default class TabletUX extends Extension {
    enable() {
        this._host = new Host(this._settings());
    }

    disable() {
        this._host?.destroy();
        this._host = null;
    }

    // The settings are a comfort, not a need: with a schema that is missing, broken or from an
    // older version, the extension works all the same.
    _settings() {
        try {
            const settings = this.getSettings();
            if (!settings.settings_schema.has_key('scrub-after-hold'))
                throw new Error('the schema is from another version');
            return settings;
        } catch (e) {
            console.warn(`tablet-ux: no settings, the defaults hold: ${e.message}`);
            return null;
        }
    }
}
