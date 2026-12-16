import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (p: string) => fs.readFileSync(path.join(app, p), "utf8").replace(/\r\n/g, "\n");

/** The body of `fn name(` in main.rs, up to the next top-level item */
function body(main: string, signature: string): string {
  const start = main.indexOf(signature);
  assert.ok(start >= 0, `${signature} is in main.rs`);
  const end = main.indexOf("\n}\n", start);
  return main.slice(start, end);
}

// 18/11/26: the redesigned window had only been seen in a headless browser. QUACK_TEST_PROFILE
// opens a debug build's real window next to the installed Quack Dev, which other sessions sync
// games with all day: nothing of the test may reach its settings, token, hub, plugin or PATH.
test("a test profile keeps the app away from the installed one", () => {
  const profile = read("src-tauri/src/test_profile.rs");
  assert.match(profile, /pub const PROFILE_VAR: &str = "QUACK_TEST_PROFILE";/);
  assert.match(profile, /const REAL_PORTS: \[u16; 2\] = \[3825, 3826\];/);

  const main = read("src-tauri/src/main.rs");
  // Everything under %APPDATA% (settings, token, hub log, registry) follows the profile
  assert.match(body(main, "fn appdata() -> PathBuf {"), /Some\(profile\) => profile\.appdata\(\)/);
  // ...and so do the hub, its daemons and the CLI it starts
  assert.match(body(main, "fn hidden_command(program: &str) -> Command {"), /command\.env\("APPDATA", profile\.appdata\(\)\)/);
  // Nothing written to the machine, and no update looked for or installed
  for (const signature of [
    "fn install_plugin(app: &AppHandle) {",
    "fn install_cli(app: &AppHandle) {",
    "fn update_loop(app: AppHandle) {",
    "fn finish_update(app: AppHandle) {",
    "fn early_update_takeover(settings: &Settings)",
    "async fn check_update(app: AppHandle)",
    "async fn install_update(app: AppHandle)",
    "fn set_autostart(app: AppHandle, enabled: bool)",
    "fn get_autostart(app: AppHandle) -> bool {",
    "fn make_folder(path: String)",
    "async fn ai_clients(app: AppHandle, connect: bool",
    // Nothing on the owner's screen or speakers from the poll: no toast, no chime, no window
    // shown for a waiting write (04/12/26)
    "fn notify_user(app: &AppHandle, title: &str, body: &str) {",
    "fn alert_approval(app: &AppHandle, language: &str, approval: &Value)",
  ]) {
    const head = body(main, signature).split("\n").slice(0, 5).join("\n");
    assert.match(head, /test_profile\(\)\.is_some\(\)/, `${signature} stops first in a test profile`);
  }
  // Its own single-instance key, hub port and registry, and WebView2 folder
  assert.match(main, /context\.config_mut\(\)\.identifier = profile\.identifier\.clone\(\);[\s\S]*?tauri::Builder::default\(\)/);
  assert.match(main, /\.build\(context\)/);
  assert.match(main, /settings\.hub_port = profile\.port;\n\s+settings\.registry = profile\.appdata\(\)/);
  assert.match(body(main, "fn build_window(app: &AppHandle, label: &str)"), /profile\.webview_dir\(\)/);
  // Never activated: built without the focus, and never shown or focused again
  // The poll's notifications all go through notify_user (none called directly), and its waiting
  // writes through alert_approval
  const poll = body(main, "fn poll_loop(app: AppHandle) {");
  assert.doesNotMatch(poll, /\.notification\(\)/);
  // A new conflict, a new production error, a key that cannot read a game's errors, and the same
  // for a linked game (16/12/26)
  assert.equal([...poll.matchAll(/notify_user\(&app, /g)].length, 4);
  const testWindow = body(main, "fn test_window(app: &AppHandle, config:");
  assert.match(testWindow, /config\.focus = false;\n\s+config\.focusable = false;/);
  // Off every screen (04/12/26: tao drops a start on no monitor and opens the window on screen):
  // a monitor corner tao keeps, or no start at all; shown only by its creation, hidden for the probe
  assert.match(testWindow, /test_profile::corner_start\(/);
  assert.match(testWindow, /std::process::exit\(2\);/);
  assert.match(testWindow, /config\.visible = probe_file\(\)\.is_none\(\);/);
  assert.match(testWindow, /config\.x = Some\(start\.0\);\n\s+config\.y = Some\(start\.1\);/);
  // Moved off screen as soon as built, then checked and watched for the app's life
  // Where tao put it is checked against the computed corner before the move: a mismatch ends the app
  const build = body(main, "fn build_window(app: &AppHandle, label: &str)");
  assert.match(build, /if actual != expected \{\n\s+refuse\(&format!\("\{label\} started at/);
  assert.match(build, /refuse\([^\n]+\n\s+\}\n\s+let _ = window\.set_position\(off_screen_point\(label\)\);/);
  // The probes are compiled into debug builds only
  assert.match(main, /#\[cfg\(not\(debug_assertions\)\)\]\nfn run_probe\(_app: &AppHandle\) -> bool \{\n\s+false\n\}/);
  assert.match(main, /#\[cfg\(not\(debug_assertions\)\)\]\nfn probe_file\(\) -> Option<PathBuf> \{\n\s+None\n\}/);
  for (const probe of ["fn guard_probe(", "fn window_probe(", "fn window_facts("]) assert.match(main, new RegExp(`#\\[cfg\\(debug_assertions\\)\\]\\n${probe.replace("(", "\\(")}`));
  assert.match(main, /refuse_on_screen\(app\.handle\(\), label, true\);\n\s+\}\n\s+let handle = app\.handle\(\)\.clone\(\);\n\s+thread::spawn\(move \|\| watch_off_screen\(handle\)\);/);
  // Fails closed: no monitor read, or (in setup) an unreadable rect, ends the app too
  const refuse = body(main, "fn refuse_on_screen(app: &AppHandle, label: &str, strict: bool)");
  assert.match(refuse, /_ if screens\.is_empty\(\) => \(strict\.then/);
  assert.match(refuse, /None => \(strict\.then/);
  assert.match(body(main, "fn refuse(text: &str) -> ! {"), /std::process::exit\(3\);/);
  // The watch: an unchecked window for 10 rounds ends the app, the quit stops the watch
  const watch = body(main, "fn watch_off_screen(app: AppHandle) {");
  assert.match(watch, /if unchecked >= 10 && !app\.state::<Shared>\(\)\.quitting/);
  assert.match(watch, /quitting\.load\(Ordering::SeqCst\) \{\n\s+return;/);
  assert.match(body(main, "fn show_main_window(app: &AppHandle) {"), /if test_profile\(\)\.is_some\(\) \{\n\s+return;/);
  // An unusable profile stops the app before anything runs
  assert.match(main, /fn main\(\) \{\n[\s\S]{0,400}test_profile::resolve\([\s\S]{0,300}std::process::exit\(2\)/);
});

// 04/12/26: the harness runs the app on a Windows desktop of its own (app/harness/desktop.cs),
// where a maximised window is on that desktop's monitor and nobody sees it. The app trusts that
// only once proven, and before any window: QUACK_TEST_DESKTOP set and not proven ends it (5).
test("a test desktop is proven before any window, and only then relaxes the watch", () => {
  const profile = read("src-tauri/src/test_profile.rs");
  assert.match(profile, /pub const DESKTOP_VAR: &str = "QUACK_TEST_DESKTOP";/);
  assert.match(profile, /const OWNER_DESKTOPS: \[&str; 3\] = \["Default", "Winlogon", "Screen-saver"\];/);
  const main = read("src-tauri/src/main.rs");
  // In main, right after the profile and before the builder (whose setup builds the windows)
  assert.match(main, /let _ = TEST_PROFILE\.set\(profile\);\n(\s+\/\/[^\n]*\n)+\s+let desktop = test_profile::test_desktop\([\s\S]{0,300}std::process::exit\(5\);[\s\S]*?let _ = TEST_DESKTOP\.set\(desktop\);[\s\S]*?tauri::Builder::default\(\)/);
  // The names are read only when the variable is set: the readers are passed, never called here
  // (a normal user's start reads no desktop, 04/12/26 review)
  assert.match(main, /test_profile::test_desktop\([^\n]*, own_desktop, input_desktop\)/);
  // The watch: a monitor check unless the desktop is proven, then the input desktop each round
  const watch = body(main, "fn watch_off_screen(app: AppHandle) {");
  assert.match(watch, /match test_desktop\(\) \{[\s\S]*?Some\(own\) => match test_profile::desktop_round\(own, input_desktop\(\)\.as_deref\(\)\)[\s\S]*?Err\(reason\) => refuse\(&reason\)[\s\S]*?None => \["main", "tray"\]\.map\(\|label\| refuse_on_screen\(&app, label, false\)\)/);
  // The setup's strict check stays as it was, on any desktop
  assert.match(main, /for label in \["main", "tray"\] \{\n\s+refuse_on_screen\(app\.handle\(\), label, true\);/);
});
