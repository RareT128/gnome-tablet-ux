// Pictures of the screen, and drawing pieces of them wherever they are needed.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {fetchPool, Picture} from './match.js';

Gio._promisify(Shell.Screenshot, 'composite_to_stream');
Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_async', 'new_from_stream_finish');

const SMALL = 0.5;              // half the size is enough to compare two pictures
const LAP = 0.7;                // pieces overlap by this much, or cracks would show between them
const BEYOND = 480;             // px; the edges of a picture go on for so long when it turns
const TINY = 0.02;
const FETCH_MS = 10000;
const FETCH_BOARD_MS = 45000;
const KEEP_S = 10;              // so long after the last picture the textures are kept for the next one,
const MOST = 8;                 // and no more of them than two scenes need

// A picture of a screen of 1920×1200 takes 9 MB of the graphics chip's memory, and gjs only gives back what nobody needs
// any more when it collects its garbage: after some changes of the screen in a row that was half a gigabyte. So the
// textures are used again.
const spare = [];               // {texture, framebuffer, w, h}
let keeping = 0;

/** A texture to paint into; give() it back as soon as it is not shown any more. */
export function take(w, h) {
    const at = spare.findIndex(canvas => canvas.w === w && canvas.h === h);
    if (at >= 0)
        return spare.splice(at, 1)[0];
    const texture = Cogl.Texture2D.new_with_size(global.stage.context.get_backend().get_cogl_context(), w, h);
    const framebuffer = Cogl.Offscreen.new_with_texture(texture);
    framebuffer.allocate();
    return {texture, framebuffer, w, h};
}

export function give(canvas) {
    if (!canvas || spare.includes(canvas))
        return;
    spare.push(canvas);
    spare.splice(0, spare.length - MOST);
    if (keeping)
        GLib.source_remove(keeping);
    keeping = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, KEEP_S, () => {
        keeping = 0;
        spare.length = 0;
        return GLib.SOURCE_REMOVE;
    });
}

let pictured = null;            // the area a picture is being taken of, at this very moment

/**
 * For the parent of something with many pieces, like the keyboard: it is left out where it cannot be seen. The screen
 * itself knows what there is to be seen, but for a picture everything is painted, wherever it is: with the keyboard that
 * lies ready below the edge that was four times the work, and it made the graphics chip hang now and then.
 */
export const Elsewhere = GObject.registerClass(
class TabletUXElsewhere extends Clutter.Effect {
    vfunc_paint_node(node, context, flags) {
        const {width, height} = global.stage, area = pictured ?? {x: 0, y: 0, width, height};
        if (this.actor.get_children().some(child => child.mapped && meets(child, area)))
            super.vfunc_paint_node(node, context, flags);
    }
});

function meets(actor, area) {
    const {origin: {x, y}, size: {width, height}} = actor.get_transformed_extents();
    return x < area.x + area.width && area.x < x + width && y < area.y + area.height && area.y < y + height;
}

/** What an area of the stage shows now, as a canvas of take(). */
export function paint(area, scale) {
    const canvas = take(Math.max(1, Math.round(area.width * scale)), Math.max(1, Math.round(area.height * scale))), {stage} = global;
    layOut();
    pictured = area;
    try {
        stage.paint_to_framebuffer(canvas.framebuffer, area, scale, stage.get_color_state(), Clutter.PaintFlag.NO_CURSORS | Clutter.PaintFlag.CLEAR);
    } finally {
        pictured = null;
    }
    return canvas;
}

let fetchedAt = 0, boardAt = 0;

/**
 * When memory is short, everything that is on the screen is swapped out after a minute of rest, and getting
 * it back takes several frames. So this is to be called at the first sign of life, while nothing moves yet:
 * painting it once, however small, is enough. The keyboard is put into sight for that, but less often: it is never the first to move.
 */
export function fetch() {
    const t = GLib.get_monotonic_time() / 1000, {width, height} = global.stage, {keyboardBox: board} = Main.layoutManager;
    if (t - fetchedAt < FETCH_MS)
        return;
    fetchedAt = t;
    if (t - boardAt > FETCH_BOARD_MS && board.mapped && !Main.keyboard.visible) {
        boardAt = t;
        board.translation_y = -board.height;
    }
    try {
        give(paint(new Mtk.Rectangle({x: 0, y: 0, width, height}), TINY));
    } finally {
        board.translation_y = 0;
    }
    fetchPool();
}

/** What an area of the screen shows now: a promise of a match.js Picture. share: 1 for all the pixels there are. */
export function look(area, share = 1) {
    const rect = new Mtk.Rectangle({x: 0, y: 0, ...area});
    return readOnce(paint(rect, global.stage.get_capture_final_size(rect)[3] * share), rect.width);
}

/**
 * Takes a picture of the actor (or of the whole stage), of the given area.
 * Returns {canvas, width, height, small}: `canvas` is ready at once, and to be given back; `small` is a promise of a
 * match.js Picture and `scale` the size of its pixels. Reading pixels back is done by a worker.
 */
export function photograph(actor, {x = 0, y = 0, width, height}) {
    const area = new Mtk.Rectangle({x, y, width, height}), {stage} = global;
    let canvas = null, small;
    if (actor === stage) {
        const [, , , full] = stage.get_capture_final_size(area);
        canvas = paint(area, full);
        small = readOnce(paint(area, SMALL), width);
    } else {
        layOut();
        small = read(actor.paint_to_content(area).get_texture(), width);
    }
    small.catch(() => {});      // whoever needs it will see the error
    return {canvas, width, height, small};
}

// The pixels are copied before read() returns, only what is made of them takes longer.
function readOnce(canvas, width) {
    const picture = read(canvas.texture, width);
    give(canvas);
    return picture;
}

// What has changed gets its place before the next frame, and a picture is taken before that: a window with a new size would
// be painted with its new content drawn out to the old one, and what is new altogether has no place yet: its own is at infinity.
// Asking for the place of anything that waits for one lays out all that waits.
function layOut() {
    const {uiGroup} = Main.layoutManager;
    uiGroup.queue_relayout();
    uiGroup.get_allocation_box();
}

async function read(texture, width) {
    const [w, h] = [texture.get_width(), texture.get_height()];
    const memory = Gio.MemoryOutputStream.new_resizable();
    await Shell.Screenshot.composite_to_stream(texture, 0, 0, w, h, 1, null, 0, 0, 1, memory);
    memory.close(null);
    const stream = Gio.MemoryInputStream.new_from_bytes(memory.steal_as_bytes());
    let pixbuf = await GdkPixbuf.Pixbuf.new_from_stream_async(stream, null);
    if (!pixbuf.has_alpha)
        pixbuf = pixbuf.add_alpha(false, 0, 0, 0);
    const picture = new Picture(pixbuf.get_pixels(), pixbuf.rowstride, w, h);
    picture.scale = width / w;
    return picture;
}

/** Draws pieces of one picture. */
export const Pieces = GObject.registerClass(
class TabletUXPieces extends Clutter.Actor {
    setPicture({canvas, width, height}) {
        this._texture = canvas.texture;
        this._u = 1 / width;
        this._v = 1 / height;
        this.pieces = [];           // [x1, y1, x2, y2, u1, v1, u2, v2, …] in pixels, see layout()
        this.dx = this.dy = 0;
    }

    /** Pieces overlap a bit: for a picture with nothing behind it. */
    set lap(on) {
        this._lap = on ? LAP : 0;
    }

    /** The whole picture, in one piece. */
    whole() {
        this.pieces = [0, 0, 1 / this._u, 1 / this._v, 0, 0, 1 / this._u, 1 / this._v];
    }

    /** Lets pieces that fill [w, h] go on past its edges, for the corners of a turning sheet. */
    surround(w, h) {
        const {pieces: p} = this, far = BEYOND, u = 1 / this._u - 0.5, v = 1 / this._v - 0.5;
        for (let i = 0, n = p.length; i < n; i += 8) {
            const [x1, y1, x2, y2, u1, v1, u2, v2] = [p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5], p[i + 6], p[i + 7]];
            if (x1 < 0.01)
                p.push(-far, y1, 0, y2, 0.5, v1, 0.5, v2);
            if (x2 > w - 0.01)
                p.push(w, y1, w + far, y2, u, v1, u, v2);
            if (y1 < 0.01)
                p.push(x1, -far, x2, 0, u1, 0.5, u2, 0.5);
            if (y2 > h - 0.01)
                p.push(x1, h, x2, h + far, u1, v, u2, v);
        }
        p.push(-far, -far, 0, 0, 0.5, 0.5, 0.5, 0.5, w, -far, w + far, 0, u, 0.5, u, 0.5,
            -far, h, 0, h + far, 0.5, v, 0.5, v, w, h, w + far, h + far, u, v, u, v);
    }

    vfunc_paint_node(root) {
        if (!this._texture || !this.pieces.length)
            return;
        const color = new Cogl.Color();
        color.init_from_4f(1, 1, 1, this.get_paint_opacity() / 255);
        const node = Clutter.TextureNode.new(this._texture, color,
            Clutter.ScalingFilter.LINEAR, Clutter.ScalingFilter.LINEAR);
        const {pieces: p, dx, dy, _u: u, _v: v, _lap: lap = 0} = this;
        const box = this._box ??= new Clutter.ActorBox();
        const add = node.add_texture_rectangle;     // looking it up every time takes longer than the call
        for (let i = 0; i < p.length; i += 8) {
            const [x1, y1, x2, y2, u1, v1, u2, v2] = [p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5], p[i + 6], p[i + 7]];
            if (!(x2 > x1 && y2 > y1))
                continue;           // nothing to be seen, and the chip would be told to look at infinity
            box.x1 = dx + x1;
            box.y1 = dy + y1;
            box.x2 = dx + x2 + lap;
            box.y2 = dy + y2 + lap;
            add.call(node, box, u1 * u, v1 * v,
                (u2 + (u2 - u1) / (x2 - x1) * lap) * u, (v2 + (v2 - v1) / (y2 - y1) * lap) * v);
        }
        root.add_child(node);
    }
});
