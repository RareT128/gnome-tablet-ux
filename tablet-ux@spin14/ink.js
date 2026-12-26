// The ink of what is drawn at the lower edge of the screen: the negative of what lies behind it, at every pixel. Where
// light gives way to dark behind a digit, the digit itself turns from black to white, right there.
//
//   layer.add_effect(this._ink = new Ink());     everything in the layer is drawn in white, and is cut off at its edges
//   ink.set({columns, edge, bar});               what lies behind has moved; may be called as often as one likes
//   ink.set({columns, edge, bar}, ms);           it has become something else, and the ink with it, in so many ms (0: at once)
//
// columns: [[x0, x1, light], …], px of the layer, the later ones over the others; light: 0..1, see light();
// edge: y from which on the taskbar lies behind, or null; bar: the light of that, if it is not the usual one.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {clamp, lerp} from './scene.js';

export const FADE_MS = 200;
export const TURN = 0.461;             // the grey on which white can be read as well as black, 4.6 : 1
const CLEAR = [0.25, 0.85];     // up to here and from here on the ink need not be at its strongest
const [WHITE, BLACK] = [0.9, 0.8];      // how strong it is there
const SOFT = 1.5;               // px to either side of a border
const MOST = 32;                // steps the shader can take
const FAR = 99999;

/** The grey that is as light to the eye as this colour, [r, g, b] up to 255. */
export const light = ([r, g, b]) =>
    (0.2126 * (r / 255) ** 2.2 + 0.7152 * (g / 255) ** 2.2 + 0.0722 * (b / 255) ** 2.2) ** (1 / 2.2);

const BAR = light([34, 34, 38]);        // GROUND in taskbar.js

// [how much white, how much of anything]. It is either white or black: an ink that got darker bit by bit as the ground gets
// lighter would be just as grey as the ground somewhere on the way, however steep. Soft are only its borders, and its changes.
const on = l => {
    if (l >= TURN)
        return [0, lerp(1, BLACK, clamp((l - TURN) / (CLEAR[1] - TURN), 0, 1))];
    const strong = lerp(WHITE, 1, clamp((l - CLEAR[0]) / (TURN - CLEAR[0]), 0, 1));
    return [strong, strong];
};

// The ink along the edge as steps, [x, white, alpha]: each by so much more than what is to the left of it.
function steps(columns) {
    const found = [], borders = [...new Set(columns.flatMap(([x0, x1]) => [x0, x1]))].sort((a, b) => a - b);
    let white = 0, alpha = 0;
    for (const x of borders) {
        const top = columns.findLast(([x0, x1]) => x0 <= x && x < x1);
        if (!top)
            continue;               // nothing is there, or the end
        const [w, a] = on(top[2]);
        if (w !== white || a !== alpha)
            found.push([found.length ? x : -FAR, w - white, a - alpha]);
        [white, alpha] = [w, a];
    }
    return found;
}

const share = (all, t) => all.map(([x, white, alpha]) => [x, white * t, alpha * t]);

// The same with as few steps as possible, or they would pile up when one change follows on the other.
function gather(all) {
    const at = new Map();
    for (const [x, white, alpha] of all) {
        const [w, a] = at.get(x) ?? [0, 0];
        at.set(x, [w + white, a + alpha]);
    }
    return [...at].map(([x, [w, a]]) => [x, w, a]).filter(([, w, a]) => Math.abs(w) + Math.abs(a) > 0.004);
}

export const Ink = GObject.registerClass(
class TabletUXInk extends Clutter.ShaderEffect {
    _init(params) {
        super._init(params);
        Object.assign(this, {_to: steps([[0, FAR, 0]]), _edge: null, _bar: BAR});       // as on something dark, until it is told
    }

    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, `
            uniform vec4 steps[${MOST}];
            uniform vec2 origin, extent, soft, bar;
            uniform float count, edge;
        `, `
            vec2 at = origin + cogl_tex_coord_in[0].xy * extent, ink = vec2(0.0);
            for (int i = 0; i < ${MOST}; i++) {
                if (float(i) >= count)
                    break;
                ink += steps[i].yz * smoothstep(-soft.x, soft.x, at.x - steps[i].x);
            }
            ink = mix(ink, bar, smoothstep(-soft.y, soft.y, at.y - edge));
            // halfway between the two nothing must shine through: then it can be read on either side of the border
            float white = ink.x / max(ink.y, 0.01), alpha = mix(ink.y, 1.0, 4.0 * white * (1.0 - white));
            cogl_color_out = vec4(vec3(white * alpha), alpha) * cogl_color_out.a;
        `);
    }

    set({columns, edge = null, bar = BAR}, ms) {
        const known = columns === this._columns, to = known ? this._to : steps(columns), same = known || String(to) === String(this._to);
        const actor = this.get_actor();
        this._columns = columns;
        if (same && edge === this._edge && bar === this._bar && ms !== 0)
            return;
        actor.clip_to_allocation = true;        // so that its picture always has the same size
        if (!same && ms > 0 && actor.mapped && St.Settings.get().enable_animations)
            this._fade(actor, ms);
        else if (ms !== undefined)
            this._stop();
        Object.assign(this, {_to: to, _edge: edge, _bar: bar});
        this.queue_repaint();
    }

    // From what can be seen now, which may be halfway to somewhere else.
    _fade(actor, ms) {
        const from = gather(this._now);
        this._stop();
        this._from = from;
        const timeline = this._timeline = new Clutter.Timeline({actor, duration: ms, progress_mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD});
        timeline.connect('new-frame', () => this.queue_repaint());
        timeline.connect('completed', () => this._stop());
        timeline.start();
    }

    _stop() {
        this._timeline?.stop();
        this._timeline = this._from = null;
    }

    get _now() {
        const t = this._timeline?.get_progress() ?? 1;
        return t < 1 ? [...share(this._from, 1 - t), ...share(this._to, t)] : this._to;
    }

    vfunc_paint_target(node, context) {
        const actor = this.get_actor(), size = actor.get_size(), seen = actor.get_transformed_size();
        const now = this._now.slice(0, MOST);
        // Clutter has rounded the picture up, and put a margin around it
        const last = size.map(v => Math.ceil(v + 0.75)), extent = size.map(v => Math.round(v) + 3);
        this.set_uniform_float('origin', 2, last.map((v, i) => v - extent[i]));
        this.set_uniform_float('extent', 2, extent);
        this.set_uniform_float('soft', 2, size.map((v, i) => SOFT * v / (seen[i] || 1)));     // the mark may have no width
        this.set_uniform_float('bar', 2, on(this._bar));
        this.set_uniform_float('edge', 1, [this._edge ?? FAR]);
        this.set_uniform_float('count', 1, [now.length]);
        now.forEach(([x, white, alpha], i) => this.set_uniform_float(`steps[${i}]`, 4, [x, white, alpha, 0]));
        super.vfunc_paint_target(node, context);
    }
});
