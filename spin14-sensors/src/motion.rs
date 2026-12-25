//! Pure maths: no I/O, so everything here is unit-tested.
//!
//! The raw axes, as found on this laptop:
//!   display: raw +X = screen top, raw -Y = screen left, raw -Z = out of the screen
//!   hinge:   raw Y of the display sensor, raw X of the base sensor

pub type V3 = [f32; 3];

const TABLET_ON: std::ops::RangeInclusive<f32> = 200.0..=340.0;
const TABLET_OFF: std::ops::RangeInclusive<f32> = 40.0..=160.0; // outside both bands: hold
const DWELL: f64 = 0.12; // how long the hinge has to stay in a band, seconds
const ENDS: std::ops::RangeInclusive<f32> = 6.0..=340.0; // outside: shut, or folded all the way
const ENDS_DWELL: f64 = 1.0;
const LSB_PER_G: f32 = 8192.0; // 16 bits for the +-4 g the chip starts with
const MIN_PLANE_G: f32 = 0.5; // hinge axis close to vertical: the angle is meaningless, hold
const TAU: f32 = 0.025; // smoothing time constant, seconds
const SLOPE_WINDOW: f64 = 0.09;

/// Six data registers, low byte first, in g.
pub fn from_registers(d: [u8; 6]) -> V3 {
    [0, 2, 4].map(|i| i16::from_le_bytes([d[i], d[i + 1]]) as f32 / LSB_PER_G)
}

pub fn norm(v: V3) -> f32 {
    (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt()
}

/// Laptop at a right angle is ~90, flat 180, tent ~270, folded into a tablet ~360.
pub fn hinge_angle(display: V3, base: V3) -> Option<f32> {
    if display[0].hypot(display[2]) < MIN_PLANE_G || base[1].hypot(base[2]) < MIN_PLANE_G {
        return None;
    }
    let sum = display[0].atan2(display[2]) + base[1].atan2(base[2]);
    Some(sum.to_degrees().rem_euclid(360.0))
}

/// The frame iio-sensor-proxy expects: upright landscape is y = -1 g,
/// left edge up is x > 0, face up is z > 0.
pub fn screen_frame(raw: V3) -> V3 {
    [-raw[1], -raw[0], -raw[2]]
}

/// Which way the picture has to be turned, in degrees: 0 upright, 90 left edge up,
/// 180 upside down, 270 right edge up.
pub fn screen_angle(screen: V3) -> f32 {
    screen[0].atan2(-screen[1]).to_degrees().rem_euclid(360.0)
}

/// Shortest signed way from `from` to `to`, -180..=180.
pub fn turn(from: f32, to: f32) -> f32 {
    (to - from + 540.0).rem_euclid(360.0) - 180.0
}

/// Low-pass filter that trusts a sample less the further it is from 1 g:
/// then the device is being pushed around and does not only feel gravity.
pub struct Gravity(Option<V3>);

impl Gravity {
    pub const fn new() -> Self {
        Self(None)
    }

    pub fn push(&mut self, raw: V3, dt: f32) -> V3 {
        let old = match self.0 {
            Some(v) => v,
            None => {
                self.0 = Some(raw);
                return raw;
            }
        };
        let trust = (1.0 - (norm(raw) - 1.0).abs() / 0.35).clamp(0.1, 1.0);
        let k = (1.0 - (-dt / TAU).exp()) * trust;
        let v = [0, 1, 2].map(|i| old[i] + (raw[i] - old[i]) * k);
        self.0 = Some(v);
        v
    }
}

/// Turning speed in degrees per second: least squares over the last moments.
#[derive(Default)]
pub struct Slope(Vec<(f64, f32)>);

impl Slope {
    pub fn push(&mut self, t: f64, angle: f32) -> f32 {
        let unwrapped = match self.0.last() {
            Some(&(_, last)) => last + turn(last.rem_euclid(360.0), angle),
            None => angle,
        };
        self.0.retain(|&(at, _)| t - at <= SLOPE_WINDOW);
        self.0.push((t, unwrapped));
        if self.0.len() < 3 {
            return 0.0;
        }
        let n = self.0.len() as f64;
        let mt = self.0.iter().map(|p| p.0).sum::<f64>() / n;
        let ma = self.0.iter().map(|p| p.1 as f64).sum::<f64>() / n;
        let (mut cov, mut var) = (0.0, 0.0);
        for &(at, a) in &self.0 {
            cov += (at - mt) * (a as f64 - ma);
            var += (at - mt) * (at - mt);
        }
        if var > 0.0 { (cov / var) as f32 } else { 0.0 }
    }
}

/// Laptop or tablet, with hysteresis.
pub struct Mode {
    pub tablet: bool,
    since: Option<f64>,
}

impl Mode {
    pub const fn new(tablet: bool) -> Self {
        Self { tablet, since: None }
    }

    /// Returns true when the mode has just changed.
    ///
    /// Shut and folded all the way feel the same. Normally the way there has told which it is, but
    /// it goes unseen if the hinge is held upright, the laptop is still waking up, or the service
    /// starts when it is folded already. Then the lid switch knows: it closes only for a shut lid.
    pub fn update(&mut self, t: f64, hinge: Option<f32>, lid_open: impl Fn() -> bool) -> bool {
        let at_the_end = hinge.is_some_and(|h| !ENDS.contains(&h));
        let want = match hinge {
            Some(h) if TABLET_ON.contains(&h) || at_the_end => true,
            Some(h) if TABLET_OFF.contains(&h) => false,
            _ => self.tablet,
        };
        if want == self.tablet {
            self.since = None;
            return false;
        }
        if t - *self.since.get_or_insert(t) < if at_the_end { ENDS_DWELL } else { DWELL } {
            return false;
        }
        self.since = None;
        if at_the_end && !lid_open() {
            return false;
        }
        self.tablet = want;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(a: f32, b: f32, tolerance: f32) -> bool {
        turn(a, b).abs() <= tolerance
    }

    /// The expected values come from a separate implementation of the same formula.
    #[test]
    fn hinge_angles() {
        let cases: &[(V3, V3, Option<f32>)] = &[
            ([1.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some(90.0)),
            ([0.0, 0.0, -1.0], [0.0, 0.0, 1.0], Some(180.0)),
            ([-1.0, 0.0, 0.0], [0.0, 0.0, 1.0], Some(270.0)),
            ([0.9, 0.1, -0.4], [0.05, 0.1, 0.98], Some(119.788_85)),
            ([-0.3, 0.2, 0.92], [0.1, -0.35, -0.9], Some(183.190_87)),
            ([0.2, 0.97, 0.1], [0.0, 0.0, 1.0], None),
            ([1.0, 0.0, 0.0], [0.99, 0.1, 0.1], None),
        ];
        for &(d, b, want) in cases {
            match (hinge_angle(d, b), want) {
                (Some(a), Some(w)) => assert!(near(a, w, 0.01), "{d:?} {b:?}: {a} != {w}"),
                (a, w) => assert_eq!(a, w, "{d:?} {b:?}"),
            }
        }
    }

    /// From the raw registers of both sensors to the hinge and the uinput values, also against a
    /// separate implementation.
    #[test]
    fn registers_to_events() {
        let cases: &[([u8; 6], [u8; 6], Option<f32>, [i32; 3])] = &[
            ([0xbb, 0xe2, 0x3a, 0x0d, 0xe5, 0x09], [0x8a, 0x16, 0x6a, 0x0e, 0xb0, 0xec], Some(71.942), [-106, 234, -79]),
            ([0xb2, 0xf4, 0xb7, 0xee, 0xd9, 0x17], [0x0d, 0x0c, 0x3e, 0xe6, 0x0d, 0x0b], Some(267.858), [138, 90, -191]),
            ([0x56, 0x07, 0xe3, 0x0c, 0x59, 0xe3], [0x36, 0xe7, 0x61, 0xfc, 0x2e, 0xec], Some(355.992), [-103, -59, 229]),
            ([0x18, 0x02, 0xe1, 0xdf, 0x7b, 0xfe], [0x25, 0xfc, 0x9f, 0xee, 0x16, 0x19], None, [257, -17, 12]),
            ([0x40, 0xe7, 0x43, 0x10, 0xf9, 0x05], [0x7b, 0xf1, 0xc8, 0xe6, 0x92, 0x0b], Some(218.213), [-130, 198, -48]),
            ([0xfa, 0xe3, 0xe1, 0x0b, 0x5d, 0xfd], [0x50, 0xe9, 0x93, 0xea, 0xba, 0x09], Some(199.041), [-95, 224, 21]),
            ([0xab, 0xe5, 0xd8, 0x0b, 0xb1, 0x11], [0x08, 0x1f, 0xc9, 0xf4, 0xd4, 0xf5], None, [-95, 211, -142]),
            ([0xf8, 0xf3, 0xd1, 0x1e, 0xa6, 0x07], [0x21, 0xf6, 0xe4, 0xef, 0xec, 0xe7], None, [-247, 96, -61]),
            ([0xf8, 0xe1, 0xe8, 0xf8, 0x6c, 0x05], [0x17, 0xf6, 0x70, 0xfa, 0x08, 0xe1], Some(110.417), [57, 240, -43]),
            ([0xa4, 0x00, 0x52, 0xe0, 0x66, 0xfe], [0xae, 0x1f, 0xa4, 0x00, 0x66, 0xfe], None, [253, -5, 13]),
        ];
        for &(d, b, hinge, events) in cases {
            let (d, b) = (from_registers(d), from_registers(b));
            match (hinge_angle(d, b), hinge) {
                (Some(a), Some(w)) => assert!(near(a, w, 0.01), "{d:?} {b:?}: {a} != {w}"),
                (a, w) => assert_eq!(a, w, "{d:?} {b:?}"),
            }
            assert_eq!(screen_frame(d).map(|g| (g * 256.0).round() as i32), events);
        }
    }

    #[test]
    fn screen_angles() {
        // raw +X is the top of the screen; at rest the sensor feels +1 g upwards
        assert!(near(screen_angle(screen_frame([1.0, 0.0, 0.0])), 0.0, 0.01));
        assert!(near(screen_angle(screen_frame([0.0, -1.0, 0.0])), 90.0, 0.01));
        assert!(near(screen_angle(screen_frame([-1.0, 0.0, 0.0])), 180.0, 0.01));
        assert!(near(screen_angle(screen_frame([0.0, 1.0, 0.0])), 270.0, 0.01));
    }

    #[test]
    fn turns_take_the_short_way() {
        assert_eq!(turn(350.0, 10.0), 20.0);
        assert_eq!(turn(10.0, 350.0), -20.0);
        assert_eq!(turn(90.0, 90.0), 0.0);
    }

    #[test]
    fn filter_lag_and_shocks() {
        let mut g = Gravity::new();
        g.push([1.0, 0.0, 0.0], 0.01);
        // a clean step is followed within a few samples
        let mut v = [0.0; 3];
        for _ in 0..8 {
            v = g.push([0.0, 1.0, 0.0], 0.01);
        }
        assert!(v[1] > 0.95, "{v:?}");
        // a single 2 g knock moves it by far less than a clean sample would
        let k = g.push([2.0, 1.0, 0.0], 0.01);
        assert!(k[0] < 0.12, "{k:?}");
    }

    #[test]
    fn slope_of_a_steady_turn_across_zero() {
        let mut s = Slope::default();
        let mut w = 0.0;
        for i in 0..20 {
            w = s.push(i as f64 * 0.01, (340.0 + i as f32 * 1.8).rem_euclid(360.0));
        }
        assert!((w - 180.0).abs() < 1.0, "{w}");
    }

    #[test]
    fn mode_needs_a_moment_and_holds_between_the_bands() {
        let open = || true;
        let mut m = Mode::new(false);
        assert!(!m.update(0.00, Some(210.0), open));
        assert!(!m.update(0.05, Some(215.0), open));
        assert!(!m.update(0.06, Some(170.0), open)); // left the band: starts over
        assert!(!m.update(0.10, Some(210.0), open));
        assert!(!m.update(0.20, Some(230.0), open));
        assert!(m.update(0.23, Some(240.0), open));
        assert!(m.tablet);
        assert!(!m.update(1.0, Some(357.0), open)); // fully folded: hold
        assert!(!m.update(2.0, None, open));
        assert!(!m.update(3.0, Some(130.0), open));
        assert!(m.update(3.2, Some(130.0), open));
        assert!(!m.tablet);
    }

    #[test]
    fn at_the_ends_the_lid_switch_decides() {
        for h in [357.0, 2.0] {
            let mut m = Mode::new(false);
            assert!(!m.update(0.0, Some(h), || true));
            assert!(!m.update(0.9, Some(h), || true));
            assert!(m.update(1.1, Some(h), || true)); // folded, though nobody saw it happen
            assert!(m.tablet);
            let mut m = Mode::new(false);
            for i in 0..50 {
                assert!(!m.update(i as f64 * 0.1, Some(h), || false)); // shut
            }
        }
        // a lid on its way down does not stay there long enough, and one left ajar is not at the end
        let mut m = Mode::new(false);
        assert!(!m.update(0.0, Some(5.0), || true));
        assert!(!m.update(0.5, Some(2.0), || true));
        assert!(!m.update(1.2, Some(20.0), || true));
        assert!(!m.update(1.3, Some(3.0), || true));
        assert!(!m.update(9.0, Some(20.0), || true));
    }
}
