// When does a movement of the hand turn the screen, and when was it nothing?
import assert from 'node:assert/strict';
import test from 'node:test';
import {Intent} from '../tablet-ux@spin14/intent.js';

const LAG_MS = 25;              // the sensor is that late

// A hand that goes from one angle to another in `ms`, starting and stopping softly, and then rests.
const move = (from, to, ms) => t => {
    const x = Math.min(1, Math.max(0, t / ms));
    return from + (to - from) * x ** 3 * (10 - 15 * x + 6 * x * x);
};
const swing = (to, there, back) => t => t < there ? move(0, to, there)(t) : move(to, 0, back)(t - there);

// Feeds a movement to Intent, turns the screen whenever it says so, and returns what it said.
function read(angle, {turn = 0, upright = () => 1, back = () => 0, ms = 2500} = {}) {
    const intent = new Intent(), said = [];
    intent.settle(turn);
    intent.read({angle: turn * 90, upright: 1, back: 0, speed: 0}, -1000);
    for (let t = 0; t < ms; t += 10) {
        const now = angle(t - LAG_MS), before = angle(t - LAG_MS - 60);
        const word = intent.read({
            angle: (now % 360 + 360) % 360, speed: (now - before) / 0.06, upright: upright(t), back: back(t),
        }, t);
        if (!word)
            continue;
        const text = word.cancel ? 'cancel' : `${word.commit ? 'turn' : 'prepare'} ${word.prepare}`;
        if (text !== said.at(-1))
            said.push(text);
        if (word.commit)
            intent.settle(word.prepare);
    }
    return said.join(', ');
}

const pickedUp = {upright: t => t < 300 ? 0.1 : 0.8};
for (const [name, said, ...movement] of [
    ['a quarter turn', 'prepare 1, turn 1', move(0, 90, 500)],
    ['a fast one', 'prepare 1, turn 1', move(0, 90, 250)],
    ['a slow one', 'prepare 1, turn 1', move(0, 90, 2000), {ms: 3500}],
    ['the other way', 'prepare 3, turn 3', move(0, -90, 500)],
    ['back again', 'prepare 0, turn 0', move(90, 0, 500), {turn: 1}],
    ['half a turn', 'prepare 1, turn 1, prepare 2, turn 2', move(0, 180, 700)],
    ['two thirds of a quarter', 'prepare 1, turn 1', move(0, 60, 400)],
    ['two thirds, slowly', 'prepare 1, turn 1', move(0, 60, 1500)],
    ['half a quarter', 'prepare 1, cancel', move(0, 47, 400)],
    ['held at half a quarter by a shaking hand', 'prepare 1, cancel', t => 45 + 6 * Math.sin(t / 60)],
    ['a tilt', '', move(0, 30, 400)],
    ['a swing', 'prepare 1, cancel', swing(35, 300, 300)],
    ['a fast swing', 'prepare 1, cancel', swing(40, 200, 250)],
    ['lying flat, where the angle is noise', '', t => t * 37, {upright: () => 0.1, back: () => 1}],
    ['held face down', '', () => 90, {back: () => -0.8}],
    ['picked up from the table upright', 'turn 1', () => 90, pickedUp],
    ['picked up upside down', 'turn 2', () => 180, pickedUp],
])
    test(name, () => assert.equal(read(...movement), said));
