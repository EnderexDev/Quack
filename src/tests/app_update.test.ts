import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app");
const read = (p: string) => fs.readFileSync(path.join(app, p), "utf8");

// 22/10/26: the background check runs every 6 hours, so a release published right after the app
// opened only showed after a restart. Settings has a button that checks now.
test("Settings can check for an update now", () => {
  const main = read("src-tauri/src/main.rs");
  assert.match(main, /#\[tauri::command\]\r?\nasync fn check_update\(/);
  const handlers = main.slice(main.indexOf("generate_handler!["), main.indexOf("])", main.indexOf("generate_handler![")));
  assert.match(handlers, /\bcheck_update,/, "check_update is registered as a command");

  const ui = read("ui/main.js");
  const settings = ui.slice(ui.indexOf("async function renderSettings("), ui.indexOf("// ---------- Navigation"));
  assert.match(settings, /invoke\("check_update"\)/);
  assert.match(settings, /t\("checkUpdate"\)/);
});

// 09/11/26: not every app update changes the plugin, so Settings shows the plugin's own version
// (the app version that last changed it), read when Settings opens: the install runs on its own
// thread at start and can finish after the window first asked the app for its info
test("Settings shows the version of the plugin in Studio's Plugins folder", () => {
  const main = read("src-tauri/src/main.rs");
  assert.match(main, /#\[tauri::command\]\r?\nfn plugin_version\(\) -> Option<String>/);
  const handlers = main.slice(main.indexOf("generate_handler!["), main.indexOf("])", main.indexOf("generate_handler![")));
  assert.match(handlers, /\bplugin_version,/, "plugin_version is registered as a command");

  const ui = read("ui/main.js");
  const settings = ui.slice(ui.indexOf("async function renderSettings("), ui.indexOf("// ---------- Navigation"));
  assert.match(settings, /invoke\("plugin_version"\)/);
  assert.match(settings, /t\("pluginVersion"\)/);
  const i18n = read("ui/i18n.js");
  for (const key of ["pluginVersion", "pluginVersionHint", "pluginVersionUnknown"]) {
    assert.equal([...i18n.matchAll(new RegExp(`\\n\\s+${key}: "`, "g"))].length, 2, key);
  }
});

test("every language has the update check's texts", async () => {
  const i18n = read("ui/i18n.js");
  for (const key of ["checkUpdate", "checkingUpdate", "upToDate"]) {
    assert.equal([...i18n.matchAll(new RegExp(`\\n\\s+${key}: "`, "g"))].length, 2, key);
  }
  assert.equal([...i18n.matchAll(/upToDate: "[^"]*\{version\}/g)].length, 2, "upToDate names the version");
});

// 08/11/26: a Dev update after a one-line change took 116 s, nearly all of it fat LTO over the
// whole program. Dev builds skip it (21 s); Official keeps Cargo.toml's release profile.
test("Dev updates build without LTO, Official keeps the release profile", () => {
  const publish = read("scripts/publish-dev-update.mjs");
  assert.match(publish, /CARGO_PROFILE_RELEASE_LTO: "false"/);
  assert.match(publish, /CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16"/);
  const env = publish.slice(publish.indexOf("const env = {"), publish.indexOf("};", publish.indexOf("const env = {")));
  assert.match(env, /\.\.\.DEV_PROFILE_ENV,/, "the build's env carries the Dev profile");

  const cargo = read("src-tauri/Cargo.toml");
  const release = cargo.slice(cargo.indexOf("[profile.release]"));
  assert.match(release, /^lto = true$/m, "Official still builds with LTO");
  assert.match(release, /^codegen-units = 1$/m);
});

// 09/11/26: the rule an AI keeps in its instructions file, copied from the app and pasted to the AI,
// which puts it in place or swaps an older copy. The app runs the shipped `rule --prompt`.
test("Settings copies the rule for AI from the shipped command", () => {
  const main = read("src-tauri/src/main.rs");
  assert.match(main, /#\[tauri::command\]\r?\nasync fn ai_rule\(/);
  assert.match(main, /"rule", "--prompt", "--json"/);
  const handlers = main.slice(main.indexOf("generate_handler!["), main.indexOf("])", main.indexOf("generate_handler![")));
  assert.match(handlers, /\bai_rule,/, "ai_rule is registered as a command");

  const ui = read("ui/main.js");
  const card = ui.slice(ui.indexOf("function mcpCard("), ui.indexOf("async function renderSettings("));
  assert.match(card, /ruleButton\(\)/);
  assert.match(card, /invoke\("ai_rule"\)/);
  assert.match(card, /navigator\.clipboard\.writeText/);

  const i18n = read("ui/i18n.js");
  for (const key of ["ruleNote", "ruleCopy", "ruleCopied"]) {
    assert.equal([...i18n.matchAll(new RegExp(`\\n\\s+${key}: "`, "g"))].length, 2, key);
  }
  assert.equal([...i18n.matchAll(/ruleCopied: "[^"]*\{version\}/g)].length, 2, "ruleCopied names the version");
});

// 09/11/26: Settings keeps the Open Cloud key (through the shipped `cloud`, the key on stdin),
// and a notice asks to give the AI the new rule until the user says they did
test("Settings saves the Open Cloud key through `cloud`, and the rule notice stays until confirmed", () => {
  const main = read("src-tauri/src/main.rs");
  assert.match(main, /#\[tauri::command\]\r?\nasync fn cloud_settings\(/);
  const handlers = main.slice(main.indexOf("generate_handler!["), main.indexOf("])", main.indexOf("generate_handler![")));
  assert.match(handlers, /\bcloud_settings,/);
  const command = main.slice(main.indexOf("async fn cloud_settings("), main.indexOf("/** The daemon settings"));
  assert.match(command, /"--key-stdin"/, "the key goes on stdin");
  assert.ok(!/format!\("--key/.test(command), "never on the command line");
  assert.match(main, /rule_seen: Option<String>/);

  const html = read("ui/index.html");
  assert.match(html, /id="ruleUpdate"/);
  const ui = read("ui/main.js");
  const notice = ui.slice(ui.indexOf("function renderRuleNotice("), ui.indexOf("async function copyText("));
  assert.match(notice, /seen !== version/, "shown while the confirmed version is not the shipped one");
  assert.match(notice, /invoke\("set_settings", \{ ruleSeen: version \}\)/, "only the confirm click hides it");
  assert.match(ui, /invoke\("cloud_settings"/);
  // 10/11/26: Connect to AI writes only the folders ticked in its dialog (Settings and the notice
  // alike), never every account folder found
  assert.match(notice, /await aiConnectDialog\(\)/, "the notice asks which AIs");
  const card = ui.slice(ui.indexOf("function mcpCard("), ui.indexOf("function ruleButton("));
  assert.match(card, /await aiConnectDialog\(\)/, "Settings asks which AIs");
  assert.ok(!/invoke\("ai_clients", \{ connect: true \}\)/.test(ui), "no connect without the folders chosen");
  assert.match(ui, /invoke\("ai_clients", \{ connect: true, only \}\)/);
  assert.match(ui, /invoke\("set_settings", \{ aiTargets:/, "the choice is remembered");
  assert.match(main, /ai_targets: Option<Vec<String>>/);
  const aiCommand = main.slice(main.indexOf("async fn ai_clients("), main.indexOf("async fn ai_rule("));
  assert.match(aiCommand, /"--exact"/, "the ids go as exact ids");
  assert.match(aiCommand, /ids\.is_empty\(\)/, "nothing ticked connects nothing");

  const i18n = read("ui/i18n.js");
  for (const key of ["aiPickTitle", "aiPickNote", "aiPickKeep", "ruleLabel", "ruleFirst", "ruleChanged", "ruleConnected", "ruleDone", "cloudCard", "cloudNote", "cloudKeySaved", "cloudKeySavedShort", "cloudSave", "cloudRemove", "cloudFile"]) {
    assert.equal([...i18n.matchAll(new RegExp(`\\n\\s+${key}: "`, "g"))].length, 2, key);
  }
});

// 18/11/26: Quit stopped the hub this app started, and the poll, seeing it exit, started a new one
// before the app's process ended: a hub left running after Quit. The quit raises a flag first,
// and every start of a hub (the poll's, a restart's) is refused once it is up. The race itself is
// the Rust test the_poll_starts_no_hub_after_the_quit_stops_its_own (cargo test).
test("no hub starts once the app quits", () => {
  const main = read("src-tauri/src/main.rs");
  const stop = main.slice(main.indexOf("fn stop_hub("), main.indexOf("\nfn main()"));
  assert.ok(stop.indexOf("quitting.store(true") >= 0 && stop.indexOf("quitting.store(true") < stop.indexOf(".lock()"), "the flag goes up before the stop waits on the hub");
  const claim = main.slice(main.indexOf("fn claim_hub_slot<"), main.indexOf("fn stop_own_hub("));
  assert.match(claim, /quitting\.load\(/);
  const spawn = main.slice(main.indexOf("fn spawn_hub_with("), main.indexOf("fn remember_token("));
  assert.match(spawn, /claim_hub_slot\(&shared\.hub, &shared\.quitting\)/, "the poll's start goes through the slot");
  assert.doesNotMatch(spawn, /shared\.hub\.lock\(\)/, "no start takes the slot around the flag");
  const restart = main.slice(main.indexOf("fn restart_hub_now("), main.indexOf("async fn restart_hub("));
  const replaceAt = restart.indexOf(".replace(");
  assert.ok(restart.indexOf("quitting.load(") >= 0 && replaceAt >= 0 && restart.indexOf("quitting.load(") < replaceAt, "a restart while quitting keeps the old hub the app's, for the quit to stop");
});
