// Finds carets in what the screen shows.
import GLib from 'gi://GLib';

import {look} from './picture.js';

const CALM = 12;                // colours that differ less than this are the same,
const CLEAR = 40;               // and those that differ more can be told apart
const BESIDE = 3;               // pixels; a caret is thinner than that
const ENDS = 5;                 // pixels that are looked at beyond its ends

const HALF = 0.5;               // the size of pictures that are compared: two pixels make one,
const GRID = 8;                 // px; always the same two, if areas start at a multiple of this
const FAINT = 16;               // the least difference of a caret that has come or gone, that small
const [SHORTEST, TALLEST] = [12, 80];           // px
const [EVERY_MS, MOST_MS] = [170, 800];         // carets blink: there for 600 ms, and gone as long

const differ = (p, q) => p === q ? 0 : Math.max(Math.abs((p & 255) - (q & 255)),
    Math.abs((p >> 8 & 255) - (q >> 8 & 255)), Math.abs((p >> 16 & 255) - (q >> 16 & 255)));

/** Looks for a caret of about this height, near y, at this moment: {x, y, height}, or null. */
export async function findUpright(y, height, reach) {
    const {stage} = global, top = Math.max(0, Math.floor(y - reach - height));
    const bottom = Math.min(stage.height, Math.ceil(y + reach + height));
    const picture = await look({y: top, width: stage.width, height: bottom - top}), {scale} = picture;
    const found = upright(picture, height / scale);
    return found && {x: found.x * scale, y: top + found.y * scale, height: found.height * scale};
}

/**
 * Watches an area until a caret has come and gone, or the other way round: {x, y, height}, or null.
 * Whatever does not return, like a scroll bar, is something else. isOver(): it is of no use any more.
 */
export async function findBlinking(area, isOver) {
    const x = snap(area.x), width = snap(area.width);
    const see = (from, to) => look({x, y: from, width, height: to - from}, HALF);
    const [top, bottom] = [snap(area.y), snap(area.y + area.height)];
    const first = await see(top, bottom), {scale} = first;
    const found = await waitFor(async () =>
        changed(first, await see(top, bottom), SHORTEST / scale, TALLEST / scale), isOver);
    if (!found)
        return null;
    const [y, height] = [top + found.y * scale, found.height * scale];
    const [from, to] = [snap(y), snap(y + height + GRID)];
    const back = await waitFor(async () => isSame(first, await see(from, to), found, (from - top) / scale), isOver);
    return back && {x: x + found.x * scale, y, height};
}

const snap = px => Math.floor(px / GRID) * GRID;

async function waitFor(what, isOver) {
    for (let waited = 0; waited < MOST_MS && !isOver(); waited += EVERY_MS) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, EVERY_MS, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
        // eslint-disable-next-line no-await-in-loop
        const result = !isOver() && await what();
        if (result)
            return result;
    }
    return null;
}

/** The first thin line of about this height that stands free, in pixels. */
export function upright({dots, line, w, h}, height) {
    const [least, most] = [height * 0.8, height * 1.15];
    for (let x = BESIDE; x < w - BESIDE; x++) {
        for (let from = 0, y = 1; y <= h; y++) {
            const at = y * line + x;
            if (y < h && differ(dots[at], dots[at - line]) < CALM)
                continue;
            const size = y - from;
            if (from > 0 && y < h && size >= least && size <= most && isCaret(dots, line, w, h, x, from, y))
                return {x, y: from, height: size};
            from = y;
        }
    }
    return null;
}

// There may be a letter right beside it, but on one side only.
function isCaret(dots, line, w, h, x, from, to) {
    const color = dots[from * line + x], size = to - from;
    let left = 0, right = 0;
    for (let y = from; y < to; y++) {
        left += differ(color, dots[y * line + x - BESIDE]) > CLEAR;
        right += differ(color, dots[y * line + x + BESIDE]) > CLEAR;
    }
    if (Math.max(left, right) < size * 0.9 || Math.min(left, right) < size * 0.35)
        return false;
    // the side of a frame with round corners goes on at both ends
    const goesOn = y0 => {
        for (let y = Math.max(0, y0); y < Math.min(h, y0 + ENDS); y++) {
            for (let i = Math.max(0, x - ENDS); i < Math.min(w, x + ENDS); i++) {
                if (differ(color, dots[y * line + i]) < CLEAR)
                    return true;
            }
        }
        return false;
    };
    return !(goesOn(from - ENDS) && goesOn(to));
}

/** Something thin and upright that only one of two pictures shows, in pixels. */
export function changed(a, b, least, most) {
    const runs = Array.from({length: a.w}, () => []);       // of changed pixels, down every column
    for (let y = 0; y < a.h; y++) {
        for (let x = 0, i = y * a.line, j = y * b.line; x < a.w; x++, i++, j++) {
            if (a.dots[i] === b.dots[j] || differ(a.dots[i], b.dots[j]) < FAINT)
                continue;
            const last = runs[x].at(-1);
            if (last?.to === y)
                last.to++;
            else
                runs[x].push({from: y, to: y + 1});
        }
    }
    const touches = (x, {from, to}) => !!runs[x]?.some(r => r.from <= to && r.to >= from);
    for (let x = 0; x < a.w; x++) {
        for (const run of runs[x]) {
            const height = run.to - run.from;
            // a line may lie between two pixels
            const wide = touches(x + 1, run) ? 2 : 1;
            if (height >= least && height <= most && !touches(x - 1, run) && !touches(x + wide, run))
                return {x, y: run.from, height};
        }
    }
    return null;
}

// Do some rows of the picture, from `skipped` on, look there as they did in the whole one?
function isSame(whole, rows, {x, y, height}, skipped) {
    for (let i = y; i < y + height; i++) {
        for (let j = Math.max(0, x - 1); j < Math.min(whole.w, x + 3); j++) {
            if (differ(whole.dots[i * whole.line + j], rows.dots[(i - skipped) * rows.line + j]) >= FAINT)
                return false;
        }
    }
    return true;
}
