// Finds the same blocks in two pictures of one screen, before and after a change of its layout.
//
// Interfaces are blocks on calm ground, so the picture is cut along calm runs, into rows and columns
// by turns, and the pieces of both pictures are paired in order. The result is a list of cells that
// tile both pictures. Each knows its place in the old one (a) and in the new one (b):
//   * the same block: moves without being scaled;
//   * calm ground between blocks: is stretched in its middle, which cannot be seen;
//   * content that has really changed: keeps its scale and is cropped or revealed, so letters are
//     never squeezed. Cross-fading the two pictures does the rest.
// Nothing here depends on GNOME, so it can be run and tested on its own.

const TOLERANCE = 7;            // colour difference that counts as an edge
const DRIFT = 3;                // where it is calm, also compare this many pixels back: soft shadows
const ROW_GAP = 3;              // calm rows / columns that separate blocks, in pixels of the picture
const COLUMN_GAP = 10;
const NARROW_GAP = 7;           // a second try: what is 10 in one picture may be 9 in the other
const SOLID = 100;              // an icon or a button up to this size is one thing, however calm it is inside
const SAME_SIZE = 1.5;
const SAME_INK = 0.8;           // the smaller of two inks has to be at least this share of the larger
const LOOK = 4;                 // blocks are looked at in so many spots across and down,
const SPOT = 6;                 // so many pixels wide each
const SAME_LOOK = 22;           // how much the colours of two spots may differ, on average
const NEAR = 8;                 // so close to a border there should be some ground
const MAX_SPOTS = 1200;         // of a large region
const UNLIKE = 0.16;            // the share of them that may be different in the same content
const MAX_DEPTH = 6;
const MAX_ROWS = 40;            // of content that only one of the pictures has
const BUDGET_MS = 40;           // an endlessly detailed picture is not worth waiting for
const MOST_COLUMNS = 3;         // of an app: a list, a chat, …; more of them are something else
const LINE = 3;                 // px; so thin it is a line between two columns

const pool = [];                // big arrays are reused: allocating them would call the collector

/** Their memory may have been swapped out since the last time. */
export const fetchPool = () => pool.forEach(array => array.fill(0));

// Largest difference of two pixels in any of their colours; most pixels equal their neighbour.
const differ = (p, q) => p === q ? 0 : Math.max(Math.abs((p & 255) - (q & 255)),
    Math.abs((p >> 8 & 255) - (q >> 8 & 255)), Math.abs((p >> 16 & 255) - (q >> 16 & 255)));

/** A picture (RGBA) that can be looked into. */
export class Picture {
    constructor(px, stride, w, h) {
        Object.assign(this, {w, h});
        this.dots = new Uint32Array(px.buffer, px.byteOffset, px.byteLength >> 2);
        this.line = stride >> 2;
        this.cuts = new Map();
    }

    /** Its edges as two integral images, so any rectangle can be asked about at once. */
    measure() {
        const {w, h, dots, line} = this, up = DRIFT * line;
        const size = (w + 1) * (h + 1);
        const take = () => {
            const i = pool.findIndex(a => a.length === size);
            return i >= 0 ? pool.splice(i, 1)[0].fill(0) : new Uint32Array(size);
        };
        const V = this.V = take(), H = this.H = take();
        const calmV = new Uint8Array(w);        // pixels since the last hard edge
        for (let y = 0; y < h; y++) {
            let sumV = 0, sumH = 0, calmH = 0;
            let i = y * line, o = (y + 1) * (w + 1) + 1;
            for (let x = 0; x < w; x++, i++, o++) {
                const dot = dots[i];
                if (y > 0) {
                    let d = differ(dot, dots[i - line]);
                    if (d > TOLERANCE)
                        calmV[x] = 0;
                    else if (calmV[x] < DRIFT)
                        calmV[x]++;
                    if (calmV[x] === DRIFT)
                        d = differ(dot, dots[i - up]);
                    if (d > TOLERANCE)
                        sumV++;
                }
                if (x > 0) {
                    let d = differ(dot, dots[i - 1]);
                    if (d > TOLERANCE)
                        calmH = 0;
                    else if (calmH < DRIFT)
                        calmH++;
                    if (calmH === DRIFT)
                        d = differ(dot, dots[i - DRIFT]);
                    if (d > TOLERANCE)
                        sumH++;
                }
                V[o] = V[o - w - 1] + sumV;
                H[o] = H[o - w - 1] + sumH;
            }
        }
    }

    /** The colour that most of it has, as [r, g, b]; null if there is none yet. */
    common() {
        const {dots, line, w, h} = this, votes = new Map();
        let best = 0;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const dot = dots[y * line + x], n = (votes.get(dot) ?? 0) + 1;
                votes.set(dot, n);
                if (n > (votes.get(best) ?? 0))
                    best = dot;
            }
        }
        return best >>> 24 === 255 ? [best & 255, best >> 8 & 255, best >> 16 & 255] : null;
    }

    /**
     * The columns of its first row, [[x0, x1, [r, g, b]], …] in screen pixels: they are at least
     * `least` wide and have one colour each, and a thin line between two of them is there too. If
     * there are none, or many, it is all one column, in the most common colour; null if there is
     * none either.
     */
    columns(least) {
        const {dots, w, scale} = this, wide = [];
        for (let x = 1, from = 0; x <= w; x++) {
            if (x < w && dots[x] === dots[from])
                continue;
            if ((x - from) * scale >= least && dots[from] >>> 24 === 255) {
                const last = wide.at(-1);
                if (last && dots[last.from] === dots[from] && (from - last.to) * scale > LINE)
                    last.to = x;        // something small lies on it
                else
                    wide.push({from, to: x});
            }
            from = x;
        }
        if (!wide.length || wide.length > MOST_COLUMNS) {
            const color = this.common();
            return color && [[0, w * scale, color]];
        }
        const columns = [];
        const add = (from, to, dot) =>
            columns.push([from * scale, to * scale, [dot & 255, dot >> 8 & 255, dot >> 16 & 255]]);
        wide.forEach(({from, to}, i) => {
            const next = wide[i + 1]?.from ?? to, line = (next - to) * scale <= LINE;
            const before = i ? columns.at(-1)[1] / scale : 0;
            add(before, i + 1 === wide.length ? w : line ? to : to + next >> 1, dots[from]);
            for (let x = to; line && x < next; x++)
                add(x, x + 1, dots[x]);
        });
        return columns;
    }

    /** Rounded corners show what is behind the window: paints them over with what is next to them. */
    square([x0, y0, x1, y1], radius) {
        const {dots, line} = this;
        for (let j = 0; j < radius; j++) {
            const inset = Math.ceil(radius - Math.sqrt(radius ** 2 - (radius - j) ** 2)) + 1;
            for (const y of [y0 + j, y1 - 1 - j]) {
                const l = y * line + x0, r = y * line + x1;
                dots.fill(dots[l + inset], l, l + inset);
                dots.fill(dots[r - 1 - inset], r - inset, r);
            }
        }
    }

    /** The average colour of a rectangle, packed like a pixel. */
    mean(x0, y0, x1, y1) {
        let r = 0, g = 0, b = 0;
        for (let y = y0; y < y1; y++) {
            for (let i = y * this.line + x0, end = i + x1 - x0; i < end; i++) {
                const dot = this.dots[i];
                r += dot & 255;
                g += dot >> 8 & 255;
                b += dot >> 16 & 255;
            }
        }
        const n = Math.max(1, (x1 - x0) * (y1 - y0));
        return r / n | g / n << 8 | b / n << 16;
    }

    /** What a rectangle looks like from afar: the colours of some spots of it. */
    look(x0, y0, x1, y1) {
        const w = Math.min(SPOT, x1 - x0), h = Math.min(SPOT, y1 - y0), spots = [];
        for (let j = 0; j < LOOK; j++) {
            const y = Math.round(y0 + (y1 - y0 - h) * j / (LOOK - 1));
            for (let i = 0; i < LOOK; i++) {
                const x = Math.round(x0 + (x1 - x0 - w) * i / (LOOK - 1));
                spots.push(this.mean(x, y, x + w, y + h));
            }
        }
        return spots;
    }

    release() {
        if (this.V)
            pool.push(this.V, this.H);
        this.V = this.H = this.dots = null;
        this.cuts.clear();
    }

    _sum(S, x0, y0, x1, y1) {
        const w = this.w + 1;
        return S[y1 * w + x1] - S[y0 * w + x1] - S[y1 * w + x0] + S[y0 * w + x0];
    }

    /** How much there is to see in a rectangle. */
    ink(x0, y0, x1, y1) {
        return this._sum(this.V, x0, y0, x1, y1) + this._sum(this.H, x0, y0, x1, y1);
    }

    /**
     * Pieces of a rectangle along one axis: calm runs (gap) and what lies between them.
     * A border, where two calm runs of different colour meet or a line crosses the whole
     * rectangle, becomes a piece of its own, as thick as the line or empty. Calm at the very
     * beginning or end is a gap however short it is.
     */
    cut(r, axis, minGap, lines = false) {
        const key = `${r} ${axis} ${minGap} ${lines}`;     // the same is asked about again and again
        let pieces = this.cuts.get(key);
        if (!pieces) {
            pieces = this._cut(r, axis, minGap, lines);
            this.cuts.set(key, pieces = axis === 1 && minGap === ROW_GAP ? this._join(r, pieces) : pieces);
        }
        return pieces;
    }

    // Rows are not cut through an icon. If its top went one way and its bottom another one, as
    // they may among many that look the same, it would be torn.
    _join(r, pieces) {
        const out = [];
        for (let i = 0, end; i < pieces.length; i = end + 1) {
            const {a, b, gap} = pieces[i];
            end = i;
            while (!gap && end + 2 < pieces.length && this._goesOn(r, a, pieces[end + 1]))
                end += 2;
            if (pieces[end].b - a > SOLID)
                end = i;
            out.push(end === i ? pieces[i] : {a, b: pieces[end].b, gap: false});
        }
        return out;
    }

    // Is there something small in the rows from `top` on whose two sides go on through a calm strip?
    _goesOn([x0, , x1], top, {a, b, gap}) {
        const sides = gap ? this.cut([x0, a, x1, b], 0, 1).filter(p => !p.gap) : [];
        return sides.some((side, i) => {
            const from = sides[i - 1]?.b, to = side.a;
            if (!i || to - from < SPOT || to - from > SOLID)
                return false;
            for (let x = from; x < to; x++) {
                if (!this._sum(this.V, x, top, x + 1, a))
                    return false;           // nothing above it there: this is the ground between two things
            }
            return true;
        });
    }

    _cut([x0, y0, x1, y1], axis, minGap, lines) {
        const rows = axis === 1;
        const from = rows ? y0 : x0, to = rows ? y1 : x1;
        const whole = (rows ? x1 - x0 : y1 - y0) * 0.92;
        const pieces = [];
        let start = from, border = null;
        for (let e = from + 1; e <= to; e++) {
            const edge = e === to ? 1 : rows ? this._sum(this.V, x0, e, x1, e + 1) : this._sum(this.H, e, y0, e + 1, y1);
            if (edge === 0)
                continue;
            const across = lines && e < to && edge >= whole;
            if (across && border && e - border.a <= 2) {
                start = border.b = e;
                continue;
            }
            const gap = e - start >= minGap || start === from || e === to;
            const last = pieces[pieces.length - 1];
            if (last?.gap && gap)
                pieces.push({a: start, b: start, gap: false});
            if (e > start) {
                if (last && last !== border && !last.gap && !gap)
                    last.b = e;
                else
                    pieces.push({a: start, b: e, gap});
            }
            border = across ? {a: e, b: e, gap: false, border: true} : null;
            if (border)
                pieces.push(border);
            start = e;
        }
        return pieces;
    }

    /** The calm row (axis 1) or column nearest to the border `at` of a rectangle. */
    near(r, axis, at) {
        const [x0, y0, x1, y1] = r;
        const calm = v => axis === 1 ? v >= 0 && v + 2 <= this.h && !this._sum(this.V, x0, v, x1, v + 2)
            : v >= 0 && v + 2 <= this.w && !this._sum(this.H, v, y0, v + 2, y1);
        for (let d = 0; d < NEAR; d++) {
            const v = calm(at - 2 - d) ? at - 2 - d : calm(at + d) ? at + d : null;
            if (v !== null)
                return v + 0.5;
        }
        return at;
    }

    /** The same colour from end to end, not only calm (a shadow or a gradient is calm as well). */
    flat([x0, y0, x1, y1]) {
        const at = (u, v) => this.dots[Math.min(y1 - 1, Math.floor(y0 + (y1 - y0) * v)) * this.line + Math.min(x1 - 1, Math.floor(x0 + (x1 - x0) * u))];
        const middle = at(0.5, 0.5), places = [0, 0.5, 1];
        return places.every(u => places.every(v => differ(at(u, v), middle) <= 1));
    }
}

// Best pairing in order: maximises the total of score(a, b) over pairs, never crossing.
function align(A, B, score) {
    const n = A.length, m = B.length;
    const best = new Float64Array((n + 1) * (m + 1)), own = new Float64Array(n * m);
    const at = (i, j) => i * (m + 1) + j;
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            const s = own[i * m + j] = score(A[i], B[j]);
            best[at(i, j)] = Math.max(best[at(i + 1, j)], best[at(i, j + 1)], s > 0 ? s + best[at(i + 1, j + 1)] : 0);
        }
    }
    const pairs = [];
    for (let i = 0, j = 0; i < n && j < m;) {
        const s = own[i * m + j];
        if (s > 0 && best[at(i, j)] === s + best[at(i + 1, j + 1)])
            pairs.push([A[i++], B[j++]]);
        else if (best[at(i + 1, j)] >= best[at(i, j + 1)])
            i++;
        else
            j++;
    }
    return {pairs, total: best[0]};
}

const ratio = (a, b) => a === b ? 1 : Math.min(a, b) / Math.max(a, b);
const content = pieces => pieces.filter(p => !p.gap);

// Layouts hold things by the left, by the right, by the middle or in proportion. A block that keeps
// none of these has only happened to look the same (an icon in a grid that has flowed anew).
const LOOSE = 14;
const LOOSE_BORDER = 60;
function anchored(p, q, ra, rb) {
    const wa = ra[2] - ra[0], wb = rb[2] - rb[0];
    const la = p.a - ra[0], lb = q.a - rb[0], ea = ra[2] - p.b, eb = rb[2] - q.b;
    return Math.abs(la - lb) <= LOOSE || Math.abs(ea - eb) <= LOOSE ||
        Math.abs((la - ea) - (lb - eb)) <= LOOSE * 2 ||
        Math.abs((la - ea) / wa - (lb - eb) / wb) * wb <= LOOSE;
}

// A line, with its soft shadow or without: how much of that is seen depends on the pixels it falls on.
const thin = (s, t) => Math.max(s.b - s.a, t.b - t.a) <= 5;
const sameWidth = (s, t) => Math.abs((s.b - s.a) - (t.b - t.a)) <= (thin(s, t) ? 3 : SAME_SIZE);

// As much to see in both does not mean that it is the same.
function alike(s, t) {
    const p = s.look(), q = t.look();
    let sum = 0;
    for (let i = 0; i < p.length; i++)
        sum += differ(p[i], q[i]);
    return sum <= SAME_LOOK * p.length;
}

class Matcher {
    constructor(a, b) {
        this.a = a;
        this.b = b;
        this.deadline = Date.now() + BUDGET_MS;
    }

    // ---------- one row of blocks ----------
    // Blocks of a row of the picture; an empty row (a border) is looked at with its surroundings.
    _blocks(pic, r, row, gap = COLUMN_GAP) {
        row.blocks ??= {};
        if (!row.blocks[gap]) {
            const thin = row.b - row.a < 1 ? 1 : 0;
            const y0 = Math.max(0, row.a - thin), y1 = Math.min(pic.h, row.b + thin);
            const blocks = row.blocks[gap] = content(pic.cut([r[0], y0, r[2], y1], 0, gap));
            row.ink = 0;
            for (const s of blocks) {
                row.ink += s.ink = 1 + pic.ink(Math.max(0, s.a - 1), y0, Math.min(pic.w, s.b + 1), y1);
                s.look = () => (s.looks ??= pic.look(s.a, y0, s.b, y1));
            }
        }
        return row.blocks[gap];
    }

    _alignRow(ra, rb, p, q) {
        const tried = [COLUMN_GAP, NARROW_GAP].map(gap => {
            const [A, B] = [this._blocks(this.a, ra, p, gap), this._blocks(this.b, rb, q, gap)];
            return align(A, B, (s, t) =>
                sameWidth(s, t) && ratio(s.ink, t.ink) >= (thin(s, t) ? SAME_INK / 2 : SAME_INK) &&
                anchored(s, t, ra, rb) && alike(s, t) ? Math.min(s.ink, t.ink) : 0);
        });
        return tried[1].total > tried[0].total * 1.05 ? tried[1] : tried[0];
    }

    _sameRow(ra, rb, p, q) {
        if (Math.abs((p.b - p.a) - (q.b - q.a)) > SAME_SIZE)
            return 0;
        this._blocks(this.a, ra, p);
        this._blocks(this.b, rb, q);
        const most = Math.max(p.ink, q.ink);
        if (!most || Math.min(p.ink, q.ink) < most * 0.4)
            return 0;
        const {total} = this._alignRow(ra, rb, p, q);
        return total >= most * 0.55 ? total * total / most : 0;
    }

    // ---------- a rectangle of both pictures ----------
    /** Returns {score, cells}: cells tile ra in the old and rb in the new picture. */
    solve(ra, rb, axis = null, depth = MAX_DEPTH) {
        const ia = this.a.ink(...ra), ib = this.b.ink(...rb);
        const changed = {score: 0, cells: [{a: ra, b: rb, changed: true}]};
        if (!ia || !ib || depth <= 0 || Date.now() > this.deadline)
            return changed;
        const tries = (axis === null ? [1, 0] : [axis]).map(k => k === 1 ? this._rows(ra, rb, depth) : this._columns(ra, rb, depth));
        // a sidebar is a sidebar from top to bottom, even if its rows could be paired one by one
        const best = tries.reduce((x, y) => y.score > x.score * (y.split ? 0.85 : 1.05) ? y : x);
        return best.score > 0 ? best : changed;
    }

    /** pairs: of rows, if they are known already. */
    _rows(ra, rb, depth, gap = ROW_GAP, pairs = null) {
        const A = content(this.a.cut(ra, 1, gap)), B = content(this.b.cut(rb, 1, gap));
        pairs ??= align(A, B, (p, q) => this._sameRow(ra, rb, p, q)).pairs;
        const cells = [];
        let score = 0, ya = ra[1], yb = rb[1];
        const between = (a1, b1) => {
            if (a1 <= ya && b1 <= yb)
                return;
            const sa = [ra[0], ya, ra[2], a1], sb = [rb[0], yb, rb[2], b1];
            // ground between two rows has its own left and right: the sides of a card, a sidebar
            let s = this._calmRows(sa, sb) ?? this.solve(sa, sb, 0, depth - 1);
            // the space between two lines of text is on the verge of being a gap: look closer
            if (s.score === 0 && gap > 2 && s.cells[0].changed)
                s = this._closer(sa, sb, depth) ?? s;
            cells.push(...s.cells);
            score += s.score;
        };
        for (const [p, q] of pairs) {
            // the same height on both sides, or the block would be scaled by a pixel
            const end = Math.min(q.a + (p.b - p.a), rb[3]);
            between(p.a, q.a);
            if (p.b > p.a) {
                const {pairs: blocks, total} = this._alignRow(ra, rb, p, q);
                cells.push(...this._row(ra, rb, p.a, p.b, q.a, end, blocks));
                score += total;
            } else {
                score += 1;
            }
            ya = p.b;
            yb = end;
        }
        between(ra[3], rb[3]);
        return {score: pairs.length ? score : 0, cells};
    }

    _closer(sa, sb, depth) {
        if (!this.a.ink(...sa) || !this.b.ink(...sb))
            return null;
        const s = this._rows(sa, sb, depth - 1, 2);
        return s.score > 0 ? s : null;
    }

    // One row of cells given its paired blocks.
    _row(ra, rb, a0, a1, b0, b1, blocks, calm = false) {
        const cells = [];
        let xa = ra[0], xb = rb[0];
        const between = (ea, eb) => {
            if (ea > xa || eb > xb)
                cells.push({a: [xa, a0, ea, a1], b: [xb, b0, eb, b1], changed: !calm});
        };
        for (const [s, t] of blocks) {
            const end = Math.min(t.a + (s.b - s.a), rb[2]);
            between(s.a, t.a);
            if (s.b > s.a)
                cells.push({a: [s.a, a0, s.b, a1], b: [t.a, b0, end, b1], same: !calm});
            xa = s.b;
            xb = end;
        }
        between(ra[2], rb[2]);
        return cells;
    }

    // Both strips are the same in every row: only their left and right matter.
    _calmRows(sa, sb) {
        const calm = (pic, r) => {
            const pieces = pic.cut(r, 1, ROW_GAP);
            return r[3] - r[1] < 2 || (pieces.length === 1 && pieces[0].gap);
        };
        if (!calm(this.a, sa) || !calm(this.b, sb))
            return null;
        const p = {a: sa[1], b: sa[3]}, q = {a: sb[1], b: sb[3]};
        const {pairs} = align(this._blocks(this.a, sa, p), this._blocks(this.b, sb, q),
            (s, t) => sameWidth(s, t) && anchored(s, t, sa, sb) && alike(s, t) ? 1 : 0);
        return {score: 0, cells: this._row(sa, sb, sa[1], sa[3], sb[1], sb[3], pairs, true)};
    }

    _columns(ra, rb, depth) {
        const A = content(this.a.cut(ra, 0, COLUMN_GAP, true)), B = content(this.b.cut(rb, 0, COLUMN_GAP, true));
        const solved = new Map();
        const inner = (p, q) => {
            const key = `${p.a},${q.a},${p.b},${q.b}`;
            if (!solved.has(key))
                solved.set(key, this.solve([p.a, ra[1], p.b, ra[3]], [q.a, rb[1], q.b, rb[3]], 1, depth - 1));
            return solved.get(key);
        };
        const {pairs} = align(A, B, (p, q) => {
            const wa = p.b - p.a, wb = q.b - q.a;
            if (p.border && q.border) {     // the edge of a sidebar, which may be resized as well
                const share = (pic, x, r) => pic.ink(x, r[1], x + 1, r[3]) / (r[3] - r[1]);
                const moved = Math.min(Math.abs((p.a - ra[0]) - (q.a - rb[0])), Math.abs((ra[2] - p.a) - (rb[2] - q.a)));
                return moved <= LOOSE_BORDER && ratio(share(this.a, p.a, ra), share(this.b, q.a, rb)) > 0.6 ? 1 : 0;
            }
            return Math.abs(wa - wb) <= SAME_SIZE && anchored(p, q, ra, rb) ? inner(p, q).score : 0;
        });
        const cells = [];
        let score = 0, split = false, xa = ra[0], xb = rb[0];
        const between = (ea, eb) => {
            if (ea <= xa && eb <= xb)
                return;
            const s = this.solve([xa, ra[1], ea, ra[3]], [xb, rb[1], eb, rb[3]], 1, depth - 1);
            cells.push(...s.cells);
            score += s.score;
        };
        for (const [p, q] of pairs) {
            between(p.a, q.a);
            if (p.border && q.border) {
                cells.push({a: [p.a, ra[1], p.b, ra[3]], b: [q.a, rb[1], q.b, rb[3]], same: true});
                score += 1;
                split = true;
            } else {
                const s = inner(p, q);
                cells.push(...s.cells);
                score += s.score;
            }
            xa = p.b;
            xb = q.b;
        }
        between(ra[2], rb[2]);
        return {score: pairs.length ? score : 0, cells, split};
    }

    // ---------- content that is not the same ----------
    // Where the content of a rectangle begins and ends along an axis; null if there is none.
    _extent(pic, r, axis) {
        if (r[2] <= r[0] || r[3] <= r[1])
            return null;
        const inside = content(pic.cut(r, axis, 2)).filter(p => p.b > p.a);
        return inside.length ? [inside[0].a, inside[inside.length - 1].b] : null;
    }

    // Where the new picture shows the ground behind its content: a calm column, a calm row
    // (null if the content reaches both sides) and a spot that will do for everything else.
    _ground(b, X, Y) {
        const [column, row] = [X, Y].map(cuts => {
            for (const [, , from, to] of cuts.length === 3 ? [cuts[2], cuts[0]] : []) {
                if (to - from >= 2)
                    return (from + to) / 2;
            }
            return null;
        });
        const spot = [b[0] + 1, b[1] + 1];
        for (const axis of [0, 1]) {
            const calm = this.b.cut(b, axis, 3).filter(p => p.gap).sort((p, q) => (q.b - q.a) - (p.b - p.a))[0];
            if (calm)
                spot[axis] = (calm.a + calm.b) / 2;
        }
        return [column, row, ...spot];
    }

    // Content that only one of the pictures (k) has moves with what it is lined up with: `edges` are
    // the left and right edges of the paired blocks, [in the old, in the new picture, height, side].
    // Returns how far from its place it would be in the other picture; r and room are the regions.
    _lineUp(from, to, k, r, room, edges) {
        const votes = new Map();
        let best = null;
        for (const e of edges) {
            const off = Math.abs(e[k] - (e[3] ? to : from));
            if (off > 6 || e[1 - k] < room[0] || e[1 - k] > room[2])
                continue;
            const shift = e[1 - k] - e[k], sum = (votes.get(shift) ?? 0) + e[2] / (1 + off) * (e[3] ? 1 : 1.5);
            votes.set(shift, sum);
            if (best === null || sum > votes.get(best))
                best = shift;
        }
        if (best !== null)
            return best;
        const left = from - r[0], right = r[2] - to, wide = (r[2] - r[0]) * 0.1;
        return left > wide && right < left / 4 ? room[2] - r[2]
            : left > wide && Math.abs(left - right) <= 6 ? (room[0] + room[2] - r[0] - r[2]) / 2 : room[0] - r[0];
    }

    // Content that only picture k has: its rows keep their distances, but the blocks in them stay in
    // line with what they belong to. It is attached to one end of the room and appears from under
    // the other one, or goes there.
    _alone(a, b, k, edges, hold = null) {
        const pic = [this.a, this.b][k], r = [a, b][k], room = [a, b][1 - k];
        const pieces = pic.cut(r, 1, ROW_GAP).filter(p => p.b > p.a), rows = content(pieces);
        if (!rows.length || rows.length > MAX_ROWS)
            return null;
        if (!hold) {                // where the usual distance is kept, it goes on
            const gaps = rows.slice(1).map((p, i) => p.a - rows[i].b).sort((p, q) => p - q), usual = gaps[gaps.length >> 1];
            const kept = gap => Math.abs(gap - usual) <= 1;
            hold = !kept(rows[0].a - r[1]) && kept(r[3] - rows.at(-1).b) ? 'end' : 'start';
        }
        const calm = pieces.filter(p => p.gap).sort((p, q) => (q.b - q.a) - (p.b - p.a))[0];
        return {
            a, b, k, hold,
            rows: pieces.map(row => [row.a, row.b, ...this._blocks(pic, r, row)
                .map(s => [s.a, s.b, this._lineUp(s.a, s.b, k, r, room, edges)])]),
            calm: calm ? (calm.a + calm.b) / 2 : r[1] + DOT,
        };
    }

    // How much of what there is to see in two rectangles is not the same, 0..1. If one is wider,
    // the left halves are compared from the left and the right ones from the right.
    // Returns `none` if there is nothing to see.
    _unlike(p, q, none) {
        const w = Math.min(p[2] - p[0], q[2] - q[0]), h = Math.min(p[3] - p[1], q[3] - q[1]);
        const size = Math.min(8, h), skip = Math.max(1, Math.round(Math.sqrt(w * h / 64 / MAX_SPOTS)));
        let all = 0, bad = 0;
        for (let y = 0, row = 0; y + size <= h; y += size, row++) {
            // if it is large, not all spots of a row are looked at, but other ones in the next row
            for (let x = row % (skip * skip) * 8; x + 8 <= w; x += skip * skip * 8) {
                const [s, t] = [p, q].map(r => {
                    const x0 = x < w / 2 ? r[0] + x : r[2] - w + x;
                    return [x0, r[1] + y, x0 + 8, r[1] + y + size];
                });
                if (!this.a.ink(...s) && !this.b.ink(...t))
                    continue;
                all++;
                if (differ(this.a.mean(...s), this.b.mean(...t)) > SAME_LOOK)
                    bad++;
            }
        }
        return all ? bad / all : none;
    }

    // As many rows of the same heights, with other content, but there is something in them that has
    // not changed (the sides of a card, an icon): pairs of rows, or null.
    _likeRows(a, b) {
        const [A, B] = [this.a.cut(a, 1, ROW_GAP), this.b.cut(b, 1, ROW_GAP)].map(pieces => content(pieces).filter(p => p.b > p.a));
        if (A.length !== B.length || A.some((p, i) => Math.abs((p.b - p.a) - (B[i].b - B[i].a)) > 2))
            return null;
        return A.some((p, i) => this._alignRow(a, b, p, B[i]).total > 0) ? A.map((p, i) => [p, B[i]]) : null;
    }

    // A list of another height shows the same at one of its ends and more of it at the other one.
    // Returns the end where it is the same, if any: up to the very line where the shorter one is cut
    // off, or it is only a text that has got more lines.
    _scrolled(a, b) {
        const h = Math.min(a[3] - a[1], b[3] - b[1]), last = Math.min(8, h);
        if (h < 6 || Math.abs((a[3] - a[1]) - (b[3] - b[1])) <= 2)
            return null;
        const part = {
            start: [([x0, y0, x1]) => [x0, y0, x1, y0 + h], ([x0, y0, x1]) => [x0, y0 + h - last, x1, y0 + h]],
            end: [([x0, , x1, y1]) => [x0, y1 - h, x1, y1], ([x0, , x1, y1]) => [x0, y1 - h, x1, y1 - h + last]],
        };
        const [start, end] = ['start', 'end'].map(side => {
            const [whole, line] = part[side];
            return Math.max(this._unlike(whole(a), whole(b), 1), this._unlike(line(a), line(b), 0));
        });
        // any page of text looks a bit like any other one, that is not enough
        return Math.min(start, end) > UNLIKE ? null : end < start - UNLIKE / 4 ? 'end' : 'start';
    }

    // The ground around the content is stretched, the content itself keeps its scale and is held
    // by the side that stays put.
    resolve({a, b}, edges, depth = 2) {
        const ia = this.a.ink(...a), ib = this.b.ink(...b);
        const alone = ia <= ib * 0.1 ? 1 : ib <= ia * 0.1 ? 0 : null;   // a stray scrollbar is no content
        const only = alone === null ? null : this._alone(a, b, alone, edges);
        if (only)
            return [only];
        const again = cells => cells.flatMap(c => c.changed ? this.resolve(c, edges, depth - 1) : [c]);
        const rows = alone === null && depth > 0 ? this._likeRows(a, b) : null;
        if (rows)
            return again(this._rows(a, b, 1, ROW_GAP, rows).cells);
        const end = alone === null && depth > 0 ? this._scrolled(a, b) : null;
        if (end) {
            const h = Math.min(a[3] - a[1], b[3] - b[1]);
            const upper = r => [r[0], r[1], r[2], end === 'start' ? r[1] + h : r[3] - h];
            const lower = r => [r[0], end === 'start' ? r[1] + h : r[3] - h, r[2], r[3]];
            const [common, rest] = end === 'start' ? [upper, lower] : [lower, upper];
            const cells = again(this.solve(common(a), common(b)).cells);
            const more = {a: rest(a), b: rest(b)};
            cells[end === 'start' ? 'push' : 'unshift'](this._alone(more.a, more.b, b[3] - b[1] > h ? 1 : 0, edges, end) ?? more);
            return cells;
        }
        const axes = [0, 1].map(axis => {
            const end = axis + 2;
            const p = alone === 1 ? null : this._extent(this.a, a, axis);
            const q = alone === 0 ? null : this._extent(this.b, b, axis);
            const has = [!!p, !!q];
            if (!p || !q)
                return {cuts: [[a[axis], a[end], b[axis], b[end]]], main: 0, hold: 'start', has};
            const s = [p[0] - a[axis], q[0] - b[axis]], e = [a[end] - p[1], b[end] - q[1]];
            const wide = Math.max(s[0] / (a[end] - a[axis]), s[1] / (b[end] - b[axis])) > 0.2;
            // is this side in line with the same side of other blocks, in both pictures?
            const lined = i => axis === 0 && edges.some(e => e[3] === i && Math.abs(e[0] - p[i]) <= 1 && Math.abs(e[1] - q[i]) <= 1);
            const hold = lined(0) ? 'start' : lined(1) ? 'end'
                : Math.abs(s[0] - e[0]) + Math.abs(s[1] - e[1]) <= 6 && Math.abs(s[0] - s[1]) > 3 && ratio(p[1] - p[0], q[1] - q[0]) > 0.6 ? 'middle'
                : wide && Math.abs(e[0] - e[1]) <= 3 && Math.abs(s[0] - s[1]) > 3 ? 'end' : 'start';
            return {cuts: [[a[axis], p[0], b[axis], q[0]], [p[0], p[1], q[0], q[1]], [p[1], a[end], q[1], b[end]]], main: 1, hold, has};
        });
        const [X, Y] = axes, cells = [];
        const has = [X.has[0] && Y.has[0], X.has[1] && Y.has[1]];
        for (const [j, [ay0, ay1, by0, by1]] of Y.cuts.entries()) {
            for (const [i, [ax0, ax1, bx0, bx1]] of X.cuts.entries()) {
                if ((ax1 <= ax0 && bx1 <= bx0) || (ay1 <= ay0 && by1 <= by0))
                    continue;
                const cell = {a: [ax0, ay0, ax1, ay1], b: [bx0, by0, bx1, by1]};
                if (i === X.main && j === Y.main && (has[0] || has[1])) {
                    cell.has = has;
                    cell.ground = has[1] ? this._ground(b, X.cuts, Y.cuts) : null;
                    cell.hold = [X.hold, Y.hold];
                    const w = [ax1 - ax0, bx1 - bx0], h = [ay1 - ay0, by1 - by0];
                    // a picture that has only been resized
                    if (has[0] && has[1] && Math.min(...w, ...h) >= 40 && ratio(w[0], w[1]) < 0.95 && Math.abs(w[0] / h[0] / (w[1] / h[1]) - 1) < 0.03)
                        cell.hold = ['scale', 'scale'];
                }
                cells.push(cell);
            }
        }
        return cells;
    }
}

// Neighbours that move as one are drawn as one: along `axis` nothing is stretched, across it
// they go from the same place to the same place.
function glue(cells, axis) {
    const to = axis + 2, l = 1 - axis, r = l + 2;
    const waiting = new Map(), out = [];
    const key = ({a, b}, end) => `${a[l]} ${a[r]} ${b[l]} ${b[r]} ${a[end]} ${b[end]}`;
    for (const c of cells.toSorted((p, q) => p.a[axis] - q.a[axis] || p.b[axis] - q.b[axis])) {
        const {a, b} = c;
        if (c.hold || a[to] <= a[axis] || a[to] - a[axis] !== b[to] - b[axis]) {
            out.push(c);
            continue;
        }
        const at = key(c, axis);
        let whole = waiting.get(at);
        if (whole) {
            waiting.delete(at);
            whole.a[to] = a[to];
            whole.b[to] = b[to];
            whole.same &&= c.same;
            whole.order = Math.min(whole.order, c.order);
            whole.plain = [0, 1].map(k => whole.plain?.[k] && c.plain?.[k]);
        } else {
            whole = {...c, a: [...a], b: [...b]};
            out.push(whole);
        }
        waiting.set(key(whole, to), whole);
    }
    return out;
}

/**
 * Pairs rectangles of two pictures ([ra, rb] each), in pixels of the pictures; one of them is
 * `scale` screen pixels. Returns the cells in screen pixels and the share of the content that was
 * recognised.
 */
export function match(a, b, scale, regions = [[[0, 0, a.w, a.h], [0, 0, b.w, b.h]]]) {
    a.measure();
    b.measure();
    const matcher = new Matcher(a, b);
    let cells = [];
    let score = 0, ink = 1;
    for (const [ra, rb] of regions) {
        const s = matcher.solve(ra, rb);
        const edges = s.cells.filter(c => c.same).flatMap(({a: p, b: q}) => [0, 1].map(i => [p[i * 2], q[i * 2], p[3] - p[1], i]));
        for (const c of s.cells)
            cells.push(...(c.changed ? matcher.resolve(c, edges) : [c]));
        score += s.score;
        ink += Math.min(a.ink(...ra), b.ink(...rb));
    }
    for (const c of cells) {
        if ((!c.hold || c.rows) && !c.same)
            c.plain = [a.flat(c.a), b.flat(c.b)];
    }
    for (const c of cells) {        // where the new picture has nothing, it shows the ground next to it
        const [x0, y0, x1, y1] = c.b;
        if (x0 >= x1 || y0 >= y1)
            c.near = [x0 >= x1 ? b.near(c.b, 0, x0) : 0, y0 >= y1 ? b.near(c.b, 1, y0) : 0];
    }
    cells.forEach((c, i) => (c.order = i));     // the borders of drawn cells rely on it
    cells = glue(glue(cells, 1), 0).sort((p, q) => p.order - q.order);
    for (const c of cells) {
        c.a = c.a.map(v => v * scale);
        c.b = c.b.map(v => v * scale);
        c.ground = c.ground?.map(v => v === null ? null : v * scale);
        c.rows = c.rows?.map(([t, f, ...blocks]) => [t * scale, f * scale, ...blocks.map(block => block.map(v => v * scale))]);
        c.calm *= scale;
        c.near = c.near?.map(v => v * scale);
    }
    return {cells, share: score / ink};
}

// ---------- drawing ----------

const INSET = 3;                // ground is sampled this far from its border, which may be soft
const STRIP = 1;
const DOT = 0.25;               // half the size of a sample that has to be one colour

// One axis of a cell, as spans [to0, to1, from0, from1] in `out`: how the piece [s0, s1] of the
// picture fills the room [c0, c1] on the screen. If it is empty, it is filled with what is at `near`.
function spans(out, c0, c1, s0, s1, hold, near = s0) {
    const room = c1 - c0, size = s1 - s0;
    out.length = 0;
    if (room <= 0.01)
        return;
    if (size <= 0) {
        out.push(c0, c1, near - DOT, near + DOT);
        return;
    }
    if (Math.abs(room - size) < 0.01) {
        out.push(c0, c1, s0, s1);
        return;
    }
    const spare = room - size;
    switch (hold) {
    case 'scale':
        out.push(c0, c1, s0, s1);
        break;
    case 'flat': {              // one colour: any part of it will do
        const inset = Math.min(INSET, size / 3);
        out.push(c0, c1, s0 + inset, s1 - inset);
        break;
    }
    case 'ends':                // both ends stay as they are, the middle is drawn out or left out
        if (spare > 0) {
            const half = size / 2, strip = Math.min(STRIP, half) / 2;
            out.push(c0, c0 + half, s0, s0 + half,
                c0 + half, c1 - half, s0 + half - strip, s0 + half + strip,
                c1 - half, c1, s0 + half, s1);
        } else {
            out.push(c0, c0 + room / 2, s0, s0 + room / 2, c0 + room / 2, c1, s1 - room / 2, s1);
        }
        break;
    default: {
        const before = hold === 'start' ? 0 : hold === 'end' ? spare : spare / 2;
        if (spare > 0)
            out.push(c0 + before, c0 + before + size, s0, s1);
        else
            out.push(c0, c1, s0 - before, s0 - before + room);
    }
    }
}

const sx = [], sy = [];

// Ground around content that is smaller than its room: [sx, sy] is where the content goes.
function fill(out, [column, row, u, v], x0, y0, x1, y1) {
    const [cx0, cx1, u0, u1] = sx, [cy0, cy1, v0, v1] = sy;
    const beside = (from, to) => {
        if (to - from > 0.01)
            out.push(from, cy0, to, cy1, ...column === null ? [u - DOT, v - DOT, u + DOT, v + DOT] : [column - DOT, v0, column + DOT, v1]);
    };
    const across = (from, to) => {
        if (to - from <= 0.01)
            return;
        out.push(x0, from, x1, to, u - DOT, v - DOT, u + DOT, v + DOT);
        if (row !== null)
            out.push(cx0, from, cx1, to, u0, row - DOT, u1, row + DOT);
    };
    beside(x0, cx0);
    beside(cx1, x1);
    across(y0, cy0);
    across(cy1, y1);
}

// Content that only one of the pictures has, in a room that grows or shrinks: see _alone().
function scroll(out, {hold, rows, calm, k}, own, p, x0, y0, x1, y1) {
    const dy = hold === 'end' ? y1 - own[3] : y0 - own[1], moved = k ? 1 - p : p;
    let top, foot, v0, v1, at, from;
    const ground = (to, until) => {     // the ground up to the next block, or to the right edge
        spans(sx, at, Math.min(to, x1), from, until, 'ends');
        for (let i = 0; i < sx.length; i += 4)
            out.push(sx[i], top, sx[i + 1], foot, sx[i + 2], v0, sx[i + 3], v1);
    };
    const line = (t, f, blocks) => {
        [top, foot] = [Math.max(y0, t + dy), Math.min(y1, f + dy)];
        if (foot <= top)
            return;
        [v0, v1, at, from] = [top - dy, foot - dy, x0, own[0]];
        for (const [l, r, shift] of blocks) {
            const dx = shift * moved, right = Math.min(x1, r + dx);
            ground(l + dx, l);
            const left = Math.max(at, l + dx);
            if (right > left)
                out.push(left, top, right, foot, left - dx, v0, right - dx, v1);
            [at, from] = [Math.max(at, right), r];
        }
        ground(x1, own[2]);
    };
    for (const [t, f, ...blocks] of rows)
        line(t, f, blocks);
    const rest = hold === 'end' ? [y0, own[1] + dy] : [own[3] + dy, y1];
    if (rest[1] - rest[0] > 0.01) {     // more room than it needs
        [top, foot, v0, v1, at, from] = [...rest, calm - DOT, calm + DOT, x0, own[0]];
        ground(x1, own[2]);
    }
}

/**
 * Rectangles to draw at progress p for one of the pictures ('a' or 'b'):
 * [x1, y1, x2, y2, u1, v1, u2, v2] each, in screen pixels. `out` is reused between frames.
 */
export function layout(cells, side, p, out) {
    const k = side === 'a' ? 0 : 1;
    out.length = 0;
    for (const c of cells) {
        const {a, b} = c, own = c[side];
        if (k === 0 && (own[2] <= own[0] || own[3] <= own[1]))
            continue;           // the new picture lies under the old one and will do
        const x0 = a[0] + (b[0] - a[0]) * p, x1 = a[2] + (b[2] - a[2]) * p;
        const y0 = a[1] + (b[1] - a[1]) * p, y1 = a[3] + (b[3] - a[3]) * p;
        if (c.rows && c.k === k) {
            scroll(out, c, own, p, x0, y0, x1, y1);
            continue;
        }
        const ground = c.plain?.[k] ? 'flat' : 'ends';
        const [hx, hy] = c.has?.[k] ? c.hold : c.same ? ['start', 'start'] : [ground, ground];
        spans(sx, x0, x1, own[0], own[2], hx, c.near?.[0]);
        spans(sy, y0, y1, own[1], own[3], hy, c.near?.[1]);
        if (!sx.length || !sy.length)
            continue;
        if (k === 1 && c.ground)
            fill(out, c.ground, x0, y0, x1, y1);
        for (let j = 0; j < sy.length; j += 4) {
            for (let i = 0; i < sx.length; i += 4)
                out.push(sx[i], sy[j], sx[i + 1], sy[j + 1], sx[i + 2], sy[j + 2], sx[i + 3], sy[j + 3]);
        }
    }
    return out;
}
