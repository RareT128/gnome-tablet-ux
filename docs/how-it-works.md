# How it works

For people who want to understand the code or change it, in the order in which it is best read.

One idea is behind all of it: nothing slow happens while something moves. An app can need more than 100 ms to draw itself in a new size, and at 75 Hz a frame lasts 13 ms. So the slow work is done first, behind a picture of the old screen. What moves then is made of pictures that are ready.

```mermaid
flowchart LR
  service["spin14-sensors<br>(optional)"] -- "accelerometer,<br>tablet switch" --> mutter
  service -- "socket: angle, speed" --> motion
  mutter -- "tablet or not" --> extension
  extension -- "folded, unfolded" --> grow
  motion --> rotation["intent, rotation"]
  finger["a finger"] --> keyboard["keyboard, caret, sight"]
  finger --> dock
  rotation --> scene["scene, picture, match"]
  grow --> scene
  keyboard --> rise --> scene
  dock --> taskbar
  dock --> strip["strip, minis, status, ink"]
```

## Tablet or laptop

Mutter decides. Its property `panel-orientation-managed` is true if there is a touchscreen, the tablet switch is on, and there are an accelerometer and a built-in screen. A device without such a switch counts as a tablet while it has no mouse or touchpad. GNOME shows its *Auto Rotate* button by the same property.

`extension.js` listens to it and switches the parts on and off together. If one that is needed fails to start, all go off again, because all of GNOME's way is better than half of ours. `mode.js` lets the windows fill the screen and later puts each one back exactly where it was. GNOME turns extensions off while the screen is locked, so these places are kept in a variable of the module, which outlives that.

## A turn

`motion.js` receives the angle and the speed of the device. `intent.js` makes a decision of them:

- A turn is coming if the device has been turned by more than 25° and, at its present speed, will be beyond 55° in 0.2 s. Now the new picture is prepared. Nothing can be seen of that yet.
- It is certain beyond 40°, if the device turns by at least 40° per second and will be beyond 65° in 0.1 s. However slow it was, it is also certain after 40 ms beyond 55°.
- It was nothing if the device comes back to less than 20°, or if nothing is certain after 0.6 s.

A device that lies flatter than 20° has no upright side, and the screen stays as it is.

`scene.js` prepares the change and plays it:

1. The screen is covered with a picture of itself.
2. Behind the cover `display.js` turns the display, and the picture is turned back by the same angle, so nothing moves on the glass. Mutter would turn the display itself, so its two signal handlers are blocked while the device is a tablet.
3. The apps draw themselves anew. They are ready when nothing has changed for 27 ms, which is two frames. X11 apps and Firefox get more time, because they may show their old layout in the new size first. After 0.6 s nobody is waited for.
4. The new screen is photographed, and `match.js` finds what both pictures have in common. It cuts them along calm rows and columns, by turns, and pairs the pieces in their order.
5. Once the turn is certain, every pair travels to its new place in its own size. Only the calm ground between them is stretched, and what has no partner fades. The movement is a spring that takes over the speed of the hand and lasts 460 ms.
6. The cover fades within 60 ms, and the live screen is there.

If the hand goes back before the turn is certain, the display is turned back behind the same cover.

There is always a way out. Everything a scene waits for goes through `_wait()`, so `drop()` can end it at any moment and give the screen back. A watchdog does that after 4 s. If no picture can be made, the screen is turned without one. After an error the display is left alone for 2 s.

## The keyboard

It is GNOME's keyboard with other pages, its own way to open and its own way to move.

**When it opens.** Some apps do not ask for the keyboard if the field has the focus already. So `keyboard.js` follows up every tap in a window: does a text field have the focus now, and is its caret at most 44 px above or below the finger? It looks every 12 ms, for up to 2 s.

**Where the caret is.** Wayland apps tell mutter, X11 apps tell IBus, and `caret.js` listens to both. If nobody tells, or it cannot be true, `sight.js` looks for the caret in a picture: an upright line of the right height, or something that blinks.

**How the windows make room.** `rise.js` gives them their new height at once, behind a picture, and the keyboard starts at the same moment. When the apps are ready, the header stays, the text field rides up with the keyboard, and what is between gives way. `view.js` finds the rows for that. An app that needs more than 130 ms is not waited for: everything from the text field down rides then. Windows that cannot get so low, or would hide their text field, keep their size and are moved up.

**Typing.** GNOME's keys are buttons, and a press is lost while another key is held. So `fingers.js` looks after all keys together: a key counts when it is let go, or as soon as the next one goes down.

## The strip and the pill

As a tablet, the taskbar (the panel of Dash to Panel) goes away and leaves a strip of 24 px. It looks like a part of the app: `strip.js` reads the lower edge of the window and draws it on to the edge of the screen, column by column.

`dock.js` makes one gesture of everything. Up a little, the taskbar comes out; further up, the overview; once more from there, all apps; to the side, the app whose icon is next. What counts is where the finger would have been 130 ms after it was lifted. While the taskbar is out, the windows are not resized but pressed together by less than 3 %, so no app has to draw anything. The overview is slow to appear for the first time, so it is rehearsed out of sight, one second after a fold or a turn.

The way into the taskbar has two stages:

1. The small icons (`minis.js`), the time and the battery (`status.js`) go with the finger, grow, and take their places in the taskbar.
2. After 90 % of the way, the rest comes out of them: the date out of the time, the language out of the date, the other signs out of the battery. This takes its own 400 ms, because a finger may do the whole way in 50 ms.

What is written on the strip has to be readable over any app. So `ink.js`, a shader, makes each pixel white or black, depending on the light behind it. It changes at the grey on which both have a contrast of 4.6 : 1. There is nothing between the two, because an ink that followed the ground bit by bit would somewhere be as grey as the ground. The screen is not read back for this: the shader is told what lies behind, as a list of columns.

## Folding

`grow.js` is the same kind of scene as a turn. The window in front grows until it fills the screen, the taskbar slides down and leaves the strip behind, and the icons, the time and the battery fly from one to the other. For that, the lower edge is photographed once more without the things that fly. If that fails, nothing flies, and the rest happens all the same. If the keyboard, the taskbar or the overview is open, the scene is a plain one: a turn without the turning.

## The sensor service

[`spin14-sensors`](../spin14-sensors/README.md) is for one laptop, the Acer Aspire 3 Spin 14, whose two motion sensors have no driver in Linux. It gives mutter an accelerometer and a tablet switch. To the extension it sends a line of seven numbers for every change, through the socket `/run/spin14-sensors/motion.sock`; its README explains them. A tablet is measured 25 times a second, and 100 times while it moves.

Any other program that writes such lines would do. Without one, the extension goes by the orientation that mutter knows: four sides and no speed, so a turn begins later.

## The files

| File | What it does |
|---|---|
| `extension.js` | builds the parts, switches between laptop and tablet, opens one scene at a time |
| `touches.js` | tells everybody when a finger goes down, taps or has gone |
| `mode.js` | windows fill the screen as a tablet and find their places again after it |
| `motion.js` | how the device is held: from the socket, or from mutter |
| `intent.js` | when a turn is coming, certain, or nothing; no GNOME in it |
| `rotation.js` | leads a turn from the first sign to the end |
| `display.js` | turns the display through mutter's D-Bus interface |
| `scene.js` | the cover, the waiting for apps, the movement and the way out |
| `picture.js` | takes, reads and draws pictures of the screen |
| `match.js` | finds the blocks that two pictures have in common; no GNOME in it |
| `view.js` | the same for windows that only get higher or lower; no GNOME in it |
| `grow.js` | the scene for folding and unfolding |
| `keyboard.js` | when the keyboard opens and closes, and which windows make room |
| `rise.js` | the scene for the keyboard |
| `caret.js` | where the text goes, as the apps tell it |
| `sight.js` | finds a caret in a picture |
| `keys.js` | puts our pages into GNOME's keyboard and sends the text |
| `layouts.js` | the pages: English (US) and Ukrainian |
| `fingers.js` | fast typing, held keys, sliding along the space bar |
| `dock.js` | the gesture at the lower edge |
| `taskbar.js` | everything that knows about Dash to Panel |
| `strip.js` | the strip, its ground, and the space it takes from the windows |
| `minis.js` | the small icons and the mark under the one in front |
| `status.js` | the keyboard button, the time and the battery |
| `ink.js` | white or black, pixel by pixel |
| `stylesheet.css` | the looks of the strip and the keyboard |
| `metadata.json` | name, version, and the version of GNOME Shell |

`node --test tests/*.test.js` checks `intent.js` and `layouts.js`.

## What it does not do

- It works with GNOME Shell 51 on Wayland only. It uses many private parts of the shell, and of Dash to Panel, which change from version to version.
- It has been tested on one laptop: 1920 × 1200, 75 Hz, scale 1.25. Some waiting times are made for 75 Hz.
- It turns the built-in screen, and only if no other is connected. With a second one mutter turns it, without the animation, and the windows make no room for the keyboard.
- As a laptop, the screen always goes back to its normal side, even if it was turned in Settings.
- Dash to Panel has to be at the lower edge. Without it, the pill leads straight to the overview.
- The wide pages are for English (US) and Ukrainian, and fields for e-mail and web addresses always get the English one. Other languages, and the pads for numbers, are GNOME's own.
- The overview closes when the screen turns. GNOME does that.
- Half a turn by hand usually becomes two quarter turns, one after the other.
- An app that is not ready in time is seen as a picture of its old state for a moment.
- X11 apps get no touches while the taskbar is out or the windows are moved up for the keyboard. The first tap only puts things back.
