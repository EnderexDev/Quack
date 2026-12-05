// QUACK_TEST_PROFILE: run this app isolated from the installed Quack and Quack Dev, for tests.
//
// With QUACK_TEST_PROFILE=<an existing absolute folder> (and QUACK_TEST_PORT, optional), the app
// keeps everything it would write under %APPDATA% in <folder>\appdata (settings, approval token,
// hub log, the hub's registry and config.json: its child processes get that folder as APPDATA),
// its WebView2 data in <folder>\webview, starts its own hub on the test port, takes a
// single-instance key of its own (so a start never reaches the installed app), and never touches
// the machine: no plugin copy into Studio, no PATH entry, no command file, no autostart entry, no
// update check, no tray icon. Its windows open shown but never activated, off screen.
//
// Unset, nothing changes. Set but unusable (a relative or missing folder, one inside Quack's own
// folders, a port of a real hub), the app refuses to start rather than fall back to the real
// profile.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const PROFILE_VAR: &str = "QUACK_TEST_PROFILE";
pub const PORT_VAR: &str = "QUACK_TEST_PORT";
/** The test hub's port when QUACK_TEST_PORT is unset: neither Official's 3825 nor Dev's 3826 */
pub const DEFAULT_PORT: u16 = 3839;
/** Ports a test hub never takes: the installed Official and Dev hubs */
const REAL_PORTS: [u16; 2] = [3825, 3826];
/** Where the windows sit: off every monitor, so a test never covers what someone else is looking at */
pub const OFF_SCREEN: (f64, f64) = (-20000.0, -20000.0);

#[derive(Debug, Clone, PartialEq)]
pub struct TestProfile {
    pub root: PathBuf,
    /** The app identifier for this profile: the single-instance key, never the installed app's */
    pub identifier: String,
    pub port: u16,
}

impl TestProfile {
    /** What the app and its child processes use as %APPDATA% */
    pub fn appdata(&self) -> PathBuf {
        self.root.join("appdata")
    }

    /** The WebView2 user data folder of both windows */
    pub fn webview_dir(&self) -> PathBuf {
        self.root.join("webview")
    }
}

fn normalized(path: &Path) -> String {
    let text = path.to_string_lossy().replace('/', "\\");
    let text = text.trim_end_matches('\\').to_string();
    if cfg!(windows) { text.to_lowercase() } else { text }
}

/**
 * The path with every junction and link resolved: its deepest folder that exists, canonicalized
 * (without the `\\?\` prefix), then the part that does not exist yet. A profile reached through a
 * junction into a real folder is then seen inside it.
 */
fn canonical(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut existing = path;
    loop {
        if let Ok(real) = std::fs::canonicalize(existing) {
            let text = real.to_string_lossy();
            let mut out = match text.strip_prefix(r"\\?\UNC\") {
                Some(unc) => PathBuf::from(format!(r"\\{unc}")),
                None => PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text)),
            };
            for part in rest.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                existing = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/**
 * The first link or junction under `dir` (never followed), or a folder too deep or unreadable
 * to vouch for. A fresh profile is empty, so this costs nothing in the normal case.
 */
fn first_link_inside(dir: &Path, depth: usize) -> Option<PathBuf> {
    if depth > 32 {
        return Some(dir.to_path_buf());
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return Some(dir.to_path_buf()) };
    for entry in entries {
        let Ok(entry) = entry else { return Some(dir.to_path_buf()) };
        let path = entry.path();
        // Not followed: on Windows a junction is a link here too
        let Ok(meta) = std::fs::symlink_metadata(&path) else { return Some(path) };
        if meta.file_type().is_symlink() {
            return Some(path);
        }
        if meta.is_dir() {
            if let Some(found) = first_link_inside(&path, depth + 1) {
                return Some(found);
            }
        }
    }
    None
}

/** `a` is `b` or inside it */
fn within(a: &str, b: &str) -> bool {
    a == b || a.starts_with(&format!("{b}\\"))
}

/** FNV-1a of the folder, so two profiles at once get two single-instance keys */
fn short_hash(text: &str) -> u32 {
    text.bytes().fold(0x811c_9dc5u32, |hash, byte| (hash ^ byte as u32).wrapping_mul(0x0100_0193))
}

/**
 * The profile from the two variables' values. `base_identifier` is the flavor's identifier,
 * `forbidden` the real folders the profile must neither be inside nor contain. Ok(None): the
 * variable is unset (or empty) and the app runs as always.
 */
pub fn resolve(profile: Option<OsString>, port: Option<OsString>, base_identifier: &str, forbidden: &[PathBuf]) -> Result<Option<TestProfile>, String> {
    let profile = profile.filter(|p| !p.is_empty());
    let Some(profile) = profile else {
        return match port.filter(|p| !p.is_empty()) {
            Some(_) => Err(format!("{PORT_VAR} is set without {PROFILE_VAR}")),
            None => Ok(None),
        };
    };
    let root = PathBuf::from(&profile);
    if !root.is_absolute() {
        return Err(format!("{PROFILE_VAR} must be an absolute folder, not {}", root.display()));
    }
    if root.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return Err(format!("{PROFILE_VAR} must not contain '..'"));
    }
    if !root.is_dir() {
        return Err(format!("{PROFILE_VAR} must be a folder that exists: {}", root.display()));
    }
    // Compared and keyed as resolved paths: a junction or a link never hides a real folder
    let root = canonical(&root);
    let key = normalized(&root);
    for real in forbidden {
        let real = normalized(&canonical(real));
        if within(&key, &real) || within(&real, &key) {
            return Err(format!("{PROFILE_VAR} must be apart from Quack's own folders ({real})"));
        }
    }
    // A link or junction already inside the profile (appdata pointing at the real %APPDATA%\quack)
    // would send the app's writes out of it
    if let Some(link) = first_link_inside(&root, 0) {
        return Err(format!("{PROFILE_VAR} must hold no link or junction ({})", link.display()));
    }
    let port = match port.filter(|p| !p.is_empty()) {
        None => DEFAULT_PORT,
        Some(text) => text
            .to_str()
            .and_then(|t| t.trim().parse::<u16>().ok())
            .ok_or_else(|| format!("{PORT_VAR} must be a port number"))?,
    };
    if port < 1024 || REAL_PORTS.contains(&port) {
        return Err(format!("{PORT_VAR} {port} is not a test port (1024 or above, never 3825 or 3826)"));
    }
    Ok(Some(TestProfile { identifier: format!("{base_identifier}.test-{:08x}", short_hash(&key)), root, port }))
}

// ---------- Where a test window starts ----------
//
// tao 0.37 (platform_impl/windows/window.rs, init) keeps a window's starting position only when
// the point lies on a monitor; any other point opens the window at Windows' default place
// (CW_USEDEFAULT), on screen: OFF_SCREEN itself is never kept (measured 04/12/26: main opened at
// 128,128 on the primary monitor). Only that creation show is non-activating (MARKER_DONT_FOCUS,
// cleared once the window exists), so a test window must be created shown. It starts on a
// monitor's bottom-right corner, the first pixel past it, which tao accepts (its bounds are
// inclusive) and from which the window covers no pixel of any monitor; it is then moved to
// OFF_SCREEN, where nothing clamps it.

/** A monitor as tao sees it: its rect in physical pixels and its scale */
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Screen {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub scale: f64,
}

/**
 * Where tao 0.37 puts a window asked to start at the logical `point`: the first monitor (in
 * EnumDisplayMonitors order, which available_monitors keeps) whose bounds hold the point
 * converted with that monitor's scale (rounded, as the dpi crate does), its left bound loosened by
 * the window's frame thickness there. None: no monitor holds it, and the window opens at
 * Windows' default place.
 */
pub fn tao_start(point: (f64, f64), screens: &[Screen], frame: impl Fn(&Screen) -> i32) -> Option<(i32, i32)> {
    screens.iter().find_map(|s| {
        let (px, py) = ((point.0 * s.scale).round() as i64, (point.1 * s.scale).round() as i64);
        let (x, y, w, h, f) = (s.x as i64, s.y as i64, s.w as i64, s.h as i64, frame(s) as i64);
        (x <= px + f && px <= x + w && y <= py && py <= y + h).then_some((px as i32, py as i32))
    })
}

/** Whether a rect (x, y, width, height, physical) covers a pixel of any monitor */
pub fn on_a_screen(rect: (i32, i32, i32, i32), screens: &[Screen]) -> bool {
    let (x, y, w, h) = (rect.0 as i64, rect.1 as i64, rect.2 as i64, rect.3 as i64);
    screens.iter().any(|s| {
        let (sx, sy, sw, sh) = (s.x as i64, s.y as i64, s.w as i64, s.h as i64);
        x < sx + sw && sx < x + w && y < sy + sh && sy < y + h
    })
}

/**
 * A logical starting point tao keeps, and the physical point it gives, from which a window up to
 * `max` (physical width and height) covers no monitor pixel: the first monitor whose
 * bottom-right corner works. None when none does (the window would land on a screen).
 */
pub fn corner_start(screens: &[Screen], frame: impl Fn(&Screen) -> i32, max: (i32, i32)) -> Option<((f64, f64), (i32, i32))> {
    screens.iter().find_map(|s| {
        let logical = ((s.x as f64 + s.w as f64) / s.scale, (s.y as f64 + s.h as f64) / s.scale);
        let start = tao_start(logical, screens, &frame)?;
        (!on_a_screen((start.0, start.1, max.0, max.1), screens)).then_some((logical, start))
    })
}

// ---------- The harness's own desktop ----------
//
// real-window.mjs starts the app on a Windows desktop of its own (CreateDesktop, never switched
// to, app/harness/desktop.cs): nothing on it reaches the owner's screen or focus, so its window may
// be maximised there. QUACK_TEST_DESKTOP names that desktop. The app checks it before any window
// and ends (exit 5) unless it runs on that desktop and that desktop is not the input one; only
// then does the watch stop ending the app for a window on a monitor (that monitor is the test
// desktop's), and checks instead that the test desktop never becomes the input desktop.

pub const DESKTOP_VAR: &str = "QUACK_TEST_DESKTOP";
/** The desktops of the owner's session that a test desktop can never be */
const OWNER_DESKTOPS: [&str; 3] = ["Default", "Winlogon", "Screen-saver"];

/**
 * QUACK_TEST_DESKTOP against the desktop the app runs on (`own`) and the input desktop (`input`),
 * both by name. Ok(None): unset (or empty), the app as before. Ok(Some(name)): proven. Err: set and
 * not proven, and the app must not start.
 */
pub fn test_desktop(wanted: Option<OsString>, profile: bool, own: impl FnOnce() -> Option<String>, input: impl FnOnce() -> Option<String>) -> Result<Option<String>, String> {
    // Unset: nothing is read, so a normal start is the old path
    let Some(wanted) = wanted.filter(|w| !w.is_empty()) else { return Ok(None) };
    if !profile {
        return Err(format!("{DESKTOP_VAR} is set without {PROFILE_VAR}"));
    }
    let wanted = wanted.to_str().ok_or_else(|| format!("{DESKTOP_VAR} is not text"))?;
    if OWNER_DESKTOPS.iter().any(|d| d.eq_ignore_ascii_case(wanted)) {
        return Err(format!("{DESKTOP_VAR} names {wanted}, a desktop of the owner's"));
    }
    let (own, input) = (own(), input());
    let (own, input) = (own.as_deref(), input.as_deref());
    let own = own.ok_or("the app's own desktop could not be read")?;
    if !own.eq_ignore_ascii_case(wanted) {
        return Err(format!("the app runs on the desktop {own}, not on {wanted}"));
    }
    match input {
        None => Err("the input desktop could not be read".into()),
        Some(input) if input.eq_ignore_ascii_case(own) => Err(format!("the test desktop {own} is the input desktop: the owner would see it")),
        Some(_) => Ok(Some(own.to_string())),
    }
}

/**
 * One round of the watch on a proven test desktop: Ok(true) checked, Ok(false) the input desktop
 * could not be read (unchecked: the watch ends the app when that lasts), Err when the test desktop
 * is the one on screen.
 */
pub fn desktop_round(own: &str, input: Option<&str>) -> Result<bool, String> {
    match input {
        Some(input) if input.eq_ignore_ascii_case(own) => Err(format!("the test desktop {own} became the input desktop")),
        Some(_) => Ok(true),
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /** test_desktop with the two names already read */
    fn td(wanted: Option<OsString>, profile: bool, own: Option<&str>, input: Option<&str>) -> Result<Option<String>, String> {
        test_desktop(wanted, profile, || own.map(String::from), || input.map(String::from))
    }

    #[test]
    fn a_normal_start_reads_no_desktop_and_a_stray_variable_fails_closed() {
        // Unset: neither name is read (a normal user's start is the old path)
        let never = || -> Option<String> { panic!("a desktop name was read with QUACK_TEST_DESKTOP unset") };
        assert_eq!(test_desktop(None, false, never, never), Ok(None));
        assert_eq!(test_desktop(Some("".into()), true, never, never), Ok(None));
        // Set with no test profile: refused (exit 5) before any name is read, never ignored
        assert!(test_desktop(Some("quack-harness-1".into()), false, never, never).unwrap_err().contains(PROFILE_VAR));
    }

    #[test]
    fn the_watch_on_a_test_desktop_ends_the_app_once_it_is_on_screen() {
        assert_eq!(desktop_round("quack-harness-1", Some("Default")), Ok(true));
        assert_eq!(desktop_round("quack-harness-1", None), Ok(false));
        assert!(desktop_round("quack-harness-1", Some("Quack-Harness-1")).is_err());
    }

    #[test]
    fn a_test_desktop_is_proven_before_it_is_trusted() {
        let name = Some(OsString::from("quack-harness-1"));
        // Unset: the app as before, wherever it runs
        assert_eq!(td(None, true, Some("Default"), Some("Default")), Ok(None));
        assert_eq!(td(Some("".into()), true, Some("Default"), Some("Default")), Ok(None));
        // On it, and it is not the input desktop: proven
        assert_eq!(td(name.clone(), true, Some("quack-harness-1"), Some("Default")), Ok(Some("quack-harness-1".into())));
        assert_eq!(td(name.clone(), true, Some("QUACK-HARNESS-1"), Some("Default")), Ok(Some("QUACK-HARNESS-1".into())), "names compare in any case");
        // Started on the owner's desktop (a plain spawn): refused, before any window
        assert!(td(name.clone(), true, Some("Default"), Some("Default")).is_err());
        // Another desktop than the one named
        assert!(td(name.clone(), true, Some("quack-harness-2"), Some("Default")).is_err());
        // The owner switched to it, or nothing can say which one he sees
        assert!(td(name.clone(), true, Some("quack-harness-1"), Some("quack-harness-1")).unwrap_err().contains("input desktop"));
        assert!(td(name.clone(), true, Some("quack-harness-1"), None).is_err());
        assert!(td(name.clone(), true, None, Some("Default")).is_err());
        // A name of the owner's desktops, even with the app on it, or no test profile at all
        for owner in ["Default", "default", "Winlogon", "Screen-saver"] {
            assert!(td(Some(owner.into()), true, Some(owner), Some("quack-harness-1")).is_err(), "{owner}");
        }
        assert!(td(name, false, Some("quack-harness-1"), Some("Default")).is_err());
    }

    // The owner's two monitors as tao listed them (window-probe.mjs, 04/12/26, physical): a
    // 3840 x 2160 at 150 % on the left, first, and the 2560 x 1440 primary at 125 %
    const LEFT: Screen = Screen { x: -3840, y: 0, w: 3840, h: 2160, scale: 1.5 };
    const PRIMARY: Screen = Screen { x: 0, y: 0, w: 2560, h: 1440, scale: 1.25 };

    #[test]
    fn tao_drops_an_off_screen_start_and_keeps_a_corner() {
        let screens = [LEFT, PRIMARY];
        // OFF_SCREEN is on no monitor: Windows' default place, on screen
        assert_eq!(tao_start(OFF_SCREEN, &screens, |_| 11), None);
        // The left monitor's corner, the first pixel past it: kept (the probe read main at
        // 0,2160), under the primary's bottom edge, so a window from there covers nothing
        let (logical, start) = corner_start(&screens, |_| 11, (1936, 1366)).unwrap();
        assert_eq!((logical, start), ((0.0, 1440.0), (0, 2160)));
        assert!(!on_a_screen((start.0, start.1, 1936, 1366), &screens));
        // The primary's own corner works as well
        assert_eq!(tao_start((2048.0, 1152.0), &[PRIMARY], |_| 11), Some((2560, 1440)));
        // One pixel back would cover a monitor pixel
        assert!(on_a_screen((-1, 2159, 10, 10), &screens));
    }

    #[test]
    fn a_corner_with_a_monitor_beyond_it_is_skipped() {
        // A monitor to the right of the primary, lower: the primary's corner would land on it
        let right = Screen { x: 2560, y: 400, w: 1920, h: 1080, scale: 1.0 };
        let screens = [PRIMARY, right];
        let (_, start) = corner_start(&screens, |_| 0, (1500, 1000)).unwrap();
        assert_eq!(start, (4480, 1480), "the right monitor's own corner");
        assert!(!on_a_screen((start.0, start.1, 1500, 1000), &screens));
        // A small monitor left of a big one: its corner is the big one's left edge, so a window
        // from there would cover the big one; the big one's own corner is taken
        let small = Screen { x: -1000, y: 0, w: 1000, h: 500, scale: 1.0 };
        let big = Screen { x: 0, y: 0, w: 4000, h: 3000, scale: 2.0 };
        assert_eq!(tao_start((0.0, 500.0), &[small, big], |_| 0), Some((0, 500)));
        assert_eq!(corner_start(&[small, big], |_| 0, (1500, 1000)), Some(((2000.0, 1500.0), (4000, 3000))));
        // No monitor at all: nothing to start on
        assert_eq!(corner_start(&[], |_| 0, (1500, 1000)), None);
    }

    fn temp_profile(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("quack-test-profile-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn unset_means_the_app_as_always() {
        assert_eq!(resolve(None, None, "dev.enderex.quack.dev", &[]), Ok(None));
        assert_eq!(resolve(Some("".into()), Some("".into()), "dev.enderex.quack.dev", &[]), Ok(None));
        assert!(resolve(None, Some("3900".into()), "dev.enderex.quack.dev", &[]).is_err(), "a port alone is a mistake, not ignored");
    }

    #[test]
    fn a_profile_gets_its_own_identifier_port_and_folders() {
        let dir = temp_profile("own");
        let profile = resolve(Some(dir.clone().into()), None, "dev.enderex.quack.dev", &[]).unwrap().unwrap();
        assert_eq!(profile.port, DEFAULT_PORT);
        assert!(profile.identifier.starts_with("dev.enderex.quack.dev.test-"), "{}", profile.identifier);
        assert_ne!(profile.identifier, "dev.enderex.quack.dev", "the installed app's single-instance key");
        assert_eq!(profile.appdata(), canonical(&dir).join("appdata"));
        assert_eq!(profile.webview_dir(), canonical(&dir).join("webview"));
        let custom = resolve(Some(dir.clone().into()), Some("3901".into()), "dev.enderex.quack.dev", &[]).unwrap().unwrap();
        assert_eq!(custom.port, 3901);
        // Another folder, another key: two test runs at once never hand off to each other
        let other = temp_profile("other");
        let second = resolve(Some(other.clone().into()), None, "dev.enderex.quack.dev", &[]).unwrap().unwrap();
        assert_ne!(profile.identifier, second.identifier);
        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::remove_dir_all(other);
    }

    #[test]
    fn a_profile_that_could_reach_the_real_one_refuses_to_start() {
        let dir = temp_profile("refuse");
        let id = "dev.enderex.quack.dev";
        for port in ["3825", "3826", "80", "0", "x", "70000"] {
            assert!(resolve(Some(dir.clone().into()), Some(port.into()), id, &[]).is_err(), "port {port}");
        }
        assert!(resolve(Some("relative\\folder".into()), None, id, &[]).is_err());
        assert!(resolve(Some(dir.join("missing").into()), None, id, &[]).is_err(), "a typo never creates a folder");
        assert!(resolve(Some(dir.join("..").join("x").into()), None, id, &[]).is_err());
        // Inside a real folder, or holding one
        let real = dir.join("Roaming").join("quack");
        std::fs::create_dir_all(real.join("inside")).unwrap();
        assert!(resolve(Some(real.join("inside").into()), None, id, &[real.clone()]).is_err());
        assert!(resolve(Some(dir.join("Roaming").into()), None, id, &[real.clone()]).is_err());
        let upper = PathBuf::from(dir.to_string_lossy().to_uppercase());
        if cfg!(windows) {
            assert!(resolve(Some(upper.join("ROAMING").join("QUACK").join("INSIDE").into()), None, id, &[real.clone()]).is_err(), "any case");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_into_a_real_folder_is_seen_inside_it() {
        let dir = temp_profile("junction");
        let real = dir.join("Roaming").join("quack");
        std::fs::create_dir_all(real.join("inside")).unwrap();
        // mklink /J needs no administrator, unlike a symbolic link
        let link = dir.join("link");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&real).output().unwrap();
        assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
        // Removed even when an assert fails: the junction first (remove_dir does not follow it)
        struct Cleanup(PathBuf, PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.1);
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(dir.clone(), link.clone());
        let id = "dev.enderex.quack.dev";
        assert!(resolve(Some(link.join("inside").into()), None, id, &[real.clone()]).is_err(), "through the junction");
        assert!(resolve(Some(link.clone().into()), None, id, &[real.clone()]).is_err(), "the junction itself");
        // A forbidden folder named through the junction is resolved too
        let apart = dir.join("apart");
        std::fs::create_dir_all(&apart).unwrap();
        assert!(resolve(Some(real.join("inside").into()), None, id, &[link.clone()]).is_err());
        let ok = resolve(Some(apart.clone().into()), None, id, &[link.clone()]).unwrap().unwrap();
        assert_eq!(normalized(&ok.root), normalized(&canonical(&apart)), "the profile is used as resolved");
        // A junction already inside the profile, say appdata into the real folder, is refused
        let profile = dir.join("profile");
        std::fs::create_dir_all(profile.join("nested")).unwrap();
        let inner = profile.join("nested").join("appdata");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&inner).arg(&real).output().unwrap();
        assert!(made.status.success());
        struct Unlink(PathBuf);
        impl Drop for Unlink {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir(&self.0);
            }
        }
        let _unlink = Unlink(inner.clone());
        let refused = resolve(Some(profile.clone().into()), None, id, &[]).unwrap_err();
        assert!(refused.contains("no link or junction"), "{refused}");
        std::fs::remove_dir(&inner).unwrap();
        assert!(resolve(Some(profile.clone().into()), None, id, &[]).unwrap().is_some(), "without it the profile is fine");
    }
}
