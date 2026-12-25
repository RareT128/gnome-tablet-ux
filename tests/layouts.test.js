// The keyboard has 15 columns: no row may be shorter or longer, and every key has to do something.
import assert from 'node:assert/strict';
import test from 'node:test';
import {layoutFor} from '../tablet-ux@spin14/layouts.js';

for (const group of ['us', 'ua', 'ua+winkeys', 'fr'])
    for (const kind of ['text', 'email', 'url', 'terminal'])
        test(`${group}, ${kind}`, () => {
            for (const emoji of [true, false]) {
                const layout = layoutFor(group, kind, {name: 'Name', emoji});
                if (layout === null) {
                    // GNOME's own keys are used for the other languages, but not where Latin letters are typed
                    assert.ok(group === 'fr' && ['text', 'terminal'].includes(kind));
                    continue;
                }
                for (const [level, rows] of Object.entries(layout))
                    for (const [i, row] of rows.entries()) {
                        assert.equal(row.reduce((sum, key) => sum + (key.width ?? 1), 0), 15, `${level}, row ${i}`);
                        for (const key of row)
                            assert.ok(key.strings?.length ? key.strings.every(s => s) : key.keyval || key.action,
                                `${level}, row ${i}: ${JSON.stringify(key)}`);
                    }
            }
        });
