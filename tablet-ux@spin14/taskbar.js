// The taskbar (dash-to-panel) while it serves as a dock: below the screen until it is pulled out,
// above the windows, which never get resized for it.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const GROUND = '#222226';       // GNOME's, behind the windows in the overview; the keyboard has it too
const CLEAR = 'rgba(34, 34, 38, 0)';    // the same, but not to be seen; on the way to a clear black it would get darker first
const GROUND_MS = 250;
const AIR = 16;                 // px on either side of the picture in an icon: while no more is cut off, nothing is lost

/** Is there a full-screen window, with nothing over it? GNOME's own rule, which it applies too late for us. */
export const covered = () => Main.sessionMode.hasWindows && !Main.layoutManager._inOverview &&
    !!Main.layoutManager.primaryMonitor?.inFullscreen;

/** How far below the upper edge of a thing its line is: the baseline of a text, else the middle of what it shows. */
export function foot(actor) {
    if (actor instanceof Clutter.Text)
        return actor.get_layout().get_baseline() / Pango.SCALE / actor.get_resource_scale();
    const picture = actor instanceof St.Icon ? actor.get_first_child() : null;
    return picture ? picture.y + picture.height / 2 : actor.height / 2;
}

export class Taskbar {
    /** onRebuilt(): dash-to-panel has made itself a new panel, or is gone. */
    constructor(onRebuilt) {
        this._onRebuilt = onRebuilt;
        this._taken = false;
        this._shown = 1;
        this._awake = false;
        this._stale = false;
        this._box = null;           // what we have moved
        this._source = null;        // tells about new panels
        this._current = null;       // the row of icons that is up to date, see _catchUp()
        Main.extensionManager.connectObject('extension-state-changed', () => this._look(), this);
        this._look();
    }

    destroy() {
        this.give();
        Main.extensionManager.disconnectObject(this);
        this._source?.disconnectObject(this);
        this._source = null;
    }

    // At a login dash-to-panel is turned on after us, and the user may turn it off and on.
    _look() {
        const source = global.dashToPanel ?? null;
        if (source === this._source)
            return;
        this._source?.disconnectObject(this);
        this._source = source;
        source?.connectObject('panels-created', () => this._onPanels(), this);
        this._onPanels();
    }

    _onPanels() {
        this._stale = false;
        if (this._taken)
            this.take(this._shown);
        this._onRebuilt();
    }

    get _panel() {
        const panels = global.dashToPanel?.panels ?? [];
        return panels.find(p => p.isPrimary) ?? panels[0] ?? null;
    }

    get actor() {
        return this._panel?.panelBox ?? null;
    }

    get height() {
        return this.actor?.height ?? 0;
    }

    // Another version of dash-to-panel may look different inside. Then we do without its icons.
    _ask(question) {
        try {
            return question();
        } catch (e) {
            if (!this._warned)
                console.warn('tablet-ux: the icons of the taskbar are not as expected:', e.message);
            this._warned = true;
            return null;
        }
    }

    /** What is open, in the order of its icons: [{key, app, windows}]; the key is the app, or the window if each has an icon. */
    get apps() {
        const {taskbar} = this._panel ?? {}, first = app => Math.min(...app.get_windows().map(w => w.get_stable_sequence()));
        return this._ask(() => taskbar?.getAppInfos().filter(({windows}) => windows.length)
            .flatMap(({app, windows}) => taskbar.isGroupApps ? {key: app, app, windows} : windows.map(w => ({key: w, app, windows: [w]})))) ??
            Shell.AppSystem.get_default().get_running().sort((a, b) => first(a) - first(b))
                .map(app => ({key: app, app, windows: app.get_windows()}));
    }

    /**
     * Its icons, and where they are when it is out: [{app, window, cell, icon, mark: actors, color: of the mark,
     * box: {x, y, size}, line: {x, width}}]; x and y of the box are those of its middle, which may be out of sight, see span.
     */
    get icons() {
        const {taskbar, panelBox: box} = this._panel ?? {};
        if (!taskbar || !box.visible)
            return [];
        box.get_allocation_box();       // GNOME lays it out now, if it has to
        const place = actor => [...actor.get_transformed_position(), ...actor.get_transformed_size()];
        return this._ask(() => taskbar._getAppIcons().filter(i => i.icon._iconBin.child).map(i => {
            const [x, y, size] = place(i.icon._iconBin.child), [left, , width] = place(i._container);
            const {scale_x: scale, translation_y: up} = i._container;      // where it stands meanwhile, see _stand() in minis.js
            return {
                app: i.app, window: i.window, cell: i._container, icon: i.icon._iconBin, mark: i._focusedDots, line: {x: left, width},
                box: {x: x + size / 2, y: y + size / 2 - box.translation_y - up, size: size / (scale || 1)},
                color: () => this._ask(() => i._getRunningIndicatorColor(true)),
            };
        })) ?? [];
    }

    /** From where to where its icons are in sight, and over how many px they fade away at either end, see bring(). */
    get span() {
        const {taskbar} = this._panel ?? {};
        return taskbar && this._ask(() => {
            const list = taskbar._scrollView, [x] = list.get_transformed_position();
            return [x, x + list.width, ...[taskbar._fadeLeft, taskbar._fadeRight].map(fade => fade.visible && list._dtpFadeSize || 0)];
        }) || [-Infinity, Infinity, 0, 0];
    }

    /**
     * There may be more icons than there is room for, above all when the screen is upright. dash-to-panel begins with the first and lets the
     * last ones fade away, even that of the app in front. So its list is moved until this one is clear of that, just as
     * it is for an icon under the mouse; and if only the air at the two ends is too much, both give half of it.
     */
    bring(app, window) {
        const {taskbar} = this._panel ?? {}, icon = this.icons.find(i => i.app === app && (!i.window || i.window === window));
        this._ask(() => {
            const {hadjustment: list, _dtpFadeSize: fade = 0} = taskbar._scrollView, {value, upper, page_size: page} = list, over = upper - page;
            if (over > 2 * AIR && icon) {
                const [x0, x1] = this.span, {x, width} = icon.line, room = fade + AIR / 2;
                list.value = Math.max(value + x + width + room - x1, Math.min(value, value + x - room - x0));
            } else if (over > 0 && over <= 2 * AIR) {
                list.value = over / 2;
            }
            taskbar._maybeUpdateScrollviewFade();
        });
    }

    /**
     * Its clock and what it says about the computer, and where they are when it is out: {clock, icon and percent: of the
     * battery, signs: the others, from the right to the left, language: of the keys, all: the button for all apps}, each {actor, x, y,
     * width, height}; what is not there is null.
     */
    get status() {
        const {actor: box} = this, {dateMenu, quickSettings, keyboard} = Main.panel.statusArea;
        if (!box?.visible)
            return {};
        box.get_allocation_box();       // GNOME lays it out now, if it has to
        const there = actor => {
            if (!actor?.mapped || !box.contains(actor))
                return null;
            const [x, y] = actor.get_transformed_position(), {width, height} = actor;
            return {actor, x, y: y - box.translation_y, width, height, foot: foot(actor)};
        };
        return this._ask(() => {
            const {_system: power, _indicators: all} = quickSettings;
            return {
                clock: there(dateMenu._clockDisplay.clutter_text), icon: there(power._indicator), percent: there(power._percentageLabel.clutter_text),
                signs: [dateMenu._indicator, ...all.get_children()].filter(sign => sign !== power).map(there).filter(sign => sign).reverse(),
                language: there(Object.values(keyboard?._indicatorLabels ?? {}).find(label => label.visible)?.clutter_text),
                all: there(this._panel.taskbar?._showAppsIcon?.icon?.icon),
            };
        }) ?? {};
    }

    _reserve(box, on) {
        const at = box ? Main.layoutManager._findActor(box) : -1;
        if (at < 0)
            return;
        const tracked = Main.layoutManager._trackedActors[at];
        tracked.affectsStruts = on;
        // Over a full-screen window GNOME would hide it as soon as it has come out. dash-to-panel
        // turns this on again after every overview, so it must not get through.
        Object.defineProperty(tracked, 'trackFullscreen', {
            configurable: true, enumerable: true, ...(on ? {writable: true, value: true} : {get: () => false, set() {}}),
        });
    }

    // The box is GNOME's own, for its bar at the top: without dash-to-panel, which is turned off
    // before us when the screen is locked, it has to be where GNOME expects it.
    _putBack() {
        const box = this._box;
        this._box = null;
        box?.disconnectObject(this);
        box?.set({translation_y: 0, visible: !covered()});
        this._reserve(box, true);
        this._catchUp();
    }

    // dash-to-panel makes itself new panels from time to time.
    _own() {
        const {actor: box, _panel: panel} = this;
        if (box !== this._box) {
            this._putBack();
            this._box = box;
            box?.connectObject('destroy', () => (this._box = null), this);
        }
        this._reserve(box, false);
        if (!panel)
            return;
        // a finger on its empty part would drag the maximized window away
        panel._getDraggableWindowForPosition = () => null;
        // where only air is cut off nothing has to fade, see bring()
        const {dynamicTransparency: look, taskbar} = panel;
        if (taskbar) {
            taskbar._maybeUpdateScrollviewFade = () => {
                const {value, upper, page_size: page} = taskbar._scrollView.hadjustment;
                taskbar._fadeLeft.visible = value > AIR;
                taskbar._fadeRight.visible = value + page < upper - AIR;
            };
        }
        // one ground for all that lies below the apps: the overview comes up out of it
        if (look && !Object.hasOwn(look, '_setBackground')) {
            look._setBackground = () => {
                look.currentBackgroundColor = `${GROUND}; background-gradient-end: ${CLEAR};`;  // icons fade into it where there are too many
                panel.set_style(`background-color: ${GROUND}; transition-duration: ${GROUND_MS}ms;`);
            };
            look._setBackground();
        }
    }

    /** Tablet mode: it is ours now, and hidden. */
    take(shown = 0) {
        this._taken = true;
        this._own();
        this.show(shown);
    }

    /** Laptop mode: back to where it was. */
    give() {
        if (!this._taken)
            return;
        this._taken = this._awake = false;
        this._shown = 1;
        const {_panel: panel} = this, look = panel?.dynamicTransparency;
        delete panel?._getDraggableWindowForPosition;
        delete panel?.taskbar?._maybeUpdateScrollviewFade;
        if (look && delete look._setBackground)
            look._setBackground();
        this._putBack();
        if (this._stale)
            this.rebuild();
    }

    /** 0: below the screen, 1: in place. */
    show(p) {
        this._shown = p;
        const box = this.actor;
        if (box !== this._box)
            this._own();
        if (!box)
            return;
        const on = p > 0 || this._awake, {taskbar = null} = this._panel;
        box.translation_y = box.height * (1 - p);
        box.visible = on;
        if (on && taskbar !== this._current)
            this._catchUp();
        this._current = on ? taskbar : null;
    }

    // While it is away dash-to-panel does not learn which apps have been opened and closed. It would do so a frame
    // after it has been shown, and let their icons grow and shrink just while ours fly there. When it begins it
    // does neither. After 20 s it does learn it, but cannot measure the new icons: the marks under them are too short.
    _catchUp() {
        const {taskbar} = this._panel ?? {};
        if (!taskbar)
            return;
        taskbar._shownInitially = false;
        this._ask(() => {
            taskbar._redisplay();
            taskbar._getAppIcons().filter(i => i._containerSize < i._container.get_preferred_width(-1)[1]).forEach(i => i._settingsChangeRefresh());
            taskbar._maybeUpdateScrollviewFade();
        });
    }

    /** About to be needed: it is ready then, though still below the screen. That takes some frames. */
    wake(on) {
        this._awake = on;
        this.show(this._shown);
    }

    /**
     * Keeps it from rebuilding itself when the screen turns: that takes 100 ms, and it cannot be
     * seen anyway. Returns a function that ends this; rebuild() has to be called at a good moment.
     */
    hold() {
        const monitors = global.backend.get_monitor_manager();
        const handlers = Object.values(this._panel?.panelManager?._signalsHandler?._storage ?? {})
            .flat().filter(h => Array.isArray(h) && h[0] === monitors).map(([, id]) => id);
        handlers.forEach(id => GObject.signal_handler_block(monitors, id));
        const [w, h] = global.display.get_size();
        return () => {
            handlers.forEach(id => {
                if (GObject.signal_handler_is_connected(monitors, id))
                    GObject.signal_handler_unblock(monitors, id);
            });
            const [w1, h1] = global.display.get_size();
            this._stale ||= handlers.length > 0 && (w !== w1 || h !== h1);
        };
    }

    /** It still has the shape of the screen before the turn. */
    get stale() {
        return this._stale;
    }

    rebuild() {
        this._stale = false;
        try {
            this._panel?.panelManager._reset();
        } catch (e) {
            console.error('tablet-ux: the taskbar could not be rebuilt:', e);
        }
    }
}
