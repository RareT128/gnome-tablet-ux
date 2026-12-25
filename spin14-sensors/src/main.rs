//! spin14-sensors: tablet mode and rotation for the Acer Aspire 3 Spin 14 (A3SP14-31PT).
//!
//! The ACPI device BOSC0200 of this laptop stands for two Bosch BMA4xx accelerometers on one i2c
//! bus: 0x18 behind the display and 0x19 in the base. The kernel has drivers for that name
//! (bmc150_accel_i2c and bmi323_i2c in Linux 7.3), but none that accepts this chip. So we read both
//! over i2c-dev and create two input devices: an accelerometer for iio-sensor-proxy and a tablet
//! mode switch for libinput. The shell extension gets the same data faster, over a socket (see
//! server.rs). If a kernel driver ever binds to the device, the service steps aside and exits.
//!
//!   spin14-sensors                   run the service
//!   spin14-sensors --check           read both sensors once and leave
//!   spin14-sensors --mock SOCKET     no hardware: raw samples "dx dy dz bx by bz" from stdin

mod motion;
mod server;
mod sys;

/// println! would end the service if journald were ever gone.
macro_rules! log {
    ($($what:tt)*) => {{
        let _ = writeln!(io::stdout(), $($what)*);
    }};
}

use motion::{from_registers, hinge_angle, norm, screen_angle, screen_frame, turn, Gravity, Mode, Slope, V3};
use server::Server;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use std::{env, fs, thread, time::Duration};
use sys::{now, Accelerometer, I2c, TabletSwitch};

const SOCKET: &str = "/run/spin14-sensors/motion.sock";
const SENSOR: &str = "/sys/bus/i2c/devices/i2c-BOSC0200:00";
const LID: &str = "/proc/acpi/button/lid/LID0/state";

const DISPLAY: u8 = 0x18;
const BASE: u8 = 0x19;
const REG_DATA: u8 = 0x12;
const REG_POWER_SAVE: u8 = 0x7C;
const REG_POWER: u8 = 0x7D;
const ACC_ON: u8 = 0x04;

/// Seconds between samples: at rest and while the device is being moved.
const LAPTOP: (f64, f64) = (0.125, 0.02);
const TABLET: (f64, f64) = (0.04, 0.01);
/// How long after the last movement we keep looking closely.
const AWAKE: f64 = 1.5;

enum Sensors {
    Chip(I2c),
    Mock(Arc<Mutex<Option<(V3, V3)>>>),
}

impl Sensors {
    fn chip() -> io::Result<Self> {
        let mut sensors = Self::Chip(I2c::bus_of(SENSOR)?);
        sensors.power(true)?;
        thread::sleep(Duration::from_millis(100));
        Ok(sensors)
    }

    fn mock() -> Self {
        let latest = Arc::new(Mutex::new(None));
        let writer = latest.clone();
        thread::spawn(move || {
            for line in io::stdin().lock().lines().map_while(Result::ok) {
                let v: Vec<f32> = line.split_whitespace().filter_map(|n| n.parse().ok()).collect();
                *writer.lock().unwrap() = match v[..] {
                    [a, b, c, d, e, f] => Some(([a, b, c], [d, e, f])),
                    _ => None, // like a bus error, until the next good line
                };
            }
        });
        Self::Mock(latest)
    }

    fn power(&mut self, on: bool) -> io::Result<()> {
        if let Self::Chip(bus) = self {
            for addr in [DISPLAY, BASE] {
                if on {
                    bus.write(addr, REG_POWER_SAVE, 0)?;
                    thread::sleep(Duration::from_millis(5));
                    bus.write(addr, REG_POWER, ACC_ON)?;
                } else {
                    bus.write(addr, REG_POWER, 0)?;
                    bus.write(addr, REG_POWER_SAVE, 3)?;
                }
            }
        }
        Ok(())
    }

    /// So far the chips have kept their settings in every suspend, but nothing promises that.
    fn powered(&mut self) -> io::Result<bool> {
        if let Self::Chip(bus) = self {
            for addr in [DISPLAY, BASE] {
                if bus.read::<1>(addr, REG_POWER)?[0] & ACC_ON == 0 {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    /// Raw acceleration in g: display, base.
    fn read(&mut self) -> io::Result<(V3, V3)> {
        match self {
            Self::Chip(bus) => {
                let mut one = |addr| -> io::Result<V3> {
                    match bus.read(addr, REG_DATA)? {
                        [0, 0, 0, 0, 0, 0] => Err(io::Error::other("the chip is not measuring")),
                        data => Ok(from_registers(data)),
                    }
                };
                Ok((one(DISPLAY)?, one(BASE)?))
            }
            Self::Mock(latest) => latest.lock().unwrap().ok_or_else(|| io::ErrorKind::WouldBlock.into()),
        }
    }
}

/// Remembers the last value something was done for.
struct Changed {
    last: f32,
    by: f32,
}

impl Changed {
    fn new(by: f32) -> Self {
        Self { last: f32::NAN, by }
    }

    fn angle(&mut self, value: f32) -> bool {
        let changed = self.last.is_nan() || turn(self.last, value).abs() >= self.by;
        if changed {
            self.last = value;
        }
        changed
    }
}

fn mode_name(tablet: bool) -> &'static str {
    if tablet { "tablet" } else { "laptop" }
}

fn driver_bound() -> bool {
    Path::new(SENSOR).join("driver").exists()
}

fn lid_open() -> bool {
    fs::read_to_string(LID).is_ok_and(|state| state.contains("open"))
}

fn check() -> io::Result<()> {
    if driver_bound() {
        return Err(io::Error::other("a kernel driver is bound to BOSC0200"));
    }
    let mut sensors = Sensors::Chip(I2c::bus_of(SENSOR)?);
    let in_use = sensors.powered()?;
    sensors.power(true)?;
    thread::sleep(Duration::from_millis(100));
    let read = sensors.read();
    if !in_use {
        sensors.power(false)?;
    }
    let (d, b) = read?;
    println!("display {d:.2?} g, base {b:.2?} g");
    match hinge_angle(d, b) {
        Some(h) => println!("hinge {h:.0}°, screen angle {:.0}°", screen_angle(screen_frame(d))),
        None => println!("the hinge is close to vertical, its angle cannot be measured right now"),
    }
    if [d, b].iter().any(|&v| !(0.5..=1.5).contains(&norm(v))) {
        return Err(io::Error::other("this is not the 1 g that a device at rest feels"));
    }
    Ok(())
}

fn run(mut sensors: Sensors, socket: &Path, hardware: bool) -> io::Result<()> {
    let result = serve(&mut sensors, socket, hardware);
    log!("stopping");
    if !driver_bound() {
        let _ = sensors.power(false);
    }
    result
}

fn serve(sensors: &mut Sensors, socket: &Path, hardware: bool) -> io::Result<()> {
    let mut server = Server::new(socket)?;
    let mut outputs = if hardware { Some((Accelerometer::new()?, TabletSwitch::new()?)) } else { None };

    // After a restart of the service we go on from the last known mode: that is what the system
    // believes in, and folded all the way the hinge angle does not tell (0 or 360).
    let mode_file = socket.with_file_name("mode");
    let known = fs::read_to_string(&mode_file).is_ok_and(|m| m.trim() == "tablet");
    let mut mode = Mode::new(known);
    if let Some((_, switch)) = &mut outputs {
        switch.set(mode.tablet)?;
    }
    let _ = fs::write(&mode_file, mode_name(mode.tablet));
    log!("started: {} mode", mode_name(mode.tablet));

    let (mut display, mut base) = (Gravity::new(), Gravity::new());
    let mut speed = Slope::default();
    // what makes us look more often, and what is worth telling the shell
    let (mut moved_angle, mut moved_hinge) = (Changed::new(1.5), Changed::new(4.0));
    let (mut told_angle, mut told_plane, mut was_turning) = (Changed::new(0.7), 0.0f32, false);
    let (mut last, mut last_move) = (now(), now());
    let (mut next_check, mut next, mut failures) = (0.0, now(), 0u32);

    while !sys::stopping() {
        if sys::wait(server.fd(), next) {
            server.accept();
            if now() < next {
                continue; // whatever happens at the socket, the next look at the sensors is on time
            }
        }
        let t = now();

        if t >= next_check {
            next_check = t + 2.0;
            if hardware && driver_bound() {
                log!("a kernel driver appeared for BOSC0200, exiting");
                break;
            }
            if let Ok(false) = sensors.powered() {
                log!("sensors were powered down, re-enabling");
                let _ = sensors.power(true);
                next = now() + 0.05;
                continue;
            }
        }

        let (raw_display, raw_base) = match sensors.read() {
            Ok(v) => {
                if failures >= 3 {
                    log!("the sensors are back");
                }
                failures = 0;
                v
            }
            Err(e) => {
                // One bad reading is nothing. If it goes on, set the chips up again,
                // and ask less and less often, down to once a second.
                failures += 1;
                if failures == 3 {
                    log!("no data from the sensors: {e}");
                }
                if failures % 3 == 0 {
                    let _ = sensors.power(true);
                }
                next = now() + (failures as f64 * 0.02).min(1.0);
                continue;
            }
        };
        let dt = (t - last) as f32;
        last = t;
        let d = display.push(raw_display, dt);
        let b = base.push(raw_base, dt);
        let screen = screen_frame(d);
        let hinge = hinge_angle(d, b);
        let plane = screen[0].hypot(screen[1]);
        let angle = screen_angle(screen);
        // lying flat the angle is noise, and so is its speed
        let turning = if plane > 0.2 { speed.push(t, angle) } else { 0.0 };

        let switched = mode.update(t, hinge, lid_open);
        if switched {
            log!("{} mode (hinge {:.0}°)", mode_name(mode.tablet), hinge.unwrap_or(-1.0));
            let _ = fs::write(&mode_file, mode_name(mode.tablet));
        }

        let moved = (mode.tablet && plane > 0.2 && moved_angle.angle(angle)) | hinge.is_some_and(|h| moved_hinge.angle(h));
        if moved || switched {
            last_move = t;
        }

        if let Some((accelerometer, switch)) = &mut outputs {
            if switched {
                switch.set(mode.tablet)?;
            }
            accelerometer.emit(screen)?;
        }

        // in laptop mode the shell only has to know the mode itself
        let is_turning = turning.abs() > 8.0;
        let news = mode.tablet
            && ((plane > 0.2 && told_angle.angle(angle))
                || (plane - told_plane).abs() > 0.03
                || (was_turning && !is_turning));
        if switched || news || server.is_silent() {
            told_plane = plane;
            was_turning = is_turning;
            server.send(format!(
                "{} {angle:.1} {plane:.3} {:.3} {turning:.0} {:.0} {:.0}\n",
                mode.tablet as u8,
                screen[2],
                hinge.unwrap_or(-1.0),
                t * 1e6
            ));
        }

        let (rest, awake) = if mode.tablet { TABLET } else { LAPTOP };
        let period = if t - last_move < AWAKE { awake } else { rest };
        next = (next + period).max(t + period / 2.0);
    }
    // libinput only mentions a switch that is on when it appears. If this one went while it is on,
    // mutter would believe that of the next one too, so turn it off, and give them time to read that.
    if let (true, Some((_, switch))) = (mode.tablet, &mut outputs) {
        let _ = switch.set(false);
        thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args[..] {
        [] if driver_bound() => {
            log!("a kernel driver is bound to BOSC0200, nothing to do");
            Ok(())
        }
        [] => {
            sys::catch_stop_signals();
            Sensors::chip().and_then(|chip| run(chip, Path::new(SOCKET), true))
        }
        ["--check"] => check(),
        ["--mock", socket] => {
            sys::catch_stop_signals();
            run(Sensors::mock(), Path::new(socket), false)
        }
        _ => {
            eprintln!("usage: spin14-sensors [--check | --mock SOCKET]");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
