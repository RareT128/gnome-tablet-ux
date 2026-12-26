// The keyboard has 15 columns, or two halves of 6: no row may be shorter or longer, and every key has
// to do something.
import assert from 'node:assert/strict';
import test from 'node:test';
import {layoutFor} from '../tablet-ux@spin14/layouts.js';

const width = keys => keys.reduce((sum, key) => sum + (key.width ?? 1), 0);
const close = (a, b) => Math.abs(a - b) < 1e-9;

// the widths of the two halves of a row, or of the whole row
function parts(row) {
    const at = row.findIndex(key => key.leftOffset);
    return at < 0 ? [width(row)] : [width(row.slice(0, at)), width(row.slice(at))];
}

for (const group of ['us', 'ua', 'ua+winkeys', 'fr'])
    for (const kind of ['text', 'email', 'url', 'terminal'])
        for (const halves of [false, true])
            test(`${group}, ${kind}${halves ? ', halves' : ''}`, () => {
                for (const emoji of [true, false]) {
                    const layout = layoutFor(group, kind, {name: 'Name', emoji, halves});
                    if (layout === null) {
                        // GNOME's own keys are used for the other languages, but not where Latin letters are typed
                        assert.ok(group === 'fr' && ['text', 'terminal'].includes(kind));
                        continue;
                    }
                    const inHalves = halves && kind !== 'terminal';     // a terminal needs all of its keys
                    for (const [level, rows] of Object.entries(layout)) {
                        assert.equal(rows.length, inHalves ? 4 : 5);
                        for (const [i, row] of rows.entries()) {
                            const sizes = parts(row), want = inHalves ? [6, 6] : [15];
                            assert.ok(sizes.length === want.length && sizes.every((w, n) => close(w, want[n])),
                                `${level}, row ${i}: ${sizes}`);
                            for (const key of row)
                                assert.ok(key.strings?.length ? key.strings.every(s => s) : key.keyval || key.action,
                                    `${level}, row ${i}: ${JSON.stringify(key)}`);
                        }
                        // the way to the other kind of keyboard is on every page, except of a terminal
                        assert.equal(rows.flat().filter(key => key.action === 'halves').length,
                            kind === 'terminal' ? 0 : 1, level);
                    }
                }
            });

const ALPHABETS = {us: 'abcdefghijklmnopqrstuvwxyz', ua: 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя'};
const chars = rows => rows.flat().flatMap(key => key.strings?.[0] ?? []);

for (const [group, alphabet] of Object.entries(ALPHABETS))
    test(`halves, ${group}: every letter once, the digits first behind the first row`, () => {
        const layout = layoutFor(group, 'text', {halves: true});
        for (const [level, all] of [['default', alphabet], ['shift', alphabet.toUpperCase()]]) {
            const letters = chars(layout[level]).filter(c => /\p{L}/u.test(c));
            if (group === 'ua')         // the rare one is behind г
                letters.push(...layout[level].flat().find(key => /^г$/i.test(key.strings?.[0])).strings.filter(c => /^ґ$/i.test(c)));
            assert.deepEqual([...letters].sort(), [...all].sort(), level);
            const first = layout[level][0];
            assert.equal(first.slice(0, 10).map(key => key.strings[1]).join(''), '1234567890', level);
            for (const key of first.slice(10))
                assert.doesNotMatch(key.strings[1] ?? '', /\d/, level);
        }
        assert.equal(chars(layout.opt).slice(0, 10).join(''), '1234567890');
    });

test('halves, ua: the apostrophe has a key, and Shift makes it a quotation mark', () => {
    const {default: plain, shift} = layoutFor('ua', 'text', {halves: true});
    assert.equal(plain[1].at(-1).strings[0], "'");
    assert.equal(shift[1].at(-1).strings[0], '"');
    assert.deepEqual(plain[0].find(key => key.strings[0] === 'г').strings, ['г', '7', 'ґ']);
});

test('halves: the right space bar is 3 columns, and the key that joins them is on the left', () => {
    for (const level of Object.values(layoutFor('ua', 'text', {halves: true}))) {
        const [left, right] = [level[3].slice(0, 4), level[3].slice(4)];
        assert.equal(left[2].action, 'halves');
        assert.equal(right[0].width, 3);
        assert.ok(right[0].leftOffset);
    }
});

test('halves: every sign of the wide keyboard can still be typed', () => {
    for (const group of ['us', 'ua']) {
        const all = rows => new Set(rows.flat().flatMap(key => key.strings ?? []));
        const wide = layoutFor(group, 'text'), halves = layoutFor(group, 'text', {halves: true});
        const there = all(halves.opt);
        const lost = chars(wide.opt).filter(c => !there.has(c));
        assert.deepEqual(lost, []);
    }
});

test('halves: the signs of addresses are there', () => {
    const has = (kind, sign) => chars(layoutFor('ua', kind, {halves: true}).default).includes(sign);
    for (const sign of '@_.')
        assert.ok(has('email', sign), sign);
    for (const sign of '/_.')
        assert.ok(has('url', sign), sign);
});
