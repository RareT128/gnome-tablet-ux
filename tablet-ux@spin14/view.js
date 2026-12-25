// What becomes of windows that get lower, or taller, at the same width: the keyboard comes or goes.
//
// Nearly every app does the same thing: something at the top stays, a header; something at the
// bottom goes with the edge, a text field; and what is between is a view that shows less than
// before, held by its beginning, by its end or by the place of the caret. Next to each other there
// may be several of these, a list and a chat. So two pictures, one of the tall and one of the low
// window, are compared row by row: is it the same if counted from the top, or from the bottom?
//
// The result is a list of bands, from left to right: {x0, x1, top, foot, by, skip}
//   top    height of what stays at the top;
//   foot   height of what goes with the bottom edge;
//   by     how far the content between them has moved up in the low window;
//   skip   [first, last] pixels of that content which the low picture shows only half, or with the
//          shadow of its neighbour on them.
// The tall picture has everything that can be seen on the way, so it does nearly all of the work.
// Nothing here depends on GNOME, so it can be run and tested on its own.

const STRIP = 12;               // bands are looked for in steps of so many pixels of the picture...
const NARROWEST = 2;            // ...and have at least so many steps: a scrollbar is not a band
const FAINT = 10;               // colour differences up to this are none
const PLENTY = 96;              // and none counts for more than this
const ONE_MORE = 60000;         // what another band has to save: about two lines of text
const NOISE = 200;
const NOISY_ROW = 500;
const SHADOW = 3;               // pixels next to an edge that may have a faint shadow on them
const LOST = 0.03;              // if so much cannot be explained, the content may have moved elsewhere

const differ = (p, q) => {
    if (p === q)
        return 0;
    const d = Math.max(Math.abs((p & 255) - (q & 255)), Math.abs((p >> 8 & 255) - (q >> 8 & 255)),
        Math.abs((p >> 16 & 255) - (q >> 16 & 255)));
    return d <= FAINT ? 0 : d < PLENTY ? d : PLENTY;
};

class Comparison {
    constructor(tall, low) {
        Object.assign(this, {tall, low, w: low.w, h: low.h, d: tall.h - low.h});
        this.n = Math.ceil(low.w / STRIP);
        this.still = this._sums(0);         // rows counted from the top
        this.gone = this._sums(this.d);     // rows counted from the bottom
    }

    /** How different rows of the low picture are from those `by` further down in the tall one: sums over strips and rows. */
    _sums(by) {
        const {tall, low, w, h, n} = this, line = h + 1;
        const S = new Float64Array((n + 1) * line);
        for (let y = 0; y < h; y++) {
            let i = y * low.line, j = (y + by) * tall.line, left = 0;
            for (let k = 0, x = 0; k < n; k++) {
                for (const end = Math.min(w, x + STRIP); x < end; x++, i++, j++) {
                    const p = low.dots[i], q = tall.dots[j];
                    if (p !== q)
                        left += differ(p, q);
                }
                S[(k + 1) * line + y + 1] = S[(k + 1) * line + y] + left;
            }
        }
        return S;
    }

    // of strips j..k and rows up to y
    _at(S, j, k, y) {
        const line = this.h + 1;
        return S[k * line + y] - S[j * line + y];
    }

    /** Cuts the width into bands, each with a seam: above it rows count from the top, below from the bottom. */
    bands() {
        const {still, gone, n, h} = this, line = h + 1;
        const G = new Float64Array(still.length);
        for (let i = 0; i < G.length; i++)
            G[i] = still[i] - gone[i];
        const best = new Float64Array(n + 1).fill(Infinity), from = new Int32Array(n + 1), seam = new Int32Array(n + 1);
        best[0] = -ONE_MORE;
        for (let k = NARROWEST; k <= n; k++) {
            for (let j = 0; j <= k - NARROWEST; j++) {
                const base = best[j] + ONE_MORE + this._at(gone, j, k, h);
                if (base - ONE_MORE >= best[k] + 1e9)
                    continue;
                let low = Infinity, at = 0;
                for (let y = 0, a = k * line, b = j * line; y <= h; y++, a++, b++) {
                    const cost = G[a] - G[b];
                    if (cost < low) {
                        low = cost;
                        at = y;
                    }
                }
                if (base + low < best[k]) {
                    best[k] = base + low;
                    from[k] = j;
                    seam[k] = at;
                }
            }
        }
        const bands = [];
        for (let k = n; k > 0; k = from[k])
            bands.unshift({j: from[k], k, seam: seam[k]});
        return bands;
    }

    /** What the seam of a band means; puts it exactly between what stays and what goes. */
    read(band) {
        const {still, gone, h, d} = this, {j, k} = band;
        const up = y => this._at(still, j, k, y), down = y => this._at(gone, j, k, h) - this._at(gone, j, k, y);
        const cost = y => up(y) + down(y);
        let {seam} = band;
        const least = cost(seam);
        // how much speaks for either side
        const above = this._at(gone, j, k, seam), below = up(h) - up(seam);
        const total = above + below;
        band.lost = least;
        band.seen = total + least;
        // Next to the seam there may be rows that are neither: a single one is where the edge cuts
        // through a pixel; more of them are a text field that has got a frame, or a shadow.
        let odd = 0;
        if (above >= below) {           // a view held by its beginning
            while (seam < h && cost(seam + 1) <= least + NOISE)
                seam++;
            while (seam < h && seam > odd && up(seam - odd) - up(seam - odd - 1) > NOISY_ROW)
                odd++;
            const cut = odd === 1 ? 1 : 0;
            Object.assign(band, {top: 0, foot: h - seam + odd - cut, by: 0, skip: [0, SHADOW]});
        } else {                        // held by its end, under a header
            while (seam > 0 && cost(seam - 1) <= least + NOISE)
                seam--;
            while (seam > 0 && seam + odd < h && down(seam + odd) - down(seam + odd + 1) > NOISY_ROW)
                odd++;
            const cut = odd === 1 ? 1 : 0;
            Object.assign(band, {top: seam + odd - cut, foot: 0, by: d, skip: [SHADOW, 0]});
        }
        return band;
    }

    /** The view may have been scrolled to somewhere else, or have something in its middle. */
    elsewhere(band) {
        const {tall, low, w, h, d, still, gone} = this, {j, k} = band;
        const x0 = j * STRIP, x1 = Math.min(w, k * STRIP);
        const busy = pic => {
            const rows = new Float64Array(pic.h);
            for (let y = 0; y < pic.h; y++) {
                const from = y * pic.line;
                let sum = 0;
                for (let i = from + x0 + 1; i < from + x1; i++)
                    sum += differ(pic.dots[i], pic.dots[i - 1]);
                rows[y] = sum;
            }
            return rows;
        };
        const T = busy(tall), S = busy(low);
        // only rows that nothing explains yet can tell
        const row = (P, y) => this._at(P, j, k, y + 1) - this._at(P, j, k, y);
        const rows = [];
        for (let y = 0; y < h; y++) {
            if (Math.min(row(still, y), row(gone, y)) > NOISY_ROW)
                rows.push(y);
        }
        if (rows.length < 6)
            return band;
        let by = 0, least = Infinity;
        for (let s = 1; s < d; s++) {
            let sum = 0;
            for (const y of rows)
                sum += Math.abs(S[y] - T[y + s]);
            if (sum < least) {
                least = sum;
                by = s;
            }
        }
        // costs of the rows if the content has moved by so much
        const moved = new Float64Array(h + 1);
        for (let y = 0; y < h; y++) {
            let sum = 0;
            for (let x = x0, i = y * low.line + x0, t = (y + by) * tall.line + x0; x < x1; x++, i++, t++)
                sum += differ(low.dots[i], tall.dots[t]);
            moved[y + 1] = moved[y] + sum;
        }
        const up = y => this._at(still, j, k, y), down = y => this._at(gone, j, k, h) - this._at(gone, j, k, y);
        let top = 0, start = 0, foot = h, lost = Infinity;
        for (let y = 0; y <= h; y++) {
            if (up(y) - moved[y] < up(start) - moved[start] - NOISE)
                start = y;
            const cost = up(start) + moved[y] - moved[start] + down(y);
            if (cost <= lost + NOISE && cost < band.lost * 0.6) {
                lost = Math.min(lost, cost);
                top = start;
                foot = y;
            }
        }
        return lost < band.lost * 0.6 ? Object.assign(band, {top, foot: h - foot, by, lost, skip: [SHADOW, SHADOW]}) : band;
    }

    /** Where exactly one band ends and the next one begins, in pixels. */
    border(p, q) {
        const {tall, low, h, d, w} = this;
        const from = Math.max(p.j * STRIP + 1, p.k * STRIP - STRIP), to = Math.min(w, q.k * STRIP - 1, p.k * STRIP + STRIP);
        const lost = (b, x) => {
            let sum = 0;
            for (let y = 0; y < h; y++) {
                const by = y < b.top ? 0 : y >= h - b.foot ? d : b.by;
                sum += differ(low.dots[y * low.line + x], tall.dots[(y + by) * tall.line + x]);
            }
            return sum;
        };
        let cost = 0;
        for (let x = from; x < to; x++)
            cost += lost(q, x);
        let least = cost, first = from, last = from;
        for (let x = from; x < to; x++) {
            cost += lost(p, x) - lost(q, x);
            if (cost < least - 200) {
                least = cost;
                first = last = x + 1;
            } else if (cost <= least + 200) {
                last = x + 1;
            }
        }
        return Math.round((first + last) / 2);
    }
}

/**
 * Compares two pictures, {dots, line, w, h}, of the same width; `scale` screen pixels are one of
 * theirs. Returns {bands, share}: the bands in screen pixels, and how much of the low picture has
 * been found in the tall one.
 */
export function compare(tall, low, scale) {
    const c = new Comparison(tall, low);
    let lost = 0, seen = 1;
    const bands = c.bands().map(b => {
        c.read(b);
        if (b.lost > Math.max(ONE_MORE, b.seen * LOST))
            c.elsewhere(b);
        lost += b.lost;
        seen += b.seen;
        return b;
    });
    const xs = [0, ...bands.slice(1).map((b, i) => c.border(bands[i], b)), low.w];
    return {
        bands: bands.map(({top, foot, by, skip}, i) => ({
            x0: xs[i] * scale, x1: xs[i + 1] * scale, top: top * scale, foot: foot * scale, by: by * scale,
            skip: skip.map(v => v * scale),
        })),
        share: 1 - lost / seen,
    };
}

/**
 * Rectangles to draw on the way: p is 0 for the tall window and 1 for the low one, `tall` and `low`
 * are their heights, `which` says of whose picture. [x1, y1, x2, y2, u1, v1, u2, v2] each; `out`
 * is reused between frames. fill: draw something as well where the low picture has nothing.
 */
export function layout(bands, which, p, tall, low, out, fill = false) {
    out.length = 0;
    const gone = (tall - low) * p, bottom = tall - gone;        // of the window
    const add = (x0, x1, y0, y1, v0, v1) => {
        if (y1 - y0 > 0.01)
            out.push(x0, y0, x1, y1, x0, v0, x1, v1);
    };
    for (const {x0, x1, top, foot, by, skip} of bands) {
        const end = bottom - foot;          // of the view between top and foot
        add(x0, x1, 0, top, 0, top);
        if (which === 'tall') {
            const v = top + by * p;
            add(x0, x1, top, end, v, v + end - top);
            add(x0, x1, end, bottom, tall - foot, tall);
        } else {
            const [first, last] = fill || p === 1 ? [0, 0] : skip;
            const y = top + by * (1 - p), v0 = top + first, v1 = Math.min(low - foot - last, end - by * (1 - p));
            const y0 = y + first, y1 = y + v1 - top;
            if (fill) {
                add(x0, x1, top, y0, v0, v0 + 0.5);
                add(x0, x1, y1, end, v1 - 0.5, v1);
            }
            add(x0, x1, y0, y1, v0, v1);
            add(x0, x1, end, bottom, low - foot, low);
        }
    }
    return out;
}

/** Where what was at (x, y) of one window is in the other one; null if it cannot be seen there. */
export function follow(bands, x, y, tall, low, toLow) {
    const band = bands.find(b => x < b.x1) ?? bands.at(-1);
    const [from, to] = toLow ? [tall, low] : [low, tall];
    if (y < band.top)
        return y;
    if (y >= from - band.foot)
        return y - from + to;
    const at = y + (toLow ? -band.by : band.by);
    return at >= band.top && at < to - band.foot ? at : null;
}
