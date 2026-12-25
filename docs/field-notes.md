# Field notes

What GNOME Shell, mutter, GJS, Dash to Panel and some apps really do when it comes to touch, the on-screen keyboard, text fields, turning the screen and taking pictures of it. We met all of this while writing the extension. These notes are for people who write extensions themselves. None of it is official, and all of it can change with the next version.

Seen with GNOME Shell 51.1, mutter 51.1, GJS 1.90.2, Dash to Panel 74, GTK 4.24.2, IBus 1.5.35 (beta 2), libinput 1.32.0 and iio-sensor-proxy 3.9, on Fedora 45 in December 2026. It was one laptop: Wayland, Intel UHD graphics, 1920 × 1200 at 75 Hz, scale 1.25.

*Source* names the function where you can read it. *Measured* means that we saw it and did not find the reason in a source: take that as an observation, not as a rule. A file in brackets, like (`picture.js`), is one of this extension, where you can see a way round it.

## Calls that crash the shell

An extension runs inside the compositor. If it crashes, all windows are gone. These calls look harmless in JavaScript, but the introspection data does not describe them well enough, so GJS frees what it should not, or C reads beyond the end of an array.

### `Clutter.Text.get_font_description()`

By the introspection data the result belongs to the caller, so GJS frees it. In truth it belongs to the label, and the shell crashes when the text changes the next time. With a clock that is the next full minute. Read `font_name`, or `get_theme_node().get_font()` of an `St` widget. Source: `clutter_text_get_font_description()`.

### `Clutter.PaintNode.add_texture_rectangles()` and `add_rectangles()`

The length of the array is passed on as the number of rectangles, but C takes eight numbers for each of them, or four in `add_rectangles()`. So it reads far beyond the end. Call `add_texture_rectangle()` once for every rectangle. Source: `clutter_paint_node_add_texture_rectangles()`.

### `Clutter.Stage.read_pixels()` and `Cogl.Pipeline.set_uniform_float()`

Their arrays have no length in the introspection data. To get at pixels, `Shell.Screenshot.composite_to_stream()` writes a texture into a stream, as PNG. For uniforms, `set_uniform_float(name, components, values)` of a `Clutter.ShaderEffect` knows the length. There is no `Shell.GLSLEffect` in 51: make a subclass of `Clutter.ShaderEffect` and return a `Cogl.Snippet` from `vfunc_get_static_snippet()`.

### `run_dispose()` on a `Cogl.Texture`

It looks like the way to give the memory back at once. But the texture is disposed of again when it is freed, and the second time reads a pointer that the first one has cleared. Keep your textures and paint into them again, as `picture.js` does. Source: `cogl_texture_dispose()`, `cogl_texture_2d_gl_dispose()`.

### A picture of the stage, with everything that lies beside it

`Clutter.Stage.paint_to_framebuffer()` leaves nothing out: it paints every actor that is shown, even far outside the picture. A closed keyboard below the edge of the screen was about 240 draw calls. While another program was drawing too, the Intel chip hung now and then (`GPU HANG` in the kernel's log). Hide what cannot be seen, or give it an effect that does not paint it there (`Elsewhere` in `picture.js`); since then it has not happened again. Source: `clutter_stage_paint_to_framebuffer()`. The hang is measured.

## JavaScript in the shell

### An animation that nobody holds may never end

The frame clock takes no reference to a `Clutter.Timeline`. If yours is only in a local variable, the garbage collector can take it while it plays, and `completed` never comes. Keep it in a field, and give everything that waits for it a second way out. Source: `clutter_frame_clock_add_timeline()`, `clutter_timeline_finalize()`.

### Garbage collection takes a frame, or three

It took 12 to 14 ms with a heap of 8 MB and 37 to 52 ms with 60 MB, about ten seconds after something had been let go of. It runs at the lowest priority. So an idle source at `GLib.PRIORITY_LOW - 1` that sleeps for half a millisecond and returns `GLib.SOURCE_CONTINUE` keeps it away while something moves (`hush()` in `scene.js`). Measured.

### Only the garbage collector frees textures

For JavaScript a picture of the screen is a tiny object. For the graphics chip it is 9 MB, and after some changes of the screen in a row it was half a gigabyte. Use your textures again. Measured.

### Turning one extension off restarts others

GNOME also turns off all extensions that were turned on after it, and then turns them on again. The lock screen turns extensions off as well. So `disable()` is called far more often than anybody clicks. What has to survive that belongs in a variable of the module. Source: `ExtensionManager._callExtensionDisableWithRebase()`.

### An update that does not exist

If *Extensions* or *Extension Manager* is installed, the shell asks extensions.gnome.org after every login and once a day for updates of everything in the user's extension folder, also of what never came from there. When one of them has an update, the site says so of all of them (measured in December 2026). The shell then tries to download yours, too, and the journal says `Error while downloading update for extension …: (Unexpected response: Not Found)`. That does no harm as long as nobody publishes an extension with the same UUID there. If somebody did, the shell would put it in the place of yours at the next login. The site only looks at extensions that have a `version` in their `metadata.json`, so leave that out; `version-name` is only for people to read. Source: `checkForUpdates()` in `extensionDownloader.js`, `_installExtensionUpdates()` in `extensionSystem.js`.

### The newest "later" runs first

`global.compositor.get_laters().add()` puts a callback in front of the others of its type. Two of yours for the same moment run in the opposite order. Source: `meta_laters_add()`.

### Deferred work waits for up to 20 seconds

Work queued with `Main.queueDeferredWork()` for an actor that is not mapped is done when the actor is shown, or after 20 s. So hidden things are out of date, and catch up in the very frame in which they appear. If they are to be animated, show them a little earlier, out of sight. Source: `queueDeferredWork()`.

## Touch

### A gesture takes a touch away from everybody

When a `Clutter.Gesture` is recognised, the handlers of all actors get nothing more of its touches, not even their end. If you must know when a finger is lifted, use `Clutter.Event.add_filter(null, handler)` and later `Clutter.Event.remove_filter(id)`: a filter sees every event before the actors do (`touches.js`). Source: `clutter_sprite_remove_all_actors_from_chain()`, `_clutter_event_process_filters()`.

### An event sequence is no key

`event.get_event_sequence()` returns a new object every time, so a `Map` never finds it again. Use `event.get_event_sequence().get_slot()`, which is a number. Measured.

### A resting finger is silent

A finger that lies still sends no events, so gaps between events say nothing about dropped frames. The signal `after-paint` of the stage does: `frame.get_cogl_frame_info().get_presentation_time_us()` is the time at which its frame was shown. Measured.

### An X11 app takes a touch where its window really is

For a Wayland app mutter works out the place of a touch with all transformations of the window actor. For an X11 app it only subtracts the position of the window. So when you scale a window actor or move it with `translation_y`, touches land in the wrong place in X11 apps. Cover the window for that time. Source: `meta_xwayland_surface_get_relative_coordinates()`, `meta_wayland_actor_surface_get_relative_coordinates()`.

## GNOME's on-screen keyboard

### It comes and goes

`Main.keyboard.keyboardActor` is often null. Unless the keyboard is switched on in the accessibility settings, it exists only in touch mode, and only while a touchscreen is the device used last. A mouse destroys it. Ask for it every time, and listen to its `destroy`. Source: `KeyboardManager._syncEnabled()`.

### A keyboard that exists keeps its old handlers

It binds its signal handlers when it is made. If you override one of them on `Keyboard.prototype` later, like `_onKeyFocusChanged()` or `_relayout()`, the old one still runs. Methods that are called through `this` use your version. So override first, then let GNOME make a new keyboard (`_renew()` in `keyboard.js`). Source: `Keyboard._init()`, `Keyboard._setupKeyboard()`.

### It closes when the key focus moves inside the shell

If the key focus goes to anything in the shell that is not a `Clutter.Text`, the keyboard closes, for example when you grab the focus for an actor of your own. Source: `Keyboard._onKeyFocusChanged()`.

### It opens and closes 300 ms late

`open()` and `close()` wait that long before they do anything. `open(true)` and `close(true)` act at once. Source: `Keyboard.open()`, `KEYBOARD_REST_TIME`.

### The second symbol in a row is a letter

In fields that want capitals at the beginning of sentences, the keyboard turns back to the letters after every character. Apps made with Chromium want that in all their fields (measured). Override `_updateLevelFromHints()` so that it does nothing while the symbols are shown. Source: `Keyboard._updateLevelFromHints()`.

### There is no key for emoji

`Keyboard._shouldShowEmoji()` reads `this._purpose`, but only the `KeyboardController` has a purpose. And if you bring the key back, the section of emoji that is shown is not marked, because `EmojiPager` declares three integers for its signal `page-changed` and sends a string first. Both can be put right from outside (`keyboard.js`). Source: the two places named.

### A destroyed keyboard goes on answering

It never disconnects its handler for `surrounding-text-set` from `Main.inputMethod`. Disconnect `_surroundingTextId` yourself on `destroy`. Source: `Keyboard._onDestroy()`.

### Fast typing loses letters

The keys are buttons, and a press is lost while another key is still held. Two thumbs do that all the time. Our keys are followed by one handler for all fingers instead (`fingers.js`). Measured.

## Text fields

### Of two commits in a row only the last one arrives

The text-input protocol keeps one pending text until `done`, and mutter sends `done` from an idle source. So if you call `Main.inputMethod.commit()` twice in one turn of the main loop, the app gets the second text only. Collect the text, and send the next part from an idle source of a lower priority: mutter's is 1, we take 5 (`keys.js`). Source: `meta_wayland_text_input_focus_commit_text()`, `meta_wayland_text_input_focus_defer_done()`.

### The caret comes with the next frame, and without your transformations

When an app tells its caret, mutter passes that on with the next commit of the app's surface. The place is worked out as if the window actor were neither moved with `translation_y` nor scaled. If you move windows for the keyboard, correct it yourself. Source: `update_cursor_location()`, `meta_wayland_surface_get_absolute_coordinates()`.

### X11 apps go another way

With an X11 app in front, `Main.inputMethod.currentFocus` is null, and text goes to the app as key events. Its caret comes from IBus: the shell's `IBusManager` has the signals `focus-in`, `focus-out` and `set-cursor-location`. The place is in the coordinates of the app, and `window.protocol_to_stage_rect()` turns it into yours. Meanwhile `content_purpose` still says what the last Wayland field wanted, so an X11 app may get a keyboard for digits. Source: `KeyboardController.commit()`, `FocusTracker`, `clutter_input_method_focus_out()`.

### A request for the keyboard can get stuck

Mutter carries out `show_input_panel` only when the app commits the state of its text field. GTK 4 asks at every tap, but then often has nothing else to tell, so the request waits for the next key or the next move of the caret (measured). Source: `text_input_show_input_panel()`, `text_input_commit_state()`.

### What apps tell after a tap

| App | What we measured |
|---|---|
| GTK 4.24.2 | The height of its caret can be that of the whole field. When a modal dialog closes, the field has the focus again, but the input method is not told. |
| Firefox 162.0.2 | It asks for the keyboard about 78 ms after the tap, even for a field that is about to lose the focus. First it tells an empty place, or the caret of the field before. |
| Chromium, in an Electron app | It answers after 10 to 14 ms. It wants capitals everywhere. |
| Qt 6, in a chat app | It tells the caret only when a field gets the focus, often in the wrong place, and nothing when the caret moves. |
| VTE, in a terminal | The whole window is one text field with the purpose `TERMINAL`. The caret stays where it is, wherever you tap. |

So no single message is enough. We ask two questions after a tap: does a text field have the focus now, and is its caret near the finger? If nobody tells the caret, we look for it in a picture of the screen (`caret.js`, `sight.js`).

## Windows

### A window can open maximised from its first frame

A `Meta.Window` has the signal `configure`. If `config.get_is_initial()` is true, call `config.set_maximize_flags(Meta.MaximizeFlags.BOTH)`, and the app never draws itself in the small size. We use it for Wayland windows. GTK 4 takes it back once, right after its first commit, so maximise the window again then (`mode.js`; measured). Source: `meta_window_emit_configure()`.

### A place given right after `unmaximize()` is lost

On Wayland the window gets its old size only when the app has answered, and that answer overwrites a `move_resize_frame()` that came before. Call it again when the new size has come. Measured.

### A new size is not a new picture

After `size-changed` an app may still show its old content. An X11 window has its new size at once: compare `get_buffer_rect()` with the size of the surface, the first child of the window actor. Firefox draws on a surface of its own and shows its new layout 45 to 160 ms after the new size. Measured.

### `Main.wm.skipNextEffect()` does not forget

If the window has no effect now, the next one is skipped, whenever that comes. Remove the actor from `Main.wm._skippedActors` after your change. Source: `WindowManager.skipNextEffect()`.

### Struts that come too late are a second change of size

When the screen changes, mutter sends `monitors-changing`, gives the windows their new sizes and then sends `monitors-changed`. If you set your struts at the last one, all apps lay themselves out twice. Set them at the first: `global.display.get_monitor_geometry()` has the new size by then. Source: `meta_monitor_manager_notify_monitors_changed()`.

### Struts are read before the layout

`LayoutManager` works out the struts of its actors before the next layout, so it sees the old place of an actor that you have just moved. Call `actor.get_allocation_box()` first, which does the layout now. A `translation_y` counts too: a panel that you slide out takes its strut along. Source: `LayoutManager._updateRegions()`.

## Turning the screen

### When mutter turns it

It does so while `panel-orientation-managed` of `global.backend.get_monitor_manager()` is true: there are an accelerometer and a built-in screen, and touch mode is on. Touch mode needs a touchscreen. If there is a tablet switch, the switch decides; if not, touch mode is on when there is no mouse or touchpad. When the property becomes false, mutter tells you first and then turns the screen back to normal, all in one call. Source: `update_panel_orientation_managed()`, `update_touch_mode()`.

### Turning it yourself

There is no switch for that. But mutter's own handlers for `orientation-changed` and `sensor-active` of `global.backend.get_orientation_manager()` can be found with `GObject.signal_handler_find()`, before you connect any of yours, and blocked. Then `ApplyMonitorsConfig` of `org.gnome.Mutter.DisplayConfig` turns the screen, with method 1, temporary. Unblock the handlers in `disable()` (`display.js`). Source: `handle_orientation_change()`.

### Not while GNOME asks "Keep these display settings?"

When a configuration comes over D-Bus, mutter puts the present one on its list of earlier ones. If you send one while the question is open, *Revert Settings* goes back to the settings in question instead of those before them. The signal `confirm-display-change` of the monitor manager tells you that GNOME is asking. Source: `meta_monitor_config_manager_set_current()`, `restore_previous_config()`.

### The overview closes

At every `monitors-changed` the overview hides itself, with its animation. Between `St.Settings.get().inhibit_animations()` and `uninhibit_animations()` it does so at once. Source: `Overview._relayout()`.

### A tablet switch that disappears while it is on

If you simulate the switch with `uinput`: mutter remembers the last state and does not reset it when the device goes. The next switch then counts as on from the start. Turn it off before you destroy the device. Source: `meta_seat_impl_remove_device()`.

### An accelerometer that says too much is not asked any more

If you simulate one with `uinput`: iio-sensor-proxy reads it every 0.7 s, but after the first `change` event of udev it never reads it by itself again. So do not send any. Measured.

## Pictures and effects

### Do the layout first

`paint_to_framebuffer()` does no layout. A window with a new size is painted in the old one, and an actor that never had a place is painted at infinity. `Main.layoutManager.uiGroup.queue_relayout()` and then `get_allocation_box()` lay out everything that waits. Source: `clutter_actor_get_allocation_box()`.

### After a window has moved, there is a black hole

What windows hide of the wallpaper is worked out at the start of a frame and then not painted. If you move or hide a window and take a picture at once, there is nothing where it was. Wait for one `after-paint`. Source: `meta_compositor_real_before_paint()`, `meta_cullable_cull_unobscured()`.

### An offscreen effect at 125 % paints 2.56 times the pixels

It rounds the scale of the screen up, so 1.25 becomes 2. If your actor returns 1 from `vfunc_calculate_resource_scale()`, is as large as the screen in pixels and is shown smaller, there is one pixel for each of the screen (`Sheet` in `grow.js`). The effect also keeps its picture until something inside the actor asks to be drawn anew. Source: `clutter_offscreen_effect_pre_paint()`.

### A clone loses its icons

If the source of a `Clutter.Clone` has been away from the screen, the clone shows its texts but not its `St.Icon`s, until you call `clone.queue_relayout()`. Measured.

### A full-screen window can pass you by

It may go straight to the display, past everything that lies over it. Call `global.compositor.disable_unredirect()` before you show something there and `enable_unredirect()` afterwards, always in pairs. Source: `meta_compositor_disable_unredirect()`.

## The overview

### Moving it by hand

If you set `_stateAdjustment` of the `ControlsManager` to a value between two states, every frame logs "Expected an object of type ClutterActorBox". Set its `gestureInProgress` to true for as long as you move it. Source: `ControlsManagerLayout.vfunc_allocate()`.

### Every state gives everything new styles, twice

At each whole state the overview takes the key focus for all of itself and then passes it on. Everything inside gets new styles both times, which took 28 ms (measured). `grab_key_focus` can be replaced on this one object (`dock.js`). Source: `ControlsManager._update()`.

### Nearly invisible is expensive

If you want the overview painted before anybody sees it, do not give it an opacity of 1. Below 255, every window preview is painted through a picture of its own, 9 MB each: 12 to 15 ms, and once 128. A clip of one pixel does the same in 3 ms. Source: `WindowPreview` has `offscreen_redirect: AUTOMATIC_FOR_OPACITY`. The times are measured.

## Dash to Panel 74

### It is made anew when the screen changes

At every `monitors-changed` it destroys all its panels and makes them again. That takes about 100 ms and closes an open menu (measured), and all your references to its actors are stale. It then emits `panels-created` on `global.dashToPanel`: look at `global.dashToPanel.panels` again. Source: `_reset()` in `panelManager.js`.

### A hidden taskbar does not know which apps are open

It uses deferred work, see above. Apps that were opened or closed meanwhile appear when it is shown, or up to 20 s later. Source: `taskbar.js`.

### It cuts the overview off where the panel begins

It takes the height of a panel at the lower edge from the space of the overview, and GNOME's `ControlsManager` paints nothing outside its space. So if you let the panel slide away while the overview is open, a dark gap opens between the two. Set `clip_to_allocation` of the `ControlsManager` to false for that time (`dock.js`). Source: `_adaptAlloc()` in `overview.js`, `ControlsManager._init()`.

### It sets `trackFullscreen` again

After every overview it sets `trackFullscreen` of its panel to true, whatever another extension has set there. Source: `_adjustForOverview()` in `panel.js`.

### Its main panel lies in GNOME's own box

That is `Main.layoutManager.panelBox`. When Dash to Panel is turned off, GNOME's top bar is in there again. So if you have moved or hidden the box, put it back. Source: `panelManager.js`.

## A second GNOME Shell for testing

A mistake in an extension can end your whole session. So try it in a second shell that runs beside the real one, without a screen, on its own bus and with its own settings. We did this on Fedora 45, which uses dbus-broker. What is printed here is a short form of our scripts. It has been read through, but not run in this form.

All of it lives in one folder. Set `T` in every terminal that you use:

```sh
export T=$HOME/test-shell
mkdir -p $T/bin $T/home $T/config/glib-2.0/settings $T/data/gnome-shell/extensions
```

### 1. A bus

`$T/bus.conf`:

```xml
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
  "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <policy context="default">
    <allow send_destination="*"/>
    <allow own="*"/>
    <allow receive_sender="*"/>
    <deny send_destination="org.freedesktop.DBus" send_interface="org.freedesktop.DBus"
      send_member="UpdateActivationEnvironment"/>
  </policy>
</busconfig>
```

Start it in a terminal of your real session, because the launcher talks to systemd over the real bus:

```sh
rm -f $T/bus
systemd-socket-activate -E XDG_RUNTIME_DIR -E DBUS_SESSION_BUS_ADDRESS -l $T/bus \
  dbus-broker-launch --scope user --config-file $T/bus.conf
```

### 2. Settings

`$T/config/glib-2.0/settings/keyfile`:

```ini
[org/gnome/shell]
enabled-extensions=['yours@example.org', 'probe@example.org']
disable-extension-version-validation=true
welcome-dialog-last-shown-version='999'
```

Your extension and the probe from step 4 go into `$T/data/gnome-shell/extensions/`.

IBus gets a home folder of its own. This is `$T/bin/ibus-daemon`, and it has to be executable:

```sh
#!/bin/bash
export HOME=$T/home
exec /usr/bin/ibus-daemon --cache=refresh "$@"
```

### 3. The shell

In a second terminal:

```sh
export DBUS_SESSION_BUS_ADDRESS=unix:path=$T/bus GSETTINGS_BACKEND=keyfile
export XDG_CONFIG_HOME=$T/config XDG_DATA_HOME=$T/data XDG_STATE_HOME=$T/state
export PATH=$T/bin:$PATH
unset WAYLAND_DISPLAY DISPLAY
gnome-shell --headless --virtual-monitor 1920x1200@75 --wayland-display wayland-test
```

In a third one, with the same `export` lines, you give the screen its scale and start apps:

```sh
export WAYLAND_DISPLAY=wayland-test GDK_BACKEND=wayland GTK_A11Y=none
gdctl show      # the name of the monitor
gdctl set --logical-monitor --primary --scale 1.25 --monitor NAME
gnome-text-editor
```

### 4. Fingers and pictures

A small extension that runs what it is sent. **Never turn it on in a real session**: any program on the bus could then do anything as you. This is its `extension.js`; the `metadata.json` is the usual one.

```js
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot');

const XML = `<node><interface name="org.example.Probe"><method name="Eval">
  <arg type="s" direction="in"/><arg type="s" direction="out"/>
</method></interface></node>`;
const AsyncFunction = (async () => {}).constructor;
const sleep = ms => new Promise(done => GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, ms, done));
let screen;

// One finger, from one point to another, with an event every 8 ms.
async function drag([x0, y0], [x1, y1], ms) {
  const time = () => GLib.get_monotonic_time(), n = Math.max(1, Math.round(ms / 8));
  screen.notify_touch_down(time(), 0, x0, y0);
  for (let i = 1; i <= n; i++) {
    await sleep(8);
    screen.notify_touch_motion(time(), 0, x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n);
  }
  screen.notify_touch_up(time(), 0);
}

async function shot(path) {
  const stream = Gio.File.new_for_path(path).replace(null, false, Gio.FileCreateFlags.NONE, null);
  await new Shell.Screenshot().screenshot(false, stream);
  stream.close(null);
}

export default class Probe extends Extension {
  enable() {
    screen = global.stage.context.get_backend().get_default_seat()
      .create_virtual_device(Clutter.InputDeviceType.TOUCHSCREEN_DEVICE);
    this._object = Gio.DBusExportedObject.wrapJSObject(XML, this);
    this._object.export(Gio.DBus.session, '/org/example/Probe');
    this._name = Gio.bus_own_name_on_connection(Gio.DBus.session, 'org.example.Probe',
      Gio.BusNameOwnerFlags.NONE, null, null);
  }

  disable() {
    Gio.bus_unown_name(this._name);
    this._object.unexport();
    screen = null;
  }

  async EvalAsync([code], call) {
    let answer;
    try {
      const run = new AsyncFunction('Main', 'Clutter', 'sleep', 'drag', 'shot', code);
      answer = JSON.stringify(await run(Main, Clutter, sleep, drag, shot)) ?? 'undefined';
    } catch (e) {
      answer = `${e}\n${e.stack}`;
    }
    call.return_value(new GLib.Variant('(s)', [answer]));
  }
}
```

Pull something up from the lower edge and look at it:

```sh
gdbus call --session --dest org.example.Probe --object-path /org/example/Probe \
  --method org.example.Probe.Eval "await drag([768, 955], [768, 600], 200); await shot('$T/after.png')"
```

The places are those of the stage, so at a scale of 1.25 a screen of 1920 × 1200 is 1536 × 960.

### What leaks from your real session, and into it

- **The environment.** Every shell tells its bus the names of its displays, with `UpdateActivationEnvironment`, and the launcher passes that on to systemd of your real session. New apps would then look for the test shell's display. The `<deny>` in `bus.conf` prevents it. Compare `systemctl --user show-environment` before and after. Source: `update_activation_environment()` in mutter.
- **Your extensions.** For its first 60 seconds every shell keeps a file `gnome-shell-disable-extensions` in `$XDG_RUNTIME_DIR`, which both shells share. If you kill the test shell hard, the file stays. If your real shell fails while it is there, all your extensions are turned off. Then this turns them on again: `gsettings set org.gnome.shell disable-user-extensions false`. Source: `ExtensionManager.init()`, `org.gnome.Shell-disable-extensions.service`.
- **Your word lists.** Without the script for `ibus-daemon`, the input methods open the ones in your real home folder.
- **Your apps.** The app grid, the dash and the search show those that are really installed, and a Flatpak runs with your real profile. An app that you start without the environment from step 3 opens on your real screen.
- **Your computer.** The bus has no folders for services, so nothing is started by name there. But the system bus is the real one: Wi-Fi, *Suspend* and *Power Off* in the menu of the test shell do what they say.

### Good to know

- Stop the test shell by its process id. Its name is that of your real one.
- Changed code needs a new shell, because modules stay in memory.
- The probe makes its touchscreen as soon as it starts. If you make yours at the first touch, GNOME makes its keyboard in the middle of it, which took 30 ms.
- Without a real display the frames have no presentation times. For smoothness you need the real thing.
- X11 apps need the test shell's own `DISPLAY` and `XAUTHORITY`. Ask it for them through the probe, with `GLib.getenv()`.
