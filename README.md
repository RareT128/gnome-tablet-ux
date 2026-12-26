<h1 align="center">Tablet UX for GNOME</h1>

<p align="center">
  A GNOME Shell extension for laptops that fold into a tablet:<br>
  the screen turns with your hand, the keyboard opens where you tap,<br>
  and a pill at the lower edge takes you around.
</p>

<p align="center">
  <a href="https://github.com/RareT128/gnome-tablet-ux/actions/workflows/check.yml"><img alt="Checks" src="https://github.com/RareT128/gnome-tablet-ux/actions/workflows/check.yml/badge.svg"></a>
  <img alt="GNOME Shell 51" src="https://img.shields.io/badge/GNOME_Shell-51-3584e4">
  <img alt="Wayland" src="https://img.shields.io/badge/session-Wayland-3584e4">
  <a href="LICENSE"><img alt="License: CC0 1.0, public domain" src="https://img.shields.io/badge/license-CC0_1.0-2ec27e"></a>
</p>

<p align="center"><a href="#what-you-need">What you need</a> · <a href="#install">Install</a> · <a href="#getting-around">Getting around</a> · <b>English</b> · <a href="README.uk.md">Українська</a></p>

<p align="center">
  <img src="docs/media/rotate.webp" width="700" alt="A tablet is turned by hand. The screen turns with it, and every part of the app travels to its new place.">
</p>

## What it does

<table>
  <tr>
    <td width="440"><img src="docs/media/keyboard.webp" width="420" alt="A tap on the text field of a chat: the keyboard comes up, and the field rides on it."></td>
    <td><b>The keyboard opens at the tap</b>, also in a field that has the focus already. The header of the window stays in sight, the text field rides up with the keys, and what is between gives way. By default the keys use the whole width and keep up with fast typing.</td>
  </tr>
  <tr>
    <td><img src="docs/media/taskbar.webp" width="420" alt="The pill is pulled up, and the small icons of the open apps grow into the taskbar."></td>
    <td><b>The taskbar makes room.</b> What stays is a thin strip with the open apps, the time, the battery and a pill. Pull the pill up a little, and the small icons grow into the taskbar under your finger.</td>
  </tr>
  <tr>
    <td><img src="docs/media/overview.webp" width="420" alt="The same pull goes on, and the windows shrink into the overview."></td>
    <td><b>Pull on</b>, and the same movement becomes the overview. Once more from there, and you have all apps.</td>
  </tr>
  <tr>
    <td><img src="docs/media/switch.webp" width="420" alt="A swipe along the lower edge moves the next app in, and the small mark runs to its icon."></td>
    <td><b>Swipe beside the pill</b> for the app whose icon is next to this one. The small mark runs along.</td>
  </tr>
  <tr>
    <td><img src="docs/media/pair.webp" width="420" alt="A preview fills the left half. A tap on a card opens the other app on the right."></td>
    <td><b>Make a pair.</b> Drag a window by its header to either side or flick it that way. A preview shows where it will land. In the other half, tap a window card or a pinned app below the cards. Only pinned apps that aren't running appear there. Tap elsewhere to cancel. The windows meet edge to edge and the mark spans both small icons.</td>
  </tr>
  <tr>
    <td><img src="docs/media/steps.webp" width="420" alt="Swipes show the left app alone, both apps together, then the right app alone."></td>
    <td><b>One step at a time.</b> Swipe beside the pill to go from the left app filling the screen to both together, then the right app, then the next app. In landscape the dividing line follows your finger. In portrait the window leaving the screen slides sideways.</td>
  </tr>
  <tr>
    <td><img src="docs/media/wind.webp" width="420" alt="App icons change as a finger travels along the pill and back."></td>
    <td><b>Wind through apps.</b> Slide along the pill. Each app or pair gets a segment. Wherever you start, the current one is under your finger. The segment rises in the colour of the icon, which floats above your finger. Pause to see the app. Lift to stay there.</td>
  </tr>
  <tr>
    <td><img src="docs/media/halves.webp" width="420" alt="The keys move into the corners. After a few letters both halves rise."></td>
    <td><b>Keyboard in two halves.</b> Spread two fingers sideways on the keys. The keyboard splits under your fingers into two halves in the lower corners. Pinch them back together to join the halves. The bottom row key does the same. The keyboard remembers your choice. Move both thumbs up or down together, one on each half, to set the height for each orientation. In portrait the keys are narrower and start a step higher.</td>
  </tr>
  <tr>
    <td><img src="docs/media/fold.webp" width="420" alt="The laptop is folded: the window in front grows until it fills the screen, and the taskbar leaves a thin strip behind."></td>
    <td><b>Fold and unfold.</b> In tablet mode, ordinary windows without a partner fill the screen. Unfold the laptop and the windows return to their places. The strip and the pill disappear.</td>
  </tr>
</table>

<sub>The clips show the real extension in a test session whose clock was slowed down so that every frame could be saved. They play at real speed; only the frame of the tablet and the dot of the finger are drawn in. On the laptop, with real apps, a turn starts 0.1 to 0.4 s later.</sub>

## What you need

- **GNOME Shell 51 on Wayland.** The extension reaches deep into the shell, so other versions are not supported.
- **A laptop that folds, and says so.** To find out, fold it and open GNOME's quick settings: if *Auto Rotate* is among them, GNOME knows about the fold and has a motion sensor, and that is all it takes.
- **[Dash to Panel](https://github.com/home-sweet-gnome/dash-to-panel)**, with its panel at the lower edge: that is the taskbar. It also works without, but then the pill leads straight to the overview, and GNOME's top bar stays.

So far it has run on one laptop only: an Acer Aspire 3 Spin 14 (A3SP14-31PT) with 1920×1200 at 125 %, Fedora 45, GNOME Shell 51.1 and Dash to Panel 74. In a test shell it also looked right on 1920×1080 at 100 % and on 2880×1800 at 200 %. If you try it on another laptop, tell how it went in the [issues](https://github.com/RareT128/gnome-tablet-ux/issues).

## Install

```bash
git clone https://github.com/RareT128/gnome-tablet-ux
cd gnome-tablet-ux
./install.sh
```

Then log out and in again. To update, run `git pull` and `./install.sh`, and log out and in once more. `./install.sh --uninstall` takes it away.

### Only for the Acer Aspire 3 Spin 14 (A3SP14-31PT)

Linux has no driver for the motion sensors of this laptop, so GNOME never learns that it has been folded. [`spin14-sensors`](spin14-sensors/) is a small service in Rust that reads them and tells GNOME, and the extension gets the angle of the hand up to 100 times a second. To build it you need Rust 1.80 or newer.

```bash
cargo build --release --manifest-path spin14-sensors/Cargo.toml
sudo spin14-sensors/install.sh
```

`sudo spin14-sensors/install.sh --uninstall` takes it away.

## Getting around

| Do this | and you get |
|---|---|
| Pull the pill up a little, or tap it | the taskbar |
| Pull it further | the overview |
| Pull up again from there | all apps |
| Swipe beside the pill, however far | one step |
| Slide along the pill itself | winding through apps and pairs |
| Drag one window to the far edge of its partner | they trade places |
| Drag one window to the middle | the pair comes apart |
| Tap the dots at the left of the taskbar | all apps |
| Tap the split or join key in the bottom row | the keyboard changes shape |
| Spread two fingers sideways on the keys or pinch them together | the keyboard splits or joins |
| Slide both halves up or down together | the height changes |
| Tap a text field, or the keyboard button at the left end of the strip | the keyboard |
| Tap the key at the lower right of the keyboard | it closes |
| Hold a key | its other characters |
| Slide along the space bar | the caret moves |

With the keyboard hidden, pull up anywhere along the lower edge. To wind through apps, start on the pill itself.

Open Tablet UX preferences in GNOME Extensions or run `gnome-extensions prefs tablet-ux@spin14`. *Hold the pill to wind through apps* is off by default. Turn it on to take a single step with a quick swipe on the pill. To wind, rest your finger on the pill for a moment first.

**In portrait**, drag the window by its header into the upper or lower half. Flick down for the lower half or drag to the very top to fill the screen.

**In a pair**, the windows share the screen equally if both fit. If one needs more room, the dividing line shifts. Only windows that fit alongside yours appear as cards. Unfold and fold again and the pair returns if both windows are still open on the same workspace and neither is minimised. If the two windows in front are tiled side by side in GNOME, they pair up first when you fold.

**With the keyboard in two halves**, hold a top row key for the digit in its corner. In Ukrainian, tap the apostrophe key beside є or hold г for ґ. The full keyboard has a number row and a separate ґ key. Resting a hand on either side of the screen won't type a letter.

## Good to know

- English (US) and Ukrainian have both the full keyboard and the two halves. Both keep up with fast typing and let you slide along the space bar. Terminals always use the full keyboard. Email and web address fields use English. With other languages you get GNOME's own keys, which open at the tap just the same. A new language is a few lines in [`layouts.js`](tablet-ux@spin14/layouts.js).
- On other laptops than the Spin 14 the extension goes by GNOME's own signal, which knows only four sides. So the screen starts to turn a little later.
- Switch *Auto Rotate* off, and the screen stays as it is.
- In laptop mode with a single display, the screen stays upright. If you turn it in Settings, the extension turns it back.
- With a second monitor attached, turning the screen is left to GNOME, without the animation.
- The other limits are at the end of [How it works](docs/how-it-works.md#what-it-does-not-do).
- To switch it off at once: `gnome-extensions disable tablet-ux@spin14`.
- To see what it has to say, for a report for example: `journalctl -b /usr/bin/gnome-shell -o cat | grep tablet-ux | sed "s|$HOME|~|g"`. The log includes timings for turns, folds and swipes.

## How it works

On the Spin 14, the new picture of the screen is prepared while the hand is still turning; on other laptops, as soon as GNOME reports the new side. When the turn is certain, equal blocks of both pictures travel to their new places, and only the calm ground between them is stretched. When you open the keyboard, fold the laptop or slide along the pill, pictures of the windows also hide the apps as they redraw.

- [How it works](docs/how-it-works.md): the parts, and why they are as they are.
- [Field notes](docs/field-notes.md): what GNOME Shell, mutter, GJS and some apps really do with touch, text fields and pictures of the screen. For those who write extensions.

## License

[CC0 1.0](LICENSE), the public domain: use it, change it, sell it, without asking and without naming anybody. It comes as it is, without any warranty. GNOME's own apps and icons, which you see in the clips, keep their licenses.
