// How the device is being held, as told by the spin14-sensors service: up to 100 times a second
// while it moves. Without the service GNOME's own orientation is used, which is slower and only
// knows the four sides.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

Gio._promisify(Gio.SocketClient.prototype, 'connect_async');

const SOCKET = '/run/spin14-sensors/motion.sock';       // for tests, SPIN14_SOCKET names another one
const RETRY_S = 3;
const SIDES = {
    [Meta.Orientation.NORMAL]: 0,
    [Meta.Orientation.LEFT_UP]: 1,
    [Meta.Orientation.BOTTOM_UP]: 2,
    [Meta.Orientation.RIGHT_UP]: 3,
};

// Not promisified: the shell may have done that already, with the finish that returns bytes.
function readLine(stream, cancellable) {
    return new Promise((resolve, reject) => {
        stream.read_line_async(GLib.PRIORITY_HIGH, cancellable, (_, result) => {
            try {
                resolve(stream.read_line_finish_utf8(result)[0]);
            } catch (e) {
                reject(e);
            }
        });
    });
}

export class Motion {
    /** onMotion() is called whenever `now` has changed. */
    constructor(onMotion) {
        this._path = GLib.getenv('SPIN14_SOCKET') ?? SOCKET;
        this._cancellable = new Gio.Cancellable();
        this._om = global.backend.get_orientation_manager();
        this._om.connectObject('orientation-changed', () => this._onSide(), this);
        // {angle, upright, back, speed}: degrees of the screen from its normal position, gravity
        // along and out of the screen in g, degrees per second; angle is null if unknown
        this.now = null;
        this._onSide();
        this._onMotion = onMotion;      // not before: whoever listens is still being set up
        this._listen().catch(e => {
            if (!this._cancellable.is_cancelled())
                console.error('tablet-ux: motion:', e);
        });
    }

    destroy() {
        this._om.disconnectObject(this);
        this._cancellable.cancel();
        if (this._retry)
            GLib.source_remove(this._retry);
        this._onMotion = null;
    }

    /** The side mutter would choose, 0..3 as in its monitor transforms. */
    get side() {
        return SIDES[this._om.get_orientation()] ?? null;
    }

    _onSide() {
        if (this.live)
            return;
        const {side} = this;
        this.now = {angle: side === null ? null : side * 90, upright: 1, back: 0, speed: 0};
        this._onMotion?.();
    }

    async _listen() {
        while (!this._cancellable.is_cancelled()) {
            try {
                const socket = await new Gio.SocketClient().connect_async(
                    Gio.UnixSocketAddress.new(this._path), this._cancellable);
                const lines = new Gio.DataInputStream({base_stream: socket.get_input_stream()});
                for (;;) {
                    const line = await readLine(lines, this._cancellable);
                    if (line === null)
                        break;
                    this._onLine(line);
                }
            } catch (e) {
                if (this._cancellable.is_cancelled())
                    return;
                if (this.live || !(e instanceof GLib.Error))
                    console.warn('tablet-ux: lost the sensor service:', e.message);
            }
            if (this.live) {
                this.live = false;
                this._onSide();
            }
            await new Promise(resolve => {
                this._retry = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, RETRY_S, () => {
                    this._retry = 0;
                    resolve();
                    return GLib.SOURCE_REMOVE;
                });
            });
        }
    }

    // <tablet> <angle> <upright> <back> <speed> <hinge> <time>, see spin14-sensors/src/server.rs
    _onLine(line) {
        const [, angle, upright, back, speed] = line.split(' ').map(Number);
        if (![angle, upright, back, speed].every(Number.isFinite))
            return;
        if (!this.live)
            console.log('tablet-ux: listening to the sensor service');
        this.live = true;
        this.now = {angle, upright, back, speed};
        this._onMotion?.();
    }
}
