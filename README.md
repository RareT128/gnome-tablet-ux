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
    <td><b>The keyboard opens at the tap</b>, also in a field that has the focus already. The header of the window stays in sight, the text field rides up with the keys, and what is between gives way. The keys use the whole width and keep up with fast typing.</td>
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
    <td><img src="docs/media/switch.webp" width="420" alt="A swipe along the pill moves the next app in, and the small mark runs to its icon."></td>
    <td><b>Swipe to the side</b> for the app whose icon is next to this one. The small mark runs along.</td>
  </tr>
  <tr>
    <td><img src="docs/media/fold.webp" width="420" alt="The laptop is folded: the window in front grows until it fills the screen, and the taskbar leaves a thin strip behind."></td>
    <td><b>Fold and unfold.</b> As a tablet, windows fill the screen. As a laptop, each one is back in its exact place, and the strip and the pill are gone.</td>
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
| Swipe it to the side | the app next to this one |
| Tap a text field, or the keyboard button at the left end of the strip | the keyboard |
| Tap the key at the lower right of the keyboard | it closes |
| Hold a key | its other characters |
| Slide along the space bar | the caret moves |

You do not have to hit the pill: all of this works along the whole lower edge.

## Good to know

- The wide keyboard has English (US) and Ukrainian. Only this one keeps up with fast typing and lets you slide along the space bar. With other languages you get GNOME's own keys, which open at the tap just the same. A new language is a few lines in [`layouts.js`](tablet-ux@spin14/layouts.js).
- On other laptops than the Spin 14 the extension goes by GNOME's own signal, which knows only four sides. So the screen starts to turn a little later.
- Switch *Auto Rotate* off, and the screen stays as it is.
- As a laptop, the screen always stands upright. If you turn it in Settings, the extension turns it back.
- With a second monitor attached, turning the screen is left to GNOME, without the animation.
- The other limits are at the end of [How it works](docs/how-it-works.md#what-it-does-not-do).
- To switch it off at once: `gnome-extensions disable tablet-ux@spin14`.
- To see what it has to say, for a report for example: `journalctl -b /usr/bin/gnome-shell -o cat | grep tablet-ux | sed "s|$HOME|~|g"`. Every animation leaves a line there with its timing.

## How it works

On the Spin 14, the new picture of the screen is prepared while the hand is still turning; on other laptops, as soon as GNOME reports the new side. When the turn is certain, equal blocks of both pictures travel to their new places, and only the calm ground between them is stretched. The keyboard, the fold and the pill work in the same way: everything slow happens before anything moves.

- [How it works](docs/how-it-works.md): the parts, and why they are as they are.
- [Field notes](docs/field-notes.md): what GNOME Shell, mutter, GJS and some apps really do with touch, text fields and pictures of the screen. For those who write extensions.

## License

[CC0 1.0](LICENSE), the public domain: use it, change it, sell it, without asking and without naming anybody. It comes as it is, without any warranty. GNOME's own apps and icons, which you see in the clips, keep their licenses.
