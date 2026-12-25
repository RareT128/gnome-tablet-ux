// The pill: one pull at the bottom edge for getting around.
//
//   up a little      the taskbar comes out, and the windows give way without being resized;
//   up further       the window overview, following the finger. From there further: all apps;
//   to the side      the app whose icon is next to this one's on that side;
//   a tap            the taskbar; without one, the overview.
//
// The gesture listens on the whole stage, so it can start a little above the strip and everything
// that turns out not to be a pull still reaches the app.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {collected, hush, isX11, tell} from './scene.js';
import {STRIP_HEIGHT} from './strip.js';

const ZONE_HEIGHT = 36;         // px from the bottom where a pull may start...
const ZONE_SHARE = 0.5;         // ...in the middle half; beside it, on the strip only
const SLOP = 8;
const OVERVIEW_AFTER = 8;       // px past the taskbar the overview starts to open...
const OVERVIEW_SPAN = 240;      // ...and so many it takes for each of its states
const OVERVIEW_LEAST = 70;      // less than this, however fast, was meant for the taskbar
const HAIR = 1e-6;              // so far from a whole state it stays: there GNOME does what is to be done when nothing moves any more
const GAP = 28;                 // px between two apps while they move aside
const AHEAD_MS = 130;           // where the finger would get in this time is what was meant
const REST_MS = 60;             // a finger that has stopped does not throw anything
const REST_PX = 3;              // one that has gone less than this between two events was lying still...
const REST_SPEED = 0.04;        // ...or, if they are far apart, was slower than this, in px/ms
const HOLD_MS = 5000;           // for so long it may do that before garbage is collected
const FRAME_MS = 1000 / 75;     // of a screen with 75 Hz; only the log needs it, see _note()
const AWAKE_MS = 1000;          // for so long after a touch at the edge the taskbar stays ready
const REHEARSAL_MS = 1000;      // after tablet mode has begun or the screen has turned
const PAUSE_MS = 100;           // between two pieces of the rehearsal
const [FAST_MS, SLOW_MS] = [140, 280];

const now = () => GLib.get_monotonic_time() / 1000;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const root = window => window.find_root_ancestor();
// GNOME 51 lets go of something twice if its overview opens over a dialog: so it is not made ready in advance then
const dialogs = () => global.get_window_actors().some(actor => actor.meta_window?.get_transient_for());

// Does something while one of the methods of one of GNOME's objects does nothing.
const without = (object, method, fn) => {
    object[method] = () => {};
    try {
        fn();
    } finally {
        delete object[method];
    }
};

// the overview's gesture expects one of GNOME's swipe trackers; this is all it needs from it
const TRACKER = {confirmSwipe() {}};

export class Dock {
    /** host: {taskbar, strip, minis, status, board, scene, touches, keyboardShown} */
    constructor(host) {
        this._host = host;
        this._shown = 0;            // of the taskbar, 0..1
        this._raised = 0;           // px, for the keyboard
        this._press = 1;            // the height of the windows, for the taskbar
        this._goes = false;         // the taskbar, as soon as the finger is lifted
        this._ready = false;        // the overview, to be shown at once
        this._overview = false;     // is what is being pulled
        this._active = false;

        const pan = this._pan = new Clutter.PanGesture({
            begin_threshold: SLOP, required_button: 0, min_n_points: 1, max_n_points: 1,
            pan_axis: Clutter.PanAxis.BOTH, enabled: false,
        });
        pan.connect('should-handle-sequence', (_, event) => this._mayStart(...event.get_coords()));
        pan.connect('may-recognize', () => this._recognize());
        pan.connect('recognize', () => this._begin());
        pan.connect('pan-update', () => this._update());
        pan.connect('end', () => this._end(false));
        pan.connect('cancel', () => this._end(true));
        global.stage.add_action_full('tablet-ux-pill', Clutter.EventPhase.CAPTURE, pan);

        const tap = new Clutter.ClickGesture();
        tap.connect('recognize', () => host.taskbar.height ? this.open(this._shown < 0.5) : Main.overview.toggle());
        host.strip.actor.add_action(tap);

        // over the windows, for apps that would get a touch in the wrong place: see _lift()
        this._shield = new Clutter.Actor({reactive: true, visible: false});
        this._shield.add_constraint(new Clutter.BindConstraint({source: global.stage, coordinate: Clutter.BindCoordinate.SIZE}));
        Main.layoutManager.uiGroup.insert_child_above(this._shield, global.window_group);
    }

    destroy() {
        this.leave();
        global.stage.remove_action(this._pan);
        this._shield.destroy();
        this._host = null;
    }

    // ---------- tablet mode ----------
    enter() {
        if (this._active)
            return;
        this._active = true;
        this._pan.enabled = true;
        this._host.touches.connectObject(
            'down', (_, x, y, actor) => this._onDown(x, y, actor),
            'rest', () => this._goes && this.open(false),
            this);
        global.display.connectObject('notify::focus-window', () => this._pulling || this._go(), this);
        Main.overview.connectObject(
            'showing', () => {
                this._arrive();
                if (!this._pulling) {
                    this._wake();       // laid out with the rest of this frame, or its first step would have to ask for that
                    this.open(true);
                }
            },
            'hiding', () => {
                if (this._overview) {       // somebody else puts it away, from under the finger
                    this._overview = this._state.gestureInProgress = false;
                    this._pan.cancel();
                }
                if (!this._pulling)
                    this.open(false);
            },
            'hidden', () => {
                this._lift();
                this._controls._appDisplay.hide();      // or it would be shown, for nothing, each time the overview is made ready
            },
            this);
        // the windows of the overview start from the size that the taskbar has left to the real ones
        this._state?.connectObject('notify::value', () => this._lift(), this);
        // GNOME gives the keyboard to the whole of the overview at every state it reaches, and only then to the part that
        // is meant. Everything in it gets another style twice for that, which takes longer than a frame.
        if (this._controls)
            this._controls.grab_key_focus = () => this._ready || this._controls.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
        // a finger on the glass is somewhere else for us once the screen has been turned, without having moved
        global.backend.get_monitor_manager().connectObject('monitors-changing', () => {
            this._pan.cancel();
            this._callOff();
            this._rehearse();
        }, this);
        // GNOME's own pull from the bottom edge brings the keyboard, which has its key on the strip here
        Main.keyboard._bottomDragGesture?.connectObject('should-handle-sequence',
            (_, event) => !this._mayStart(...event.get_coords()), this);
        this._show(Main.overview.visibleTarget ? 1 : 0);
        this._rehearse();
    }

    leave() {
        if (!this._active)
            return;
        this._active = false;
        this._pan.enabled = false;
        this._pan.cancel();
        this._stop();
        this._endTour();
        this._sleep?.();
        this._rehearsal?.();
        this._callOff();
        this._host.touches.disconnectObject(this);
        global.display.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._state?.disconnectObject(this);
        delete this._controls?.grab_key_focus;
        global.backend.get_monitor_manager().disconnectObject(this);
        Main.keyboard._bottomDragGesture?.disconnectObject(this);
        this._raised = 0;
        this._show(0);
    }

    get _controls() {
        return Main.overview._overview?.controls;
    }

    get _state() {
        return this._controls?._stateAdjustment;
    }

    /** The taskbar has been made anew, or the screen has another size. */
    refresh() {
        if (this._active)
            this._show(this._shown);
    }

    // ---------- the taskbar ----------
    _show(p) {
        const {height} = this._host.taskbar;
        this._shown = p = height ? p : 0;
        // The overview ends where the taskbar begins, and is cut off there. While that is on its way, the windows reach further down.
        this._controls?.set({clip_to_allocation: !this._active || !height || p === 1});
        this._host.taskbar.show(p);
        this._host.strip.fade(p);
        this._host.minis.fly(p);
        this._host.status.fly(p);
        this._lift();
    }

    // Everything above gives way by as much as the taskbar is higher than the strip, which is not there
    // below a full-screen window. The windows are not pushed for that but pressed together a little: so
    // nothing of them gets lost, neither the header nor a text field at the lower edge.
    _lift() {
        const {taskbar: {height}, strip} = this._host, {primaryMonitor: m} = Main.layoutManager;
        strip.leave(Main.overview.visible ? clamp(this._state.value, 0, 1) : 0);
        const free = m?.inFullscreen ? 0 : STRIP_HEIGHT, raised = this._raised;
        const up = Math.max(0, height - free) * this._shown, lift = up + raised;
        if (lift === this._lifted && !lift)
            return;
        // the strip is the lower edge of the app, and the pill is what the finger holds; it is higher by a hair,
        // or on half a pixel both are rounded away from each other and the wallpaper shines through
        strip.actor.translation_y = up && -up - 0.01;
        strip.pill.translation_y = up - height * this._shown;
        this._lifted = lift;
        const press = this._press = m ? 1 - up / (m.y + m.height - free) : 1;
        for (const group of [global.window_group, global.top_window_group])
            group.set({translation_y: -raised, scale_y: press});
        Main.layoutManager._backgroundGroup.set({translation_y: raised / press, scale_y: 1 / press});
        const windows = this._controls?._workspacesDisplay;
        if (windows) {
            const real = 1 - clamp(this._state.value, 0, 1);
            windows.set({translation_y: -raised * real, scale_y: lerp(1, press, real)});
        }
        // mutter gives touches to X11 apps as if their windows were where they belong; better none than a wrong one
        this._shield.visible = lift > 0 && this._showsX11;
    }

    /** Is this what keeps touches from the windows, see above? */
    isShield(actor) {
        return actor === this._shield;
    }

    // Is there an X11 app in sight?
    get _showsX11() {
        const workspace = global.workspace_manager.get_active_workspace();
        const windows = global.get_window_actors().map(a => a.meta_window).reverse()
            .filter(w => w.showing_on_its_workspace() && w.located_on_workspace(workspace));
        const front = windows.findIndex(w => w.is_maximized() || w.is_fullscreen());
        return windows.slice(0, front + 1 || undefined).some(isX11);
    }

    /** Is it on its way, or is a finger pulling? */
    get moving() {
        return !!this._timeline || !!this._pulling;
    }

    /** How far the lower edge of the windows is up. */
    get lifted() {
        return this._lifted ?? 0;
    }

    /** Their height, 1 = as it is. */
    get press() {
        return this._press;
    }

    /** seen(y): where the screen shows now what is at y for the apps; told(y): the other way round. */
    get lens() {
        const {_press: press, _raised: raised} = this;
        return {seen: y => y * press - raised, told: y => (y + raised) / press};
    }

    /** Lifts the windows by so many px, for a text field that the keyboard would cover. */
    raise(px) {
        this._raised = px;
        this._lift();
    }

    /** At once, to make room for something else. */
    putAway() {
        if (!this._active || !this._shown)
            return;
        this._stop();
        this._show(0);
    }

    /** speed: of the finger, px/ms; the taskbar goes on with it. */
    open(open, speed = 0) {
        if (!this._active)
            return;
        const from = this._shown, to = open ? 1 : 0;
        this._goes = false;
        this._stop();
        if (from === to)
            return;
        // easing out cubic starts at three times its average speed
        const way = Math.abs(to - from) * this._host.taskbar.height;
        const ms = clamp(speed ? 3 * way / Math.abs(speed) : SLOW_MS, FAST_MS, SLOW_MS);
        this._animate(ms, t => this._show(lerp(from, to, t)));
    }

    // Kept in a field, or the collector would stop it halfway.
    _animate(ms, step, done, kind = 'dock') {
        this._stop();
        if (!St.Settings.get().enable_animations) {
            step(1);
            done?.();
            return;
        }
        const timeline = this._timeline = new Clutter.Timeline({actor: this._host.strip.actor, duration: ms});
        const frames = [];
        timeline.connect('new-frame', () => {
            hush();
            frames.push(now());
            step(1 - (1 - timeline.get_progress()) ** 3);
        });
        timeline.connect('completed', () => {
            this._timeline = null;
            step(1);
            done?.();
            tell(kind, {}, frames);
        });
        timeline.start();
        this._finish = done;
    }

    _stop() {
        const running = this._timeline;
        this._timeline = null;
        if (running) {
            running.stop();
            this._finish?.();       // whatever it was leading to happens anyway
        }
        this._finish = null;
    }

    // A tap anywhere else puts the taskbar away.
    _onDown(x, y, actor) {
        const {taskbar, strip} = this._host, edge = this._inZone(x, y);
        if (edge)
            this._wake();
        if (this._ready)
            this._state.value = 0;      // it was being rehearsed
        if (this._mayStart(x, y) && !dialogs()) {
            if (!Main.overview.visible)
                this._makeReady(true);
            else if (this._state.value === 1)
                this._controls._appDisplay.show();      // still below the screen, where the way on begins
        }
        if (this._shown < 1 || Main.overview.visible || global.stage.get_grab_actor() || edge)
            return;
        if (!actor || !(taskbar.actor?.contains(actor) || strip.actor.contains(actor)))
            this._go();
    }

    // The taskbar goes. But as long as a finger is on the screen, the app must not move away from under it.
    _go() {
        this._goes = this._host.touches.touching;
        if (!this._goes)
            this.open(false);
    }

    // What has changed in the taskbar while it was away takes longer than a frame: better now than
    // while it moves.
    _wake() {
        const {taskbar, touches} = this._host;
        if (taskbar.stale && !Main.overview.visible)
            taskbar.rebuild();
        taskbar.wake(true);
        this._sleep?.();
        this._sleep = touches.whenIdle(AWAKE_MS, () => {
            if (this._pulling) {        // with a mouse, which is no touch
                this._wake();
                return;
            }
            taskbar.wake(false);
            this._callOff();
        });
    }

    // The first pull after a while with the mouse would have to make GNOME's keyboard first, and after a login or a
    // turn the icons and the parts of the overview too, for several frames. So all of it is made before, when nobody
    // can see it, and a piece at a time: a film goes on meanwhile, and a finger that comes down does not wait.
    // If it cannot be now, it is tried again later and later, as a dialog may stay open for hours.
    _rehearse(piece = 0, ms = REHEARSAL_MS) {
        const {board, touches} = this._host;
        // nothing yet, all the apps, whose icons only get their size a frame later, and the windows
        const states = [null, 0, 2, 2, 1];
        this._rehearsal?.();
        this._rehearsal = touches.whenIdle(ms, () => {
            const quiet = !this._host.scene && !this.moving && Main.actionMode === Shell.ActionMode.NORMAL &&
                !Main.overview.visible && !Main.layoutManager.primaryMonitor?.inFullscreen && !dialogs();
            if (quiet) {
                this._wake();
                if (piece) {
                    this._host.status.prepare();
                    this._makeReady(true);
                    this._state.value = states[piece];
                    // every part of a page gets another style, once, when the keyboard focus comes to it
                    for (const page of [this._controls._appDisplay, this._controls._workspacesDisplay]) {
                        page.add_style_pseudo_class('focus');
                        page.remove_style_pseudo_class('focus');
                    }
                } else {
                    board.prepare();
                }
                piece++;
            }
            if (piece < states.length)
                this._rehearse(piece, quiet ? PAUSE_MS : ms * 2);
        });
    }

    // ---------- the overview, before anybody sees it ----------
    // GNOME makes its windows and thumbnails, lays them out and paints them for the first time all at the
    // step from the taskbar into the overview, in the middle of the movement. But when a finger comes down
    // at the edge nothing moves yet: so all that is done then, for the case that it will be a pull.
    _makeReady(painted) {
        if (!this._ready) {
            this._ready = true;
            Main.overview._gestureBegin(TRACKER);
            this._state.gestureInProgress = false;      // not before it is pulled, and GNOME may have a gesture of its own
            this._controls._thumbnailsBox._createThumbnails();
        }
        if (painted)
            this._veil(true);
    }

    // The layer of the overview is there, but not to be seen or touched: for a frame it is painted, all of it but
    // a pixel clipped away, and then it is transparent. If it were hidden, GNOME would forget the windows, and if it
    // were nearly transparent, every window would get a picture of its own, for which the memory has to be found first.
    _veil(on) {
        const {overviewGroup: layer} = Main.layoutManager;
        if (this._painting)
            global.stage.disconnect(this._painting);
        this._painting = 0;
        Shell.util_set_hidden_from_pick(layer, on);
        layer.opacity = 255;
        if (!on) {
            layer.remove_clip();
            return;
        }
        layer.set_clip(0, 0, 1, 1);
        layer.show();
        global.stage.queue_redraw();
        this._painting = global.stage.connect('after-paint', () => {
            global.stage.disconnect(this._painting);
            this._painting = 0;
            layer.opacity = 0;
            this._host.minis.prepare();
        });
    }

    // It is being shown now, by us or somebody else, and GNOME will take it away again.
    _arrive() {
        this._ready = false;
        this._veil(false);
        this._state.gestureInProgress ||= !!this._pulling;
    }

    // It will not be shown.
    _callOff() {
        if (!this._ready)
            return;
        this._state.value = 0;
        this._arrive();
        Main.layoutManager.overviewGroup.hide();
        this._controls._workspacesDisplay.hide();
        this._controls._thumbnailsBox._destroyThumbnails();
    }

    // ---------- the pull ----------
    get _overviewFrom() {
        return this._host.taskbar.height + OVERVIEW_AFTER;
    }

    // All along the edge: thumbs that hold the tablet do not reach the pill.
    _inZone(x, y) {
        const m = Main.layoutManager.primaryMonitor;
        if (!m)
            return false;
        const middle = Math.abs(x - m.x - m.width / 2) <= m.width * ZONE_SHARE / 2;
        const height = middle ? Math.max(ZONE_HEIGHT, this._shown > 0 ? this._host.taskbar.height : 0) : STRIP_HEIGHT;
        return y >= m.y + m.height - height;
    }

    _mayStart(x, y) {
        const modes = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;
        return this._active && !this._host.keyboardShown && !!(Main.actionMode & modes) && this._inZone(x, y);
    }

    get _delta() {
        const way = this._pan.get_accumulated_delta_abs();
        return [way.get_x(), way.get_y()];
    }

    // Up or to the side; everything else is for whoever is below.
    _recognize() {
        const [x, y] = this._delta;
        const from = this._pan.get_begin_centroid_abs();
        if (Math.abs(x) > Math.abs(y)) {
            const m = Main.layoutManager.primaryMonitor;
            this._way = 'aside';
            return !Main.overview.visible && from.y >= m.y + m.height - STRIP_HEIGHT;
        }
        this._way = 'up';
        return y < 0 || this._shown > 0;
    }

    _begin() {
        this._stop();
        this._pulling = this._way;
        const [x, y] = this._delta;
        // everything would jump by the way that it took to tell what is meant, so that does not count
        this._slop = clamp(this._pulling === 'aside' ? x : -y, -SLOP, SLOP);
        this._samples = [];
        this._frames = [];
        this._said = {behind: 0, rest: 0, at: 0, jump: 0, gc: false};       // for the log, see _note()
        this._late = this._rested = 0;
        this._host.strip.pill.ease({scale_x: 1.12, scale_y: 1.3, duration: 120});
        const {height} = this._host.taskbar;
        if (this._pulling === 'aside') {
            this._startTour();
        } else {
            const state = Main.overview.visible ? this._state.value : 0;
            this._base = state > 0 ? this._overviewFrom + state * OVERVIEW_SPAN : this._shown * height;
            this._from = Math.round(state);
            this._overview = Main.overview.visible;
            // if it is still closing, that is stopped now, and only we can bring it to an end; if it is not,
            // its windows are there, and GNOME would make them again
            if (Main.overview.visibleTarget)
                without(this._controls._workspacesDisplay, 'prepareToEnterOverview', () => Main.overview._gestureBegin(TRACKER));
            else if (this._overview)
                Main.overview._gestureBegin(TRACKER);
            else
                this._makeReady(false);
        }
        this._update();
    }

    _update() {
        if (!this._pulling)
            return;
        hush(HOLD_MS);
        const [x, y] = this._delta;
        const way = (this._pulling === 'aside' ? x : -y) - this._slop, same = way === this._samples.at(-1)?.[1];
        this._note(way);
        this._samples.push([now(), way]);
        while (this._samples.length > 2 && now() - this._samples[0][0] > 80)
            this._samples.shift();
        if (same)
            return;             // the first one comes twice, with 'recognize' too
        if (this._pulling === 'aside')
            this._aside(way);
        else
            this._pull(this._base + way);
    }

    // A finger that lies still sends no events: such a gap is no late frame, so it is taken out of the times (rest: the longest).
    // Of the longest real one the log says where it was (at: 0..1 the taskbar, 1..2 the windows, 2..3 the apps), how many px
    // everything jumped then, and whether it was the garbage collector.
    _note(way) {
        const t = now(), [t0, way0] = this._samples.at(-1) ?? [t, way], late = t - t0 - FRAME_MS, said = this._said;
        const jump = Math.round(Math.abs(way - way0));
        if (late > FRAME_MS && jump < REST_PX + late * REST_SPEED) {
            this._rested += late;
            said.rest = Math.max(said.rest, Math.round(late));
        } else if (late > this._late) {
            this._late = late;
            const at = +(this._overview ? 1 + this._state.value : this._shown).toFixed(2);
            Object.assign(said, {at, jump, gc: collected > this._collected});
        }
        said.behind = Math.max(said.behind, Math.round(t - Clutter.get_current_event_time()));
        this._collected = collected;
        this._frames.push(t - this._rested);
    }

    // At the first step GNOME gives everything in the taskbar another shade, which nobody can tell from the one
    // before, but it takes longer than the rest of the step.
    _step(state) {
        without(Main.panel, 'add_style_pseudo_class', () => Main.overview._gestureUpdate(TRACKER, state));
    }

    // px/ms, over the last moments
    get _speed() {
        const [first, last] = [this._samples[0], this._samples.at(-1)];
        return last && now() - last[0] < REST_MS && last[0] > first[0] ? (last[1] - first[1]) / (last[0] - first[0]) : 0;
    }

    _pull(px) {
        const state = clamp((px - this._overviewFrom) / OVERVIEW_SPAN, 0, Math.min(2, this._from + 1) - HAIR);
        this._overview ||= state > 0;
        if (this._overview)
            this._step(Math.max(HAIR, state));
        this._pulled = px;
        this._show(clamp(px / Math.max(1, this._host.taskbar.height), 0, 1));
    }

    _end(cancelled) {
        const way = this._pulling;
        if (!way)
            return;
        const speed = cancelled ? 0 : this._speed;
        hush(0);
        hush();         // until the first frame of what follows
        tell(way === 'aside' ? 'aside' : 'pull', this._said, this._frames);
        this._host.strip.pill.ease({scale_x: 1, scale_y: 1, duration: 160});
        if (way === 'aside') {
            this._land(cancelled ? 0 : this._offset + speed * AHEAD_MS, speed);
            this._pulling = null;
            return;
        }
        const meant = this._pulled + speed * AHEAD_MS;
        const {height} = this._host.taskbar;
        let open = cancelled ? this._base >= height / 2 : meant > height * 0.6;
        if (this._overview) {
            this._overview = false;
            const states = px => (px - this._overviewFrom) / OVERVIEW_SPAN;
            let goal = cancelled ? this._from : clamp(Math.round(states(meant) + 0.15), 0, Math.min(2, this._from + 1));
            if (goal > this._from && states(this._pulled) - this._from < OVERVIEW_LEAST / OVERVIEW_SPAN)
                goal = this._from;
            const left = Math.abs(goal - this._state.value) * OVERVIEW_SPAN;
            const ms = clamp(speed ? 3 * left / Math.abs(speed) : SLOW_MS, FAST_MS, SLOW_MS);
            Main.overview._gestureEnd(TRACKER, ms, goal);
            hush(ms);
            open ||= goal > 0;
        }
        this._pulling = null;
        this.open(open, speed);
    }

    // ---------- from app to app ----------
    // They stand side by side as their icons do, so that the mark under these runs the way they come.
    _startTour() {
        const workspace = global.workspace_manager.get_active_workspace(), {minis} = this._host;
        // a dialog goes along with its window
        const windows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, workspace)
            .filter(w => !w.minimized && !root(w).skip_taskbar)
            .filter((w, i, all) => all.findIndex(other => root(other) === root(w)) === i);
        const front = windows.find(w => w === global.display.focus_window) ?? windows[0];
        const place = new Map(windows.map(w => [w, minis.indexOf(w)]));
        windows.sort((v, w) => place.get(v) - place.get(w) || root(v).get_stable_sequence() - root(w).get_stable_sequence());
        this._tour = {windows, at: Math.max(0, windows.indexOf(front))};
        this._moved = new Map();        // every window actor we touch, with its opacity
        for (const actor of global.get_window_actors()) {
            if (actor.is_destroyed() || actor.meta_window.get_window_type() === Meta.WindowType.DESKTOP)
                continue;
            actor.remove_all_transitions();     // a window that is just opening is all there now
            this._moved.set(actor, actor.opacity);
            actor.connectObject('destroy', () => this._moved?.delete(actor), this);
        }
        this._offset = 0;
        this._aside(0);
    }

    // The window at this step of the tour and everything that belongs to it.
    _actorsAt(step) {
        const window = this._tour.windows[this._tour.at + step];
        return window ? [...this._moved.keys()].filter(a => a.meta_window && root(a.meta_window) === root(window)) : [];
    }

    _aside(px) {
        const {width} = Main.layoutManager.primaryMonitor;
        const step = px > 0 ? -1 : 1;       // to the right comes the one that is to the left
        const next = this._actorsAt(step), here = this._actorsAt(0);
        this._offset = px;      // what the finger did: from there it goes back the same soft way
        if (!next.length)
            px = Math.sign(px) * width * 0.12 * (1 - 1 / (1 + Math.abs(px) / (width * 0.12)));
        for (const [actor, opacity] of this._moved) {
            const at = here.includes(actor) ? px : next.includes(actor) ? px + step * (width + GAP) : null;
            actor.translation_x = at ?? 0;
            actor.opacity = at === null ? 0 : opacity;
        }
        const {windows, at} = this._tour, there = next.length ? windows[at + step] : null;
        this._host.strip.aside(px, there, px + step * (width + GAP));
        if (windows[at])
            this._host.minis.between(windows[at], there, Math.abs(px) / (width + GAP), step);
    }

    _land(meant, speed) {
        const {width} = Main.layoutManager.primaryMonitor;
        const step = this._offset > 0 ? -1 : 1;
        const go = this._actorsAt(step).length > 0 && meant * -step > width * 0.25;
        const from = this._offset, to = go ? -step * (width + GAP) : 0;
        const ms = clamp(speed ? 3 * Math.abs(to - from) / Math.abs(speed) : SLOW_MS + 60, FAST_MS + 40, SLOW_MS + 60);
        this._animate(ms, t => this._aside(lerp(from, to, t)), () => {
            const {_tour: tour} = this;
            const window = go ? tour.windows[tour.at + step] : null;
            this._endTour(window);
            if (window?.get_compositor_private())       // it may have been closed meanwhile
                Main.activateWindow(window);
        }, 'landing');
    }

    _endTour(window = null) {
        if (!this._moved)
            return;
        for (const [actor, opacity] of this._moved) {
            actor.disconnectObject(this);
            actor.set({translation_x: 0, opacity});
        }
        this._moved = null;
        this._host.strip.settle(window);
        this._host.minis.settle();
    }
}
