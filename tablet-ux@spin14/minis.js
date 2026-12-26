// The open apps: small icons at the left end of the strip, and under the one in front a small mark, which runs
// to the next one when that comes. Two that share the screen stand close together, and while both are seen the
// mark reaches under both. They are the icons of the taskbar: as it is pulled out they grow with the finger and
// take their places in it, and when it goes they come back out of it.
import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Ink} from './ink.js';
import {clamp, hush, lerp, now, Spring} from './scene.js';

const PICTURE = 40;             // px, the icons are made as large as in the taskbar
const SIZE = 16;
const PITCH = 28;               // from one to the next; less if there are too many
const PAIRED = 22;              // and from the first of a pair to the second
const MARK = 2.4;               // px, half as high as the large pill, and as much is below it
const INSET = 3.2;              // so much narrower than the icon it is on either side: a pill, not a line
const OVER = 0.8;               // px between the mark and the icon, whose picture has some air of its own
const ASLEEP = 0.55;            // the opacity of an app that has no window here: a swipe does not reach it
const LINE = 3;                 // px, the line under the app in front in the taskbar
const REACH = 16;               // px, the last of an icon's way, over which its place in the taskbar comes to be seen
const [QUICK, SLOW] = [0.24, 0.42];     // s: the end of the mark that goes ahead, and the one that follows
const STAGGER_MS = 40;
const ROOM = 4;                 // px of an icon that may still be missing in height when its place begins to be seen
const WHOLE = {opacity: 255, scale_y: 1};
const REST = 0.02;              // px or shares; nobody can see less
const FRESH_MS = 1000;          // for so long after a touch at the edge nothing can have changed
const MIDDLE = new Graphene.Point({x: 0.5, y: 0.5});

const root = window => window.find_root_ancestor();
const smooth = t => t * t * (3 - 2 * t);
const still = spring => Math.abs(spring.at - spring.to) < REST && Math.abs(spring.speed) < REST * 50;
const jump = (spring, at) => Object.assign(spring, {at, to: at, speed: 0});

export class Minis {
    /** host: {strip, taskbar, touches, pairs}, see extension.js */
    constructor(host) {
        this._host = host;
        this._items = [];           // {key, app, windows, icon, x, size, light: springs, wait: ms, gone, close}
        this._front = null;         // the item of the app that has the focus
        this._p = 0;                // how far the taskbar is out
        this._borrowed = new Map(); // actors of the taskbar whose place is taken while they are on the way: how
        this._shown = this._revealed = false;
        this._led = null;           // by a finger: what it last said, see between()
        // where the icons are is a matter of their transforms only: nothing has to be laid out for that
        this.actor = new Clutter.Actor({visible: false});
        const pill = new St.Widget({style_class: 'tux-mark', width: SIZE, height: MARK});
        pill.add_effect(this._ink = new Ink());
        const line = new Clutter.Actor({width: SIZE, height: MARK});        // what it becomes in the taskbar
        this._mark = Object.assign(new Clutter.Actor({opacity: 0}), {pill, line});
        this._mark.add_child(pill);
        this._mark.add_child(line);
        this._ends = [new Spring(0, 0, QUICK), new Spring(0, 0, QUICK)];
        this._there = new Spring(0, 0, QUICK);      // the mark at all
        this.actor.add_child(this._mark);
        Main.layoutManager.uiGroup.add_child(this.actor);
    }

    destroy() {
        this.hide();
        this.actor.destroy();
        this.actor = null;
    }

    show() {
        if (this._shown)
            return;
        this._shown = true;
        this._revealed = false;
        this._p = 0;
        const later = () => this._soon();
        global.display.connectObject('notify::focus-window', () => this.sync(), 'window-created', later, this);
        global.window_manager.connectObject('minimize', later, 'unminimize', later, 'destroy', later, 'switch-workspace', later, this);
        Shell.AppSystem.get_default().connectObject('app-state-changed', later, 'installed-changed', later, this);
        global.settings.connectObject('changed::favorite-apps', later, this);
        this._host.touches.connectObject('rest', later, this);
        this._host.pairs.connectObject('changed', later, this);
        this._host.strip.actor.connectObject('notify::visible', () => this._look(), this);
        this._over(this._host.strip.actor);
        this.sync();
        this._look();
    }

    hide() {
        if (!this._shown)
            return;
        this._shown = false;
        for (const source of [global.display, global.window_manager, Shell.AppSystem.get_default(), global.settings,
            this._host.touches, this._host.pairs, this._host.strip.actor])
            source?.disconnectObject(this);
        if (this._later)
            global.compositor.get_laters().remove(this._later);
        this._later = 0;
        this._stop();
        this._giveBack();
        this._items.splice(0).forEach(item => item.icon.destroy());
        this._front = null;
        jump(this._there, 0);
        this.actor.hide();
    }

    /** One after the other, when nothing else moves any more, and then the mark under the one in front. */
    reveal() {
        if (!this._shown || this._revealed)
            return;
        this._revealed = true;
        this._items.forEach((item, i) => (item.wait = i * STAGGER_MS));
        this.sync();
    }

    /** The screen has another size. */
    place() {
        if (!this._shown)
            return;
        this.sync();
        this._finish();
    }

    // ---------- which there are ----------
    _soon() {
        this._later ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._later = 0;
            this.sync();
            return false;
        });
    }

    sync() {
        if (!this._shown)
            return;
        const {taskbar} = this._host, workspace = global.workspace_manager.get_active_workspace(), old = this._items;
        const items = taskbar.apps.map(({key, app, windows}) => {
            const item = old.find(i => i.key === key) ?? this._make(key, app);
            const here = windows.some(w => !w.minimized && w.located_on_workspace(workspace));
            return Object.assign(item, {windows, gone: false, light: Object.assign(item.light, {to: here ? 1 : ASLEEP})});
        });
        // what is gone stays where it was until it cannot be seen any more
        const row = this._together(items);
        old.forEach((item, i) => {
            if (!row.includes(item))
                row.splice(i, 0, Object.assign(item, {gone: true, close: false}));
        });
        this._items = row;
        const {start, narrow} = this._row;
        let next = start;           // where the one after would come
        for (const item of row) {
            const at = next - (item.close ? (PITCH - PAIRED) * narrow : 0), x = this._snap(at);
            if (item.fresh)
                jump(item.x, x);
            item.fresh = false;
            item.x.to = x;
            item.size.to = item.gone || !this._revealed ? 0 : 1;
            next = item.gone ? next : at + PITCH * narrow;
        }
        if (!this._led)
            this._point();
        this._run();
    }

    // The two of a pair stand together, the left or upper one first, where the earlier one of them comes. Two
    // windows that have one icon do not move it.
    _together(items) {
        const {pairs} = this._host, row = [];
        for (const item of items) {
            if (row.includes(item))
                continue;
            const pair = item.windows.map(w => pairs.of(w)).find(p => p);
            const two = pair ? [pair.first, pair.second].map(w => this._find(w, items)) : [];
            // one of them may stand already, with another of its windows in another pair
            const come = [...new Set([...two, item])].filter(i => i && !row.includes(i));
            come.forEach((i, k) => (i.close = k > 0 && two.includes(i) && two.includes(come[k - 1])));
            row.push(...come);
            // one that leaves its place in the order of the taskbar passes over the others
            come.filter(i => i !== item).forEach(i => this.actor.set_child_below_sibling(i.icon, this._mark));
        }
        return row;
    }

    _make(key, app) {
        const icon = app.create_icon_texture(PICTURE);
        icon.opacity = 0;           // until it is drawn in its place: before that it is in the corner of the screen
        const sharpen = () => this._filter(icon, icon.scale_x);
        icon.connect('child-added', sharpen);       // it may be loaded later
        this.actor.insert_child_below(icon, this._mark);
        return {key, app, icon, fresh: true, wait: 0, x: new Spring(0, 0, SLOW),
            size: new Spring(0, 0, QUICK), light: new Spring(1, 1, QUICK)};
    }

    // Much smaller than it was made, a picture needs its smaller copies, or its edges get rough. Where the first
    // of them has just the right size nobody can tell the two ways apart: at 0.8, if the scale of the screen is 1.25.
    _filter(icon, scale) {
        const picture = icon.get_first_child?.(), {LINEAR, TRILINEAR} = Clutter.ScalingFilter;
        const filter = scale < 0.8 ? TRILINEAR : LINEAR;
        if (picture && picture.min_filter !== filter)
            picture.set_content_scaling_filters(filter, LINEAR);
    }

    _find(window, items = this._items) {
        return items.find(({windows, gone}) => !gone && windows.includes(root(window))) ??
            items.find(({app, gone}) => !gone && app === Shell.WindowTracker.get_default().get_window_app(window)) ?? null;
    }

    // The items of the windows of one stop, or of the one window there is.
    _itemsOf(windows) {
        return [windows].flat().filter(w => w).map(w => this._find(w)).filter(item => item);
    }

    /** Where the row ends, px from the left edge of the screen. */
    get end() {
        return Math.max(0, ...this._items.filter(i => !i.gone).map(i => i.x.to + SIZE));
    }

    /** Where it comes in the row, for a swipe from one to the next. */
    indexOf(window) {
        const at = this._items.indexOf(this._find(window));
        return at < 0 ? this._items.length : at;
    }

    // ---------- the mark ----------
    // From where to where it reaches under these: from the left end of the one to the right end of the other.
    _span(items, when) {
        const xs = items.map(item => item.x[when]);
        return [Math.min(...xs), Math.max(...xs) + SIZE];
    }

    // Under what is seen: the window in front, or both of a pair. The end that goes ahead is quicker than the
    // other one: so it stretches, and gathers itself again.
    _point() {
        const [left, right] = this._ends, {focus_window: focus} = global.display;
        const seen = focus ? this._itemsOf(this._host.pairs.seen(focus)) : [];
        this._front = focus ? this._find(focus) : null;
        this._there.to = seen.length && this._revealed ? 1 : 0;
        if (!seen.length)
            return;
        const [x0, x1] = this._span(seen, 'to');
        if (this._there.at < REST) {
            jump(left, x0);
            jump(right, x1);
        } else if (left.to !== x0 || right.to !== x1) {
            [left.response, right.response] = x0 + x1 > left.to + right.to ? [SLOW, QUICK] : [QUICK, SLOW];
        }
        left.to = x0;
        right.to = x1;
    }

    /** A finger is moving from one stop to the next; here, there: the window that is seen there, or the two, and
        there may be none; t: how far, 0..1; step: 1 for the one to the right, -1 to the left. Where there is none,
        the mark gives way as softly as the app does. */
    between(here, there, t, step = 0) {
        const from = this._itemsOf(here), to = this._itemsOf(there ?? []);
        if (!from.length)
            return;
        const [a0, b0] = this._span(from, 'at'), [left, right] = this._ends;
        const [a1, b1] = to.length ? this._span(to, 'at') : [a0, b0].map(x => x + (there ? 0 : step * PITCH));
        // Its middle goes just as far as the apps do, with one end ahead of it and the other one behind. The less
        // alike their ways are the less of that: an end that stays leaves the other one to go just as the finger does.
        const d0 = a1 - a0, d1 = b1 - b0;
        const apart = d0 * d1 > 0 ? t * (1 - t) * Math.min(d0 / d1, d1 / d0) * Math.sign(d0) : 0;
        jump(left, a0 + d0 * (t - apart));
        jump(right, b0 + d1 * (t + apart));
        const stop = t < 1 ? from : to, focus = global.display.focus_window && this._find(global.display.focus_window);
        this._front = stop.includes(focus) ? focus : stop[0] ?? null;
        this._led = [here, there, t, step];
        this._draw();
    }

    /** The finger's way is over; the app that is in front then has the focus in a moment. */
    settle() {
        this._led = null;
        if (this._shown)
            this._soon();
    }

    /** Something else is behind the mark, or it is somewhere else: see _tell() in strip.js. */
    ink(ms) {
        const {translation_x: x, scale_x: scale} = this._mark, left = x - (Main.layoutManager.primaryMonitor?.x ?? 0);
        if (scale > 0 && this._mark.pill.opacity)
            this._ink.set({columns: this._host.strip.columns.map(([x0, x1, light]) => [(x0 - left) / scale, (x1 - left) / scale, light])}, ms);
    }

    // ---------- movement ----------
    get _springs() {
        return [...this._ends, this._there, ...this._items.flatMap(({x, size, light}) => [x, size, light])];
    }

    _run() {
        if (this._timeline)
            return;
        if (this._springs.every(still) && !this._items.some(i => i.gone)) {
            this._draw();
            return;
        }
        if (!this.actor.mapped || !St.Settings.get().enable_animations) {
            this._finish();
            return;
        }
        const timeline = this._timeline = new Clutter.Timeline({actor: this.actor, duration: 1000, repeat_count: -1});
        timeline.connect('new-frame', () => {
            hush();
            this._step(clamp(timeline.get_delta(), 1, 40));
        });
        timeline.start();
    }

    _step(ms) {
        for (const item of this._items) {
            item.wait = Math.max(0, item.wait - ms);
            [item.x, item.light, ...item.wait ? [] : [item.size]].forEach(spring => spring.step(ms));
        }
        [...this._ends, ...this._items.some(i => i.wait) ? [] : [this._there]].forEach(spring => spring.step(ms));
        if (this._led)
            this.between(...this._led);     // its icons have moved
        if (this._springs.every(still) && !this._items.some(i => i.wait))
            this._finish();
        else
            this._draw();
    }

    // Everything is where it is going.
    _finish() {
        this._stop();
        this._springs.forEach(spring => jump(spring, spring.to));
        this._items = this._items.filter(item => {
            item.wait = 0;
            if (item.gone)
                item.icon.destroy();
            return !item.gone;
        });
        this._draw();
    }

    _stop() {
        this._timeline?.stop();
        this._timeline = null;
    }

    // ---------- into the taskbar ----------
    /** p: how far the taskbar is out, 0..1; there and back the icons are here, in it they are its own. */
    fly(p) {
        if (!this._shown)
            return;
        if (p === 1)
            this._over(this._host.taskbar.actor);       // the time and the battery may still be on their way, and that be another one now
        if (p === this._p && (p === 0 || p === 1))
            return;
        if (!this._p) {
            if (now() - (this._synced ?? 0) > FRESH_MS)
                this.sync();        // nobody tells us when a window goes to another workspace, or how the taskbar is set up
            this._host.taskbar.bring(this._front?.app, this._front?.key);
        }
        this._over(p ? this._host.taskbar.actor : this._host.strip.actor);
        this._p = p;
        if (p > 0 && !this._revealed) {
            this._revealed = true;
            this.sync();
        }
        if (p === 0 || p === 1)
            this._giveBack();
        this._look();
    }

    /** There may be a pull now: what can be done before it moves. */
    prepare() {
        this.sync();
        this._synced = now();
    }

    // On the strip they lie under all that may slide over it, like the keyboard; on the way they are over the taskbar.
    _over(actor) {
        const {uiGroup} = Main.layoutManager;
        while (actor && actor.get_parent() !== uiGroup)
            actor = actor.get_parent();
        if (actor && this.actor.get_previous_sibling() !== actor)
            uiGroup.set_child_above_sibling(this.actor, actor);
    }

    // Beneath a full-screen window there is no strip: there the taskbar brings its own icons. What comes back
    // may have changed meanwhile, so it is drawn at once.
    _look() {
        this.actor.visible = this._shown && this._p < 1 && this._host.strip.actor.visible;
        if (this.actor.visible)
            this._draw();
        else
            this._giveBack();
    }

    // share: how much of it can be seen now. The opacity of the taskbar's own mark is dash-to-panel's affair, which
    // may change it meanwhile: so that one is made flat instead. Returns whether it is new.
    _borrow(actor, share, how = 'opacity') {
        const first = !!actor && !this._borrowed.has(actor);
        if (first) {
            this._borrowed.set(actor, how);
            actor.connectObject('destroy', () => {
                this._borrowed.delete(actor);
                this._soon();       // another one comes in its place, also while the finger holds still
            }, this);
        }
        actor?.set({[how]: share * WHOLE[how]});
        return first;
    }

    _giveBack() {
        for (const [actor, how] of this._borrowed) {
            actor.disconnectObject(this);
            actor[how] = WHOLE[how];
            if (actor.translation_y)
                this._stand(actor, null, 1, 0);
        }
        this._borrowed.clear();
    }

    // A place in the taskbar about the middle of its icon, so large and by so much higher than it is in there.
    _stand(cell, box, scale, y) {
        cell.set({pivot_point: MIDDLE, scale_x: scale, scale_y: scale, translation_y: y});
    }

    // Where the row begins, and by how much it has to be narrower than it would like to be: up to the pill there
    // has to be room.
    get _row() {
        const {width = 0} = Main.layoutManager.primaryMonitor ?? {}, {strip} = this._host, start = strip.margin;
        const room = (width - strip.pill.width) / 2 - PITCH - start, here = this._items.filter(i => !i.gone);
        const long = here.length * PITCH - here.filter(i => i.close).length * (PITCH - PAIRED);
        return {start, narrow: Math.min(1, room / Math.max(1, long))};
    }

    // To whole pixels of the panel.
    _snap(px) {
        const {primaryIndex} = Main.layoutManager, scale = primaryIndex < 0 ? 1 : global.display.get_monitor_scale(primaryIndex);
        return Math.round(px * scale) / scale;
    }

    _draw() {
        const m = Main.layoutManager.primaryMonitor, {_p: p, _mark: mark} = this;
        if (!m || !this.actor.visible)
            return;
        const thin = this._snap(MARK), bottom = m.y + m.height, middle = bottom - 2 * thin - this._snap(OVER) - SIZE / 2;
        const {taskbar} = this._host, real = p > 0 ? taskbar.icons : [], t = smooth(p);     // all of it sets out gently and arrives so
        const place = icon => real.find(r => r.app === icon.app && (!r.window || r.window === icon.key));
        // whose place in the taskbar is out of sight, that is gone before it is at the end of its list, where something else begins;
        // and what fades away there does so on the way
        const [x0, x1, soft0, soft1] = p > 0 ? taskbar.span : [], hidden = box => !!box && (box.x < x0 || box.x > x1);
        const fading = ({x}) => clamp(Math.min(soft0 ? (x - x0) / soft0 : 1, soft1 ? (x1 - x) / soft1 : 1), 0, 1);
        const seen = (box, x, size) => (hidden(box) ? clamp(2 * Math.min(x - x0, x1 - x) / size - 0.25, 0, 1) : box ? lerp(1, fading(box), t) : 1);
        const flying = new Map();       // by their places in the taskbar
        for (const item of this._items) {
            const {icon, x, size, light} = item, there = place(item), from = {x: m.x + x.at + SIZE / 2, y: middle, size: SIZE};
            const box = item.box = there?.box ?? (item.gone ? item.box : null);
            const to = box ?? from;     // an app that has no icon there goes with the strip
            const scale = lerp(from.size, to.size, t) * size.at / PICTURE, at = lerp(from.x, to.x, t);
            this._filter(icon, scale);
            icon.set({
                scale_x: scale, scale_y: scale,
                opacity: 255 * lerp(light.at, box ? 1 : 0, p) * Math.min(1, size.at) * seen(box, at, scale * PICTURE),
                translation_x: at - scale * PICTURE / 2, translation_y: lerp(from.y, to.y, t) - scale * PICTURE / 2,
            });
            if (there && p < 1) {
                this._borrow(there.icon, item.gone ? 1 - size.at : 0);      // it is to be started from there again
                flying.set(there.cell, {x: at, size: scale * PICTURE, to: to.x});
            }
        }
        // A place in the taskbar is to be seen when its own icon has all but come, and that of an app which
        // is not open when all have gone past it that have to, and the taskbar is high enough for it: until then it stands in the row
        // like the others, as high and as large as they are just now. So nothing ever lies on anything else, or blinks.
        const below = (1 - p) * taskbar?.height;
        for (const {cell, box} of p < 1 ? real : []) {
            const own = flying.get(cell), past = ({x, size, to}) => (to > box.x ? x - box.x : box.x - x) - (size + box.size) / 2;
            const near = own ? REACH - Math.abs(own.x - box.x) : Math.min(REACH, ...[...flying.values()].map(past));
            const y = lerp(middle, box.y, t), size = lerp(SIZE, box.size, t), cut = bottom - p * taskbar.height - (y - size / 2);
            this._borrow(cell, clamp(own ? near / REACH : Math.min(near / REACH, 1 - cut / ROOM), 0, 1));
            if (!own)
                this._stand(cell, box, size / box.size, y - box.y - below, below);
        }

        const [left, right] = this._ends, there = this._front && place(this._front);
        const from = {x: m.x + left.at + INSET, width: right.at - left.at - 2 * INSET}, line = there?.line ?? from;
        const width = lerp(from.width, line.width, t), height = lerp(thin, there ? LINE : thin, t);
        const low = lerp(thin, there ? 0 : thin, t);        // px below it
        const x = lerp(from.x + from.width / 2, line.x + line.width / 2, t);
        mark.set({
            translation_x: x - width / 2, translation_y: bottom - low - height, scale_x: width / SIZE, scale_y: height / MARK,
            opacity: 255 * this._there.at * (there ? seen(there.box, x, width) : 1 - p),
        });
        // it has the colour for the strip, and the one for the taskbar as soon as that has come up behind it
        const turned = there ? clamp((p * taskbar.height - low) / height, 0, 1) : 0;
        mark.pill.opacity = 255 * (1 - turned);
        mark.line.opacity = 255 * turned;
        if (there && p < 1 && this._borrow(there.mark, 0, 'scale_y'))
            mark.line.background_color = there.color() ?? null;
        this.ink();
    }

    // ---------- while the mode changes ----------
    /** All at once, for the picture of tablet mode that a scene is about to take; false if there is nothing to show yet. */
    appear() {
        if (!this._shown || !this._items.length || !this._items.every(({icon}) => icon.get_first_child()?.content))
            return false;
        this._revealed = true;
        this.place();
        return true;
    }
}

const home = ({app, key}, icons) => icons.find(i => i.app === app && (!i.window || i.window === key));

/**
 * The same icons once more, for the scene that changes the mode: they fly from the taskbar to the strip or back, over
 * its cover. They are copied from the row as it is at this moment, and are gone with the cover; the row is not
 * there any more when tablet mode ends, and the taskbar when it begins.
 */
export class Flight extends Minis {
    constructor(row, cover) {
        super({strip: row._host.strip, taskbar: null});     // see rehearse()
        this.actor.get_parent().remove_child(this.actor);
        cover.add_child(this.actor);
        this.actor.show();          // now they get their pictures, which the row has loaded already
        const copy = item => Object.fromEntries(Object.entries(item).map(([k, v]) => [k, v instanceof Spring ? {...v} : v]));
        this._items = row._items.map(item => ({...copy(item), icon: this._make(item.key, item.app).icon, least: item.size.at}));
        const loaded = this._items.every(({icon}) => icon.get_first_child()?.content);
        this.actor.hide();
        if (!loaded)
            throw new Error('an icon has lost its picture');
        this._front = this._items[row._items.indexOf(row._front)] ?? null;
        this._ends = row._ends.map(end => ({...end}));
        this._there = {...row._there};
    }

    /**
     * What is to be known of the taskbar: its icons, and as actors all of its places (cells) and what flies (away), which
     * belongs to the open apps, or to the ones in `flight` if that is there already.
     */
    static among({apps, icons, span, height}, flight) {
        const open = flight?._items.filter(({gone}) => !gone) ?? apps, flying = open.map(item => home(item, icons)).filter(icon => icon);
        return {
            span, height, cells: icons.map(({cell}) => cell), away: flying.flatMap(({icon, mark}) => [icon, mark]),
            icons: icons.map(icon => ({...icon, tint: flying.includes(icon) ? icon.color() : null, cell: null, icon: null, mark: null})),
        };
    }

    /** taskbar: what among() has found while it was there. What can fail on the way has to fail here. */
    rehearse(taskbar) {
        this._host.taskbar = taskbar;
        this._mark.line.background_color = this._front && home(this._front, taskbar.icons)?.tint || null;
        this.actor.show();
        [0, 0.5, 1].forEach(p => this.fly(p));
        this.actor.hide();
        return true;
    }

    // The places in the taskbar are only pictures, already without what flies, see _layers() in grow.js.
    _borrow(cell, share) {
        cell?.set({opacity: 255 * share});
        return false;
    }

    // Such a picture is as large as the screen, and what it shows is still `below` its place. The ground of the taskbar is in it as well,
    // which must not stand out above the rest of it.
    _stand(cell, {x, y}, scale, dy, below) {
        if (!cell)
            return;
        const {width, height} = cell, middle = y + below, edge = height - this._host.taskbar.height + below;
        cell.set({pivot_point: new Graphene.Point({x: x / width, y: middle / height}), scale_x: scale, scale_y: scale, translation_y: dy});
        const top = middle + (edge - dy - middle) / scale;
        cell.set_clip(0, top, width, Math.max(0, height - top));
    }

    fly(p) {
        this._p = p;
        // one that has only been coming on the strip is as large as the others in the taskbar
        for (const item of this._items)
            item.size.at = item.gone ? item.least : lerp(item.least, 1, p);
        this._draw();
        if (p === 1)        // whatever frame was the one before
            this._host.taskbar.icons.forEach(({cell}) => this._borrow(cell, 1));
    }
}
