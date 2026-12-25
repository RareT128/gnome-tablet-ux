// Reads the hands: when a turn of the screen is coming, when it is certain, when it was nothing.
// Nothing here depends on GNOME, so it can be run and tested on its own.
//
// Angles are in degrees from the upright position of the screen as it is now, times in milliseconds.

const COMING = {from: 25, ahead: 0.2, reach: 55};   // beyond `from`, and in so many seconds it will be beyond `reach`
const CERTAIN = {from: 40, ahead: 0.1, reach: 65, speed: 40};
const TURNED = 55;              // so far, and there is no doubt either, however slow it was
const TURNED_MS = 40;
const UPSIDE_DOWN = 135;        // so far, and half a turn is needed
const NOTHING = 20;             // back here, and it was nothing
const PATIENCE_MS = 600;        // how long a prepared turn waits for a decision
const UPRIGHT = 0.34;           // g along the screen; lying flatter than 20° it has no upright side
const FACE_DOWN = -0.5;         // g out of the screen
const PICKED_UP_MS = 150;       // the first angle after lying flat means nothing yet

const wrap = d => ((d + 540) % 360 + 360) % 360 - 180;

export class Intent {
    constructor() {
        this.settle(0);
    }

    /** The screen has been turned: this quarter turn (0..3) is upright now. */
    settle(turn) {
        this._turn = turn;
        this._aim = null;           // the turn we have announced
        this._turnedAt = null;
        this._declined = false;
    }

    /** Something depends on time alone: read again soon, even if the device does not move. */
    get restless() {
        return this._aim !== null || this._turnedAt !== null || this._fresh;
    }

    /**
     * Returns null, or {prepare: turn} as long as a turn is coming, with commit: true once it is
     * certain, or {cancel: true} when it was nothing.
     */
    read({angle, upright, back, speed}, t) {
        if (angle === null || upright < UPRIGHT || back < FACE_DOWN) {
            this._knownAt = this._turnedAt = null;
            this._fresh = false;
            return this._impatient(t);
        }
        this._knownAt ??= t;
        this._fresh = t - this._knownAt < PICKED_UP_MS;
        if (this._fresh)
            return this._impatient(t);

        const d = wrap(angle - this._turn * 90), far = Math.abs(d), side = Math.sign(d);
        const on = Math.max(0, speed * side);       // turning further, degrees per second
        this._turnedAt = far >= TURNED ? this._turnedAt ?? t : null;
        const reaches = ({from, ahead, reach}) => far >= from && far + on * ahead >= reach;
        const certain = (this._turnedAt !== null && t - this._turnedAt >= TURNED_MS) ||
            (on >= CERTAIN.speed && reaches(CERTAIN));

        if (this._aim !== null) {
            if (side !== this._side && far > NOTHING)
                return this._cancel();
            if (certain)
                return {prepare: this._aim, commit: true};
            if (far < NOTHING && on < CERTAIN.speed)
                return this._cancel();
            return this._impatient(t);
        }
        if (far < COMING.from)
            this._declined = false;
        if (!certain && (this._declined || !on || !reaches(COMING)))
            return null;
        this._aim = (this._turn + side * (far > UPSIDE_DOWN ? 2 : 1) + 4) % 4;
        this._side = side;
        this._aimedAt = t;
        return certain ? {prepare: this._aim, commit: true} : {prepare: this._aim};
    }

    _impatient(t) {
        if (this._aim === null)
            return null;
        return t - this._aimedAt > PATIENCE_MS ? this._cancel() : {prepare: this._aim};
    }

    _cancel() {
        this._aim = null;
        this._declined = true;      // do not announce the same thing again until it is taken back
        return {cancel: true};
    }
}
