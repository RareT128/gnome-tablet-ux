//! The few kernel interfaces we need, straight through libc: i2c-dev, uinput, poll.

use std::ffi::{c_int, c_short, c_ulong};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

extern "C" {
    fn ioctl(fd: c_int, request: c_ulong, ...) -> c_int;
    fn poll(fds: *mut PollFd, n: c_ulong, timeout: c_int) -> c_int;
    fn signal(signum: c_int, handler: usize) -> usize;
    fn clock_gettime(clock: c_int, time: *mut [i64; 2]) -> c_int;
}

fn check(result: c_int) -> io::Result<()> {
    if result < 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

/// Like OpenOptions::open(), but the error says what could not be opened.
fn open(options: &OpenOptions, path: &Path) -> io::Result<File> {
    options.open(path).map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", path.display())))
}

// ---------- time, signals, waiting ----------

/// CLOCK_MONOTONIC in seconds: the same clock as GLib.get_monotonic_time().
pub fn now() -> f64 {
    let mut t = [0i64; 2];
    unsafe { clock_gettime(1, &mut t) };
    t[0] as f64 + t[1] as f64 * 1e-9
}

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_stop(_: c_int) {
    STOP.store(true, Ordering::Relaxed);
}

pub fn catch_stop_signals() {
    for signum in [2, 15] {
        unsafe { signal(signum, on_stop as extern "C" fn(c_int) as usize) };
    }
}

pub fn stopping() -> bool {
    STOP.load(Ordering::Relaxed)
}

#[repr(C)]
struct PollFd {
    fd: c_int,
    events: c_short,
    revents: c_short,
}

/// Waits until `until` or until `fd` has something to read; true in the second case.
pub fn wait(fd: RawFd, until: f64) -> bool {
    let ms = ((until - now()) * 1000.0).ceil().max(0.0) as c_int;
    let mut p = PollFd { fd, events: 1, revents: 0 };
    unsafe { poll(&mut p, 1, ms) > 0 }
}

/// Whether the other end of a socket has been closed.
pub fn hung_up(fd: RawFd) -> bool {
    const POLLHUP: c_short = 0x10;
    let mut p = PollFd { fd, events: 0, revents: 0 };
    unsafe { poll(&mut p, 1, 0) > 0 && p.revents & POLLHUP != 0 }
}

// ---------- i2c-dev ----------

/// Buses are numbered in the order the kernel finds them, so the number is not taken for granted:
/// what we write must not end up in some other chip.
fn bus_node(device: &str) -> io::Result<PathBuf> {
    let device = fs::canonicalize(device).map_err(|e| io::Error::new(e.kind(), format!("{device}: {e}")))?;
    let bus = device.parent().and_then(Path::file_name).ok_or(io::ErrorKind::NotFound)?;
    Ok(Path::new("/dev").join(bus))
}

pub struct I2c(File);

impl I2c {
    /// The bus that the given sysfs device sits on.
    pub fn bus_of(device: &str) -> io::Result<Self> {
        Ok(Self(open(OpenOptions::new().read(true).write(true), &bus_node(device)?)?))
    }

    fn select(&self, addr: u8) -> io::Result<()> {
        const I2C_SLAVE_FORCE: c_ulong = 0x0706;
        check(unsafe { ioctl(self.0.as_raw_fd(), I2C_SLAVE_FORCE, addr as c_ulong) })
    }

    pub fn write(&mut self, addr: u8, reg: u8, value: u8) -> io::Result<()> {
        self.select(addr)?;
        self.0.write_all(&[reg, value])
    }

    pub fn read<const N: usize>(&mut self, addr: u8, reg: u8) -> io::Result<[u8; N]> {
        let mut data = [0; N];
        self.select(addr)?;
        self.0.write_all(&[reg])?;
        self.0.read_exact(&mut data)?;
        Ok(data)
    }
}

// ---------- uinput ----------

const UI_DEV_CREATE: c_ulong = 0x5501;
const UI_DEV_SETUP: c_ulong = 0x405C_5503;
const UI_ABS_SETUP: c_ulong = 0x401C_5504;
const UI_SET_EVBIT: c_ulong = 0x4004_5564;
const UI_SET_ABSBIT: c_ulong = 0x4004_5567;
const UI_SET_SWBIT: c_ulong = 0x4004_556D;
const UI_SET_PROPBIT: c_ulong = 0x4004_556E;

const EV_SYN: u16 = 0;
const EV_ABS: u16 = 3;
const EV_SW: u16 = 5;
const SW_TABLET_MODE: u16 = 1;
const INPUT_PROP_ACCELEROMETER: c_ulong = 6;
/// What iio-sensor-proxy expects from an input accelerometer.
const UNITS_PER_G: i32 = 256;

#[repr(C)]
struct DevSetup {
    bus: u16,
    vendor: u16,
    product: u16,
    version: u16,
    name: [u8; 80],
    ff_effects_max: u32,
}

#[repr(C)]
struct AbsSetup {
    code: u16,
    value: i32,
    minimum: i32,
    maximum: i32,
    fuzz: i32,
    flat: i32,
    resolution: i32,
}

impl DevSetup {
    fn new(name: &str, product: u16) -> Self {
        let mut bytes = [0; 80];
        bytes[..name.len()].copy_from_slice(name.as_bytes());
        Self { bus: 0x18, vendor: 0x1025, product, version: 1, name: bytes, ff_effects_max: 0 }
    }
}

impl AbsSetup {
    fn new(code: u16) -> Self {
        let range = 4 * UNITS_PER_G;
        Self { code, value: 0, minimum: -range, maximum: range, fuzz: 0, flat: 0, resolution: UNITS_PER_G }
    }
}

fn event_bytes(kind: u16, code: u16, value: i32) -> [u8; 24] {
    let mut e = [0; 24]; // the kernel fills in the time stamp
    e[16..18].copy_from_slice(&kind.to_ne_bytes());
    e[18..20].copy_from_slice(&code.to_ne_bytes());
    e[20..24].copy_from_slice(&value.to_ne_bytes());
    e
}

struct Device(File);

impl Device {
    fn new(name: &str, product: u16, bits: &[(c_ulong, c_ulong)], axes: &[u16]) -> io::Result<Self> {
        const O_NONBLOCK: i32 = 0o4000;
        let file = open(OpenOptions::new().write(true).custom_flags(O_NONBLOCK), Path::new("/dev/uinput"))?;
        let fd = file.as_raw_fd();
        for &(request, bit) in bits {
            check(unsafe { ioctl(fd, request, bit) })?;
        }
        for &axis in axes {
            check(unsafe { ioctl(fd, UI_SET_ABSBIT, axis as c_ulong) })?;
            check(unsafe { ioctl(fd, UI_ABS_SETUP, &AbsSetup::new(axis)) })?;
        }
        check(unsafe { ioctl(fd, UI_DEV_SETUP, &DevSetup::new(name, product)) })?;
        check(unsafe { ioctl(fd, UI_DEV_CREATE) })?;
        Ok(Self(file))
    }

    fn emit(&mut self, events: &[(u16, u16, i32)]) -> io::Result<()> {
        let mut bytes: Vec<u8> = events.iter().flat_map(|&(k, c, v)| event_bytes(k, c, v)).collect();
        bytes.extend(event_bytes(EV_SYN, 0, 0));
        self.0.write_all(&bytes)
    }
}

/// Feeds iio-sensor-proxy, which GNOME uses on the login screen and without the extension.
///
/// It looks every 0.7 s while somebody listens to it. A `change` uevent makes it look at once, but
/// after the first one it never looks by itself again, and whoever starts to listen, as mutter does at
/// every login, has to wait for the next one. So we send none.
pub struct Accelerometer(Device);

impl Accelerometer {
    pub fn new() -> io::Result<Self> {
        let bits = [(UI_SET_EVBIT, EV_ABS as c_ulong), (UI_SET_PROPBIT, INPUT_PROP_ACCELEROMETER)];
        Ok(Self(Device::new("Spin14 Accelerometer", 0x0200, &bits, &[0, 1, 2])?))
    }

    pub fn emit(&mut self, g: [f32; 3]) -> io::Result<()> {
        let axis = |i: usize| (EV_ABS, i as u16, (g[i] * UNITS_PER_G as f32).round() as i32);
        self.0.emit(&[axis(0), axis(1), axis(2)])
    }
}

pub struct TabletSwitch(Device);

impl TabletSwitch {
    pub fn new() -> io::Result<Self> {
        let bits = [(UI_SET_EVBIT, EV_SW as c_ulong), (UI_SET_SWBIT, SW_TABLET_MODE as c_ulong)];
        Ok(Self(Device::new("Spin14 Tablet Mode Switch", 0x0201, &bits, &[])?))
    }

    pub fn set(&mut self, tablet: bool) -> io::Result<()> {
        self.0.emit(&[(EV_SW, SW_TABLET_MODE, tablet as i32)])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes<T>(v: &T) -> &[u8] {
        unsafe { std::slice::from_raw_parts((v as *const T).cast(), size_of::<T>()) }
    }

    #[test]
    fn bus_is_the_parent_of_the_device() {
        let dir = std::env::temp_dir().join(format!("spin14-test-{}", std::process::id()));
        fs::create_dir_all(dir.join("devices/i2c-7/i2c-X:00")).unwrap();
        std::os::unix::fs::symlink("devices/i2c-7/i2c-X:00", dir.join("link")).unwrap();
        let bus = bus_node(dir.join("link").to_str().unwrap());
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(bus.unwrap(), Path::new("/dev/i2c-7"));
        assert!(bus_node("/nowhere/at/all").is_err());
    }

    /// Sizes and bytes of linux/uinput.h and linux/input.h on a 64-bit machine.
    #[test]
    fn kernel_layouts() {
        assert_eq!(size_of::<DevSetup>(), 0x5C);
        assert_eq!(size_of::<AbsSetup>(), 0x1C);
        let setup = DevSetup::new("Spin14 Accelerometer", 0x0200);
        assert_eq!(&bytes(&setup)[..12], b"\x18\x00\x25\x10\x00\x02\x01\x00Spin");
        assert_eq!(&bytes(&setup)[88..], [0; 4]);
        let abs = AbsSetup::new(2);
        assert_eq!(&bytes(&abs)[..2], [2, 0]);
        assert_eq!(&bytes(&abs)[4..12], b"\x00\x00\x00\x00\x00\xfc\xff\xff");
        assert_eq!(&bytes(&abs)[24..], [0, 1, 0, 0]);
        assert_eq!(event_bytes(5, 1, 1)[16..], [5, 0, 1, 0, 1, 0, 0, 0]);
    }
}
