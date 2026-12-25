# spin14-sensors

A small service for one laptop, the **Acer Aspire 3 Spin 14 (A3SP14-31PT)**. It reads the two motion sensors and tells the system what it finds: when the laptop has been folded into a tablet, and which way up it is held.

It is needed because the kernel does not do it. The firmware lists the sensors as the ACPI device `BOSC0200`. Linux has two drivers for that name, `bmc150_accel_i2c` and `bmi323_i2c`, and neither accepts this chip (`Invalid chip 12` in the kernel log; seen with Linux 7.3 in Fedora 45). Without a driver there is no rotation and no tablet mode.

The service reads the chips from user space and creates two virtual input devices:

- an accelerometer, which GNOME uses through iio-sensor-proxy, on the login screen and without the extension as well;
- a tablet mode switch, which GNOME gets through libinput.

The [extension](../README.md) gets the same data over a socket, sooner and with the exact angle.

If a kernel driver ever takes the device, the service leaves it alone: it looks for one at the start and every two seconds, and exits.

## Install

You need Rust 1.80 or newer. There are no other dependencies.

```bash
cargo build --release --manifest-path spin14-sensors/Cargo.toml
sudo spin14-sensors/install.sh
```

The installer copies the program to `/usr/local/sbin`, the unit to `/etc/systemd/system`, and a file to `/etc/modules-load.d` that loads the kernel modules `i2c-dev` and `uinput` at boot. It refuses to run on any other model. The new program has to read both sensors before anything is replaced, and if something does not work in the end, the former state is put back. Where SELinux is in use, it also looks at the labels of a few system folders, because iio-sensor-proxy may not start if they are wrong. It does not change them, but tells you the command.

The service has to be root, because nobody else may open these devices. systemd takes everything else away from it: it has no network and sees no home folders, it can write only to its own folder in `/run`, and of all devices it may open just the I²C buses and `uinput`.

After `git pull`, do the same again. To remove everything:

```bash
sudo spin14-sensors/install.sh --uninstall
```

To see what the service has to say: `journalctl -b -u spin14-sensors`.

A known limit: some package updates trigger all devices anew (`udevadm trigger`). After that, iio-sensor-proxy 3.9 no longer reads the accelerometer by itself, so on the login screen and without the extension the picture stops turning until `sudo systemctl restart spin14-sensors`. The extension is not affected.

## The socket

`/run/spin14-sensors/motion.sock` sends lines of seven numbers. A new listener gets the last line at once; try `nc -U /run/spin14-sensors/motion.sock`.

| | Field | Unit |
|---|---|---|
| 1 | mode | 1 tablet, 0 laptop |
| 2 | how far the screen is turned | degrees: 0 upright, 90 left edge up, 180 upside down, 270 right edge up |
| 3 | gravity along the screen | g: 1 upright, 0 lying flat (then field 2 is only noise) |
| 4 | gravity out of the screen | g: 1 face up, -1 face down |
| 5 | turning speed | degrees per second, positive while field 2 grows |
| 6 | hinge | degrees: 0 shut, 180 flat, 360 folded; -1 if it cannot be measured, because the hinge is close to vertical |
| 7 | time of the measurement | microseconds of `CLOCK_MONOTONIC` |

As a tablet there is a line for every clear change, up to 100 per second. As a laptop there is one only when the mode changes, so the line that greets a new listener can be hours old. At most eight programs can listen; one more, and the oldest has to go. Whoever does not read is dropped.

**Any local program can see how the laptop is held and moved**, through this socket and also through `/dev/input/js*`, because Linux shows an accelerometer as a joystick that every user may read. The service itself reads nothing from its listeners.

## Without installing it

- `sudo spin14-sensors/target/release/spin14-sensors --check` reads both sensors once and prints them. It needs the kernel module `i2c-dev` (`sudo modprobe i2c-dev`). If the service is running, stop it first, or the two may disturb each other for a moment.
- `spin14-sensors/target/release/spin14-sensors --mock SOCKET` needs no hardware and no root. It takes lines of six numbers from its input, the raw values of both sensors in g (display X Y Z, base X Y Z), and creates a socket like the real one. Give the socket a folder of its own, because a file `mode` appears next to it.

## The hardware

- Two Bosch BMA4xx on one i2c bus: address `0x18` behind the display, `0x19` in the base. The number of the bus is taken from the ACPI device. Nothing else on the bus is touched.
- Registers: `0x7C` = 0 and `0x7D` = 4 switch a chip on, `0x7D` = 0 and `0x7C` = 3 off. The values are in `0x12` to `0x17`: X, Y, Z, 16 bits each, low byte first, 8192 per g.
- The display's sensor has +X towards the top of the screen, -Y towards its left edge and -Z out of it. The base's has X along the hinge and +Z up when the laptop stands on a table.
- Hinge angle = atan2(X, Z) of the display + atan2(Y, Z) of the base, from 0 to 360 degrees. From 200 degrees on it is a tablet, below 160 a laptop, and in between nothing changes. Shut and folded all the way look the same (0 and 360), so there the lid switch decides.

## Another convertible

If GNOME's quick settings have *Auto Rotate* while the laptop is folded, you do not need any of this. If not, the constants at the top of [`main.rs`](src/main.rs) hold the ACPI device, the addresses, the registers and the lid switch, and [`motion.rs`](src/motion.rs) the scale and the axes: hold the laptop in a few positions, and `--check` shows which axis points up. The model is checked in [`install.sh`](install.sh). Find out first what sits at an i2c address. Writing to the wrong chip can do harm.
