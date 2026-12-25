// The built-in panel: who turns it and how.
//
// Mutter turns the panel by itself as soon as the accelerometer reports a new side. To prepare a
// turn before it is seen, we have to be the ones who do it: mutter's two handlers on its
// orientation manager are blocked, and the panel is turned through org.gnome.Mutter.DisplayConfig,
// with a temporary configuration like mutter's own. With other monitors attached everything is
// left to mutter.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Gio.DBusConnection.prototype, 'call');

const STATE = '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})';
const TEMPORARY = 1;
const TAKEN_BACK_MS = 1500;     // mutter does it up to a second after GNOME has stopped asking

export class Display {
    constructor() {
        const om = this._om = global.backend.get_orientation_manager();
        this._cancellable = new Gio.Cancellable();
        // found before anybody else in this extension connects to the same signals
        this._handlers = ['orientation-changed', 'sensor-active']
            .map(signalId => GObject.signal_handler_find(om, {signalId})).filter(id => id);
        if (this._handlers.length !== 2)
            console.warn('tablet-ux: mutter turns the screen in an unknown way', this._handlers);
        /** Quarter turns counter-clockwise, 0..3; null if unknown. */
        this.turn = null;
        this._question = null;
        this._askedAt = -Infinity;      // when it was last seen, ms
        global.backend.get_monitor_manager().connectObject('confirm-display-change', () => {
            this._question = Main.layoutManager.modalDialogGroup.get_last_child();
            this._question?.connectObject('destroy', () => {
                this._question = null;
                this._askedAt = GLib.get_monotonic_time() / 1000;
            }, this);
        }, this);
    }

    destroy() {
        this._cancellable.cancel();
        global.backend.get_monitor_manager().disconnectObject(this);
        this._question?.disconnectObject(this);
        this.own(false);
    }

    /**
     * GNOME asks whether new settings of the display are to be kept, and mutter takes them back if
     * they are not. It forgets about that as soon as we change anything: there would be no way back.
     */
    get asking() {
        return !!this._question || GLib.get_monotonic_time() / 1000 - this._askedAt < TAKEN_BACK_MS;
    }

    /** One monitor only, so it is ours to turn. */
    get alone() {
        return Main.layoutManager.monitors.length === 1;
    }

    own(own) {
        if (own === !!this._owned)
            return;
        this._owned = own;
        const act = own ? GObject.signal_handler_block : GObject.signal_handler_unblock;
        this._handlers.forEach(id => act(this._om, id));
    }

    async refresh() {
        const state = await this._state();
        this.turn = state.panel?.transform ?? null;
        if (!state.panel)
            this.own(false);        // we could not turn it, so mutter has to
        return state;
    }

    /** Resolves after the monitors have been changed: is the panel turned like that now? */
    async apply(turn) {
        const {serial, monitors, logical, panel, props} = await this.refresh();
        if (!panel || logical.length !== 1 || panel.transform === turn)
            return this.turn === turn;
        const outputs = panel.connectors.map(name => {
            const {mode, props: of} = monitors.get(name);
            const keep = ['color-mode', 'rgb-range'].filter(key => of[key]).map(key => [key, of[key]]);
            return [name, mode, Object.fromEntries(keep)];
        });
        const extra = {};
        if (props['supports-changing-layout-mode']?.unpack() && props['layout-mode'])
            extra['layout-mode'] = props['layout-mode'];
        await this._call('ApplyMonitorsConfig', new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
            [serial, TEMPORARY, [[panel.x, panel.y, panel.scale, turn, panel.primary, outputs]], extra]));
        await this.refresh();
        return this.turn === turn;
    }

    async _state() {
        const reply = await this._call('GetCurrentState', null, STATE);
        const [serial, physical, logical, props] = reply.deepUnpack();
        const monitors = new Map(physical.map(([[name], modes, of]) => [name, {
            mode: modes.find(m => m[6]['is-current']?.unpack())?.[0],
            builtin: !!of['is-builtin']?.unpack(),
            props: of,
        }]));
        const all = logical.map(([x, y, scale, transform, primary, specs]) =>
            ({x, y, scale, transform, primary, connectors: specs.map(([name]) => name)}));
        const panel = all.find(l => l.connectors.some(name => monitors.get(name)?.builtin)) ??
            (GLib.getenv('SPIN14_LAB') ? all[0] : null);    // for tests: a virtual monitor is not built in
        return {serial, monitors, logical: all, panel, props};
    }

    _call(method, params, type = null) {
        return Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', method, params, type && new GLib.VariantType(type),
            Gio.DBusCallFlags.NONE, -1, this._cancellable);
    }
}
