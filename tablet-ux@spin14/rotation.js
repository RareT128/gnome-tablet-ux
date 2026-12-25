// Turns the screen with the hand: the new picture is prepared as soon as a turn seems to be
// coming, so when it is certain there is nothing left to wait for.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {Intent} from './intent.js';
import {fetch} from './picture.js';

const LOOK_AGAIN_MS = 20;
const HANDLED = 30;             // degrees per second: the device is in somebody's hands
const REST_MS = 2000;

export class Rotation {
    /** host: {tablet, display, motion, scene, open()}, see extension.js */
    constructor(host) {
        this._host = host;
        this._intent = new Intent();
        this._settings = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.peripherals.touchscreen'});
        this._settings.connectObject('changed::orientation-lock', () => this.look(), this);
    }

    destroy() {
        this._settings.disconnectObject(this);
        [this._timer, this._resting].filter(id => id).forEach(id => GLib.source_remove(id));
        this._timer = this._resting = 0;
        this._host = null;
    }

    /** The display is turned differently now, whoever did it. */
    settle() {
        if (this._turning || !this._host)
            return;
        this._intent.settle(this._host.display.turn ?? 0);
        this.look();
    }

    /** To be called with every movement and whenever the rules change. */
    look() {
        if (!this._host)
            return;
        const {tablet, display, motion, scene} = this._host;
        if (Math.abs(motion.now.speed) > HANDLED)
            fetch();
        const free = tablet && display.alone && !this._settings.get_boolean('orientation-lock');
        const word = free ? this._intent.read(motion.now, GLib.get_monotonic_time() / 1000) : null;
        if (this._turning) {
            if (word?.commit)
                this._turning(true);
            else if (word?.cancel || !free)
                this._turning(false);
        } else if (!scene && !this._resting && display.alone && display.turn !== null && !(tablet && display.asking)) {
            // a laptop has only one upright side
            const turn = tablet ? word?.prepare : 0;
            if (turn !== undefined && turn !== display.turn)
                this._go(turn, !tablet || !!word.commit).catch(e => console.error('tablet-ux: rotation:', e));
        }
        if (free && this._intent.restless && !this._timer) {
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOOK_AGAIN_MS, () => {
                this._timer = 0;
                this.look();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    async _go(turn, certain) {
        const {display, motion} = this._host;
        const from = display.turn;
        const decision = new Promise(resolve => (this._turning = resolve));
        if (certain)
            this._turning(true);
        const apply = async to => {
            if (!await display.apply(to))
                throw new Error(`the screen could not be turned to ${to}`);
        };
        let scene;
        try {
            scene = this._host.open();
            const ready = scene.prepare(() => apply(turn), turn);
            const go = await Promise.race([decision, scene.finished]);
            if (await ready && !scene.dropped) {
                if (go)
                    scene.play(Math.abs(motion.now.speed));
                else
                    await scene.back(() => apply(from));
            }
            await scene.finished;
        } catch (e) {
            this._rest();
            if (!scene && await decision)
                await apply(turn);      // there is no picture to show, but it has to be turned
            throw e;
        } finally {
            this._turning = null;
            this.settle();
        }
    }

    // Never fight for the display: when something went wrong, leave it alone for a while.
    _rest() {
        if (!this._host || this._resting)
            return;
        this._resting = GLib.timeout_add(GLib.PRIORITY_DEFAULT, REST_MS, () => {
            this._resting = 0;
            this.look();
            return GLib.SOURCE_REMOVE;
        });
    }
}
