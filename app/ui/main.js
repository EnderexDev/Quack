// The main window: games on the left, the chosen game's output, playtest, merges and folder
// on the right, plus the conflict view and settings.
import { api, h, invoke, listen, nameOf, popIn, shortPath, start, toast } from "./common.js";
import { relabelWindowControls, windowControls, windowLayer } from "./windowcontrols.js";
import { applyStatic, duration, getLanguage, t, tn } from "./i18n.js";
import { every } from "./idle.js";
import { connectOutcome, modelChoice, modelLabel, modelPill } from "./aiview.js";
import { jobWait, knownFields, recentOf, runningFirst, stuckOf, todayOf } from "./queueview.js";
import { errorSubline, errorTabs, linkedGamesOf } from "./errorview.js";
import { ANALYSIS_TABS, analysisTabOf, newErrorsCount } from "./errorview.js";
import { ONBOARDING_STEPS, TAB_LINES, clampStep, firstLanguage, onboardingDue } from "./onboarding.js";
import { cardView, lookupRunner, prefillName } from "./gamecard.js";
import { CLOUD_POLICY, GAME_INFO, LINKED_ERRORS, hubLacks, placeIdOf, restartLine } from "./oldhub.js";
import { connectChecklist, pluginBehind } from "./connect.js";
import { freshNotice, freshPlugin, pluginLoaded } from "./connect.js";

const LOG_LINES_KEPT = 3000;
const LOG_POLL_MS = 1000;
const MERGES_POLL_MS = 2000;
/** Above this many cells the line diff is skipped and both versions are shown whole */
const DIFF_MAX_CELLS = 4_000_000;
const CONTEXT_LINES = 3;

const ui = {
  /** A new version of the app, downloaded and waiting for the click */
  update: null,
  /** The rule for AI this install ships ({ version, text }), for the notice */
  rule: null,
  /** The app's version and the build of the hub it ships (null in a debug run) */
  app: { version: "", build: null },
  settings: { hubPort: 3826, language: "en" },
  hub: { online: false },
  placeId: null,
  view: "overview",
  conflictsOnly: false,
  conflictId: null,
  register: null,
  /** The code editors on this computer, the one "Open in …" uses first (Rust ranks them) */
  editors: [],
  /** The plugin in Studio's Plugins folder (its stamp), null when none, undefined until read */
  plugin: undefined,
  /** The Analysis screen's tab picked in this window (errorview.js ANALYSIS_TABS); Findings first */
  analysisTab: "findings",
};
const logs = new Map(); // placeId -> { next, lines, reading }
let contentKey = "";
let mergesTimer;
let queueTimer;
const contentCleanups = [];
const onContentStop = (fn) => contentCleanups.push(fn);
/** Bumped on every content render: an async view drops its work once a newer one started */
let generation = 0;

const side = document.getElementById("side");
const main = document.getElementById("main");
const openCode = document.getElementById("openCode");
const mergeBadge = document.getElementById("mergeBadge");
const analysisBadge = document.getElementById("analysisBadge");
const crumb = document.getElementById("crumb");

const compactFmt = { en: new Intl.NumberFormat("en", { notation: "compact" }), pt: new Intl.NumberFormat("pt-BR", { notation: "compact" }) };
const compact = (n) => (n === undefined || n === null ? "–" : compactFmt[getLanguage()].format(n));
const state = () => ui.hub.state;
const placeOf = (placeId) => state()?.places.find((p) => p.placeId === placeId);
const sessionOf = (placeId) => state()?.sessions.find((s) => s.placeId === placeId);
const fail = (error) => toast(t("error", { e: error }), true);

// ---------- Log ----------

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const SYMBOL_CLASS = { "✓": "ok", "+": "ok", "~": "chg", "−": "del", "ℹ": "info", "⚠": "warn", "✗": "err" };

/** One raw log line (colour codes still in) into what the views show */
function parseLine(raw) {
  // Playtest levels survive only as colours: red for errors, yellow for warnings
  const level = raw.includes("\x1b[31m") ? "err" : raw.includes("\x1b[33m") ? "warn" : "";
  const text = raw.replace(ANSI, "").replace(/\r$/, "");
  if (!text.trim()) return null;
  // One playtest message per log line: the daemon writes its own line breaks as U+2028
  let m = /^\s+(\d\d:\d\d:\d\d)\.\d+\s{2}(.*)\s{2}-\s{2}(Server|Client)$/s.exec(text);
  if (m) return { play: true, time: m[1], msg: m[2].replaceAll("\u2028", "\n"), src: m[3], level };
  m = /^\[(\d\d:\d\d:\d\d)\.\d+\]\s(\S+)\s?(.*)$/.exec(text);
  if (m) return { play: false, time: m[1], sym: m[2], msg: m[3], level };
  if (text.startsWith("=====")) return { play: false, sep: true, msg: text.replace(/=+/g, "").trim() };
  return { play: false, time: "", sym: "", msg: text, level };
}

function lineNode(line) {
  if (line.sep) return h("div", { class: "ln sep" }, `── ${line.msg} ──`);
  if (line.play) {
    return h("div", { class: `ln ${line.level}` }, h("span", { class: "t" }, line.time), "  ", h("span", { class: "msg" }, line.msg), "  ", h("span", { class: "src" }, line.src));
  }
  const cls = SYMBOL_CLASS[line.sym] ?? "";
  const routine = (line.level === "warn" && cls === "chg") || (line.level === "err" && cls === "del") ? " routine" : "";
  return h("div", { class: `ln ${line.level}${routine}` }, h("span", { class: "t" }, line.time), " ", h("span", { class: cls }, line.sym), " ", h("span", { class: `msg ${cls === "warn" || cls === "err" ? cls : ""}` }, line.msg));
}

async function readLog(placeId) {
  const place = placeOf(placeId);
  if (!place) return;
  let log = logs.get(placeId);
  // A place registered again to another folder has another log: its cursor and lines go
  const moved = log !== undefined && log.folder !== place.folder;
  if (!log || moved) {
    log = { folder: place.folder, next: undefined, lines: [], reading: false };
    logs.set(placeId, log);
  }
  if (log.reading) return;
  log.reading = true;
  try {
    const from = log.next === undefined ? "" : `&from=${log.next}`;
    const chunk = await api.get(`/api/log?placeId=${placeId}${from}&ansi=1`);
    // Replaced while this read was out: the answer belongs to the old folder
    if (logs.get(placeId) !== log) return;
    if (moved) chunk.reset = true;
    if (chunk.reset) log.lines = [];
    log.next = chunk.next;
    const rawLines = chunk.text ? chunk.text.split("\n") : [];
    // Parse only the tail when a reset/first read delivers far more lines than can be retained
    const slice = rawLines.length > LOG_LINES_KEPT * 2 ? rawLines.slice(-LOG_LINES_KEPT * 2) : rawLines;
    const fresh = [];
    for (let i = 0; i < slice.length; i++) {
      const parsed = parseLine(slice[i]);
      if (parsed) fresh.push(parsed);
    }
    if (fresh.length || chunk.reset) {
      // A 1 MB chunk of short lines is too many for push(...spread): keep only what is retained
      const kept = fresh.length > LOG_LINES_KEPT ? fresh.slice(-LOG_LINES_KEPT) : fresh;
      for (const line of kept) log.lines.push(line);
      if (log.lines.length > LOG_LINES_KEPT) log.lines.splice(0, log.lines.length - LOG_LINES_KEPT);
      if (placeId === ui.placeId) appendLog(kept, chunk.reset);
    }
  } catch {
    // the hub went away: the next state tick says so
  } finally {
    log.reading = false;
  }
}

/** Add lines to the open log view, keeping it pinned to the bottom if it was */
function appendLog(lines, reset) {
  if (ui.view === "overview") return renderRecent();
  const box = document.getElementById("log");
  if (!box || (ui.view !== "output" && ui.view !== "playtest")) return;
  const playtest = ui.view === "playtest";
  if (reset) box.replaceChildren();
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const shown = lines.filter((l) => l.play === playtest);
  if (!shown.length && box.childElementCount) return;
  box.querySelector(".empty")?.remove();
  const frag = document.createDocumentFragment();
  for (const line of shown.slice(-LOG_LINES_KEPT)) frag.append(lineNode(line));
  box.append(frag);
  while (box.childElementCount > LOG_LINES_KEPT) box.firstElementChild.remove();
  if (!box.childElementCount) box.append(h("div", { class: "empty" }, t(playtest ? "noPlaytest" : "noLog")));
  if (atBottom || reset) box.scrollTop = box.scrollHeight;
}

every(LOG_POLL_MS, () => {
  if (!ui.hub.online || !ui.placeId || !["overview", "output", "playtest"].includes(ui.view)) return;
  if (ui.view === "overview" && ui.conflictsOnly) return;
  // Without a running daemon the log file cannot grow once read
  if (!sessionOf(ui.placeId) && logs.get(ui.placeId)?.next !== undefined) return;
  readLog(ui.placeId);
});

// ---------- Projects, settings shortcuts and header ----------

let sideKey = "";
let topKey = "";

function renderSide() {
  const s = state();
  // Redrawn only when what it shows changes: rebuilding the button under the pointer every
  // second would restart its hover lift
  // In Settings the panel holds only Settings' index: a game's change must not redraw it away
  const key = ui.view === "settings" ? JSON.stringify([ui.hub.online, "settings", getLanguage(), !!s]) : JSON.stringify([ui.hub.online, ui.placeId, ui.view, getLanguage(),
    s?.places.map((p) => [p.placeId, p.name, p.conflicts]),
    s?.sessions.map((x) => [x.placeId, x.studioConnected]),
    s?.refused.map((r) => [r.placeId, r.placeName])]);
  if (key === sideKey) return;
  sideKey = key;
  side.replaceChildren();
  if (!ui.hub.online || !s) return;
  // Settings: the panel is its index of sections (renderSettings moves its index into the slot),
  // with no title: the page's big title already says Settings, and so does the title bar's path
  if (ui.view === "settings") {
    side.append(h("div", { id: "setIndexSlot", class: "side-index" }));
    return;
  }
  side.append(h("span", { class: "side-title" }, t("setGames")));
  const sessions = new Map(s.sessions.map((x) => [x.placeId, x]));
  const connected = s.places.filter((p) => sessions.get(p.placeId)?.studioConnected);
  const others = s.places.filter((p) => !sessions.get(p.placeId)?.studioConnected);
  const item = (place, dot) => h("button", {
    class: `game${place.placeId === ui.placeId ? " sel" : ""}`,
    onclick: () => select(place.placeId, "overview"),
  }, h("span", { class: `dot ${place.conflicts ? "warn" : dot}` }), h("b", { class: "grow" }, nameOf(place)));
  if (connected.length) side.append(h("span", { class: "label" }, t("connected")), ...connected.map((p) => item(p, "live")));
  if (others.length) side.append(h("span", { class: "label" }, t("offlineGames")), ...others.map((p) => item(p, "")));
  if (s.refused.length) {
    side.append(h("span", { class: "label" }, t("refused")), ...s.refused.map((r) => h("button", {
      class: "game", onclick: () => openRegister(r),
    }, h("span", { class: "dot bad" }), h("b", { class: "grow" }, nameOf(r)))));
  }
  // Below the games: add one
  side.append(
    h("span", { class: "grow" }),
    h("button", { class: "side-add", onclick: () => openRegister(null) }, t("addFolder")),
  );
}

/** A screen's name, as the rail's icon, the title bar's path and the big title say it */
function viewName(view) {
  if (view === "overview") return t("overview");
  if (view === "projects") return t("projects");
  if (view === "output") return t("output");
  if (view === "playtest") return t("playtest");
  if (view === "merges") return t("merges");
  if (view === "analysis") return t("analysis");
  if (view === "queue") return t("queue");
  if (view === "folder") return t("folder");
  if (view === "conflict") return t("conflictTitle");
  if (view === "settings") return t("settings");
  return "";
}

/** Sets an attribute only when it changed: renderNav runs on every hub poll, and a rewrite could reset a tooltip being shown */
const setAttr = (node, name, value) => node.getAttribute(name) !== value && node.setAttribute(name, value);

let crumbKey = "";
/** The title bar's path after the logo: "/ game / screen", or "/ Settings" */
function renderCrumb(place) {
  const game = ui.hub.online && ui.view !== "settings" ? place : null;
  const screen = ui.hub.online && (game || ui.view === "settings") ? viewName(ui.view) : "";
  const key = JSON.stringify([game && nameOf(game), screen]);
  if (key === crumbKey) return;
  crumbKey = key;
  const sep = () => h("span", { class: "sep" }, "/");
  crumb.replaceChildren(...(game ? [sep(), h("b", {}, nameOf(game))] : []), ...(screen ? [sep(), h("span", {}, screen)] : []));
}

function renderNav() {
  applyStatic();
  relabelWindowControls();
  const place = placeOf(ui.placeId);
  // The panel's findings and the production errors not yet dismissed
  const flagged = (place?.findings ?? 0) + (place?.newErrors ?? 0);
  for (const button of document.querySelectorAll(".fita-tabs button")) {
    const page = button.dataset.page;
    button.disabled = !ui.hub.online || (page === "output" && !place);
    const selected = page === ui.view || (page === "output" && ui.view === "playtest");
    setAttr(button, "aria-pressed", String(selected && ui.hub.online));
  }
  const counts = { merges: place?.conflicts ?? 0, analysis: flagged };
  for (const link of document.querySelectorAll(".navlink")) {
    // A game's screens need a game; Settings (the gear) is always there. A screen that cannot
    // open is never the lit one (no hub: nothing is open)
    link.disabled = !ui.placeId && link.dataset.view !== "settings";
    const open = ui.hub.online && !link.disabled && (link.dataset.view === ui.view || (ui.view === "conflict" && link.dataset.view === "merges"));
    link.classList.toggle("on", open);
    // No label under an icon: its name is its tooltip and what a screen reader says, with its count
    const name = viewName(link.dataset.view);
    setAttr(link, "title", name);
    setAttr(link, "aria-label", counts[link.dataset.view] ? `${name} (${counts[link.dataset.view]})` : name);
    if (link.classList.contains("on")) setAttr(link, "aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  mergeBadge.textContent = place?.conflicts ?? "";
  mergeBadge.classList.toggle("hidden", !place?.conflicts);
  analysisBadge.textContent = flagged || "";
  analysisBadge.classList.toggle("hidden", !flagged);
  renderCrumb(place);
  // Rebuilt only when it changes: the nav renders on every state poll
  const key = place && ui.view !== "settings" && ui.editors.length ? `${place.folder}\n${ui.editors.map((e) => e.id)}\n${getLanguage()}` : "";
  if (key !== openCodeKey) {
    openCodeKey = key;
    openCode.replaceChildren(key ? editorButtons(place.folder, "yellow") : "");
  }
}

let openCodeKey = "";

/**
 * Asks the app for the editors again; the views redraw only when the order changed. Coming back
 * from the editor changes its lastUsed every time, and a redraw for that alone would rebuild the
 * view (and a half-typed form) on each return.
 */
async function loadEditors() {
  const editors = await invoke("editors").catch(() => []);
  const order = (list) => list.map((e) => `${e.id}:${e.name}`).join();
  if (order(editors) === order(ui.editors)) return;
  ui.editors = editors;
  contentKey = "";
  renderMain();
}

/**
 * "Open in {editor}", the one picked or else the one used last, and a ▾ with the others when
 * there are any. An editor picked in that list stays the one this button opens (Settings goes
 * back to the one used last).
 */
function editorButtons(path, look) {
  const [first] = ui.editors;
  if (!first) return h("button", { class: `btn ${look} press`, disabled: true }, t("noEditor"));
  const open = h("button", { class: `btn ${look} press`, onclick: () => invoke("open_path", { path, editor: true }).catch(fail) }, t("openIn", { name: first.name }));
  if (ui.editors.length < 2) return open;
  const more = h("button", { class: `btn ${look} press more`, title: t("otherEditor"), "aria-label": t("otherEditor"), "aria-haspopup": "menu" }, "▾");
  more.addEventListener("click", () => editorMenu(more, path));
  return h("span", { class: "split" }, open, more);
}

function editorMenu(anchor, path) {
  const pick = (editor) => async () => {
    try {
      await invoke("set_settings", { editor: editor.id });
      await invoke("open_path", { path, editor: true });
    } catch (error) {
      fail(error);
    }
  };
  popMenu(anchor, `editor:${path}`, t("openWith"), ui.editors.map((editor, i) => ({ label: editor.name, on: i === 0, pick: pick(editor) })));
}

/**
 * A small menu under `anchor`, right-aligned to it: a title and one button per item. A second
 * click on the same anchor (same key) closes it; so do a click outside and Escape. Whatever
 * closes it also drops its window listeners (closeMenu), not only its element. With no room
 * below it opens above the anchor, and it never leaves the window (placeMenu).
 */
let closeMenu = null;
function popMenu(anchor, key, title, items) {
  const openKey = document.querySelector(".menu")?.dataset.key;
  closeMenu?.();
  document.querySelector(".menu")?.remove();
  if (openKey === key) return;
  const close = () => {
    menu.remove();
    removeEventListener("pointerdown", outside, true);
    removeEventListener("keydown", escape, true);
    if (closeMenu === close) closeMenu = null;
  };
  closeMenu = close;
  const outside = (event) => {
    if (!menu.contains(event.target) && !anchor.contains(event.target)) close();
  };
  const escape = (event) => {
    if (event.key === "Escape") {
      close();
      anchor.focus();
    }
  };
  const menu = h("div", { class: "menu chunk", role: "menu", dataset: { key } },
    h("span", { class: "label" }, title),
    items.map((item) => h("button", { role: "menuitem", class: item.on ? "on" : "", onclick: () => { close(); item.pick(); } }, item.label)));
  document.body.append(menu);
  placeMenu(menu, anchor);
  popIn(menu);
  addEventListener("pointerdown", outside, true);
  addEventListener("keydown", escape, true);
  // The saved pick takes the focus, so focus and pick never show as two marked items
  (menu.querySelector("button.on") ?? menu.querySelector("button"))?.focus();
}

/**
 * Puts an appended menu half a rem from its anchor, right edges lined up: below it, or above it
 * when it does not fit below and does above; then pushed inside the window, half a rem from
 * every edge. Measured in rem, so the gap grows with the window as the rest does.
 */
function placeMenu(menu, anchor) {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const gap = 0.5 * rem;
  const at = anchor.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  const fitsBelow = at.bottom + gap + box.height <= innerHeight - gap;
  const up = !fitsBelow && at.top - gap - box.height >= gap;
  const top = up ? at.top - gap - box.height : Math.min(at.bottom + gap, innerHeight - gap - box.height);
  const left = Math.min(Math.max(gap, at.right - box.width), innerWidth - gap - box.width);
  menu.style.top = `${Math.max(gap, top)}px`;
  menu.style.left = `${Math.max(gap, left)}px`;
  menu.classList.toggle("up", up);
}

function header(place) {
  const session = sessionOf(place.placeId);
  const status = session?.studioConnected
    ? h("span", { class: "pill live" }, h("span", { class: "dot live" }), t("studioFor", { d: duration(Date.now() - session.studioSince) }))
    : h("span", { class: "pill" }, h("span", { class: "dot" }), session ? t("studioClosed") : t("daemonOff"));
  // The big title: the game and, dimmed, the screen open (outside the h1, which holds only the
  // name); Studio's state beside it, the game's main action (#openCode, moved in by renderMain)
  // at the row's end, and the facts under it
  return h("div", { class: "head" },
    h("button", { class: "fita-label project-picker", onclick: () => show("projects") },
      h("span", { class: "ico i-folder" }), t("activeProject"), h("span", { class: "ico i-chevron-down", "aria-hidden": "true" })),
    h("div", { class: "head-row" },
      h("div", { class: "head-title" }, h("h1", { class: "display kit-title", title: nameOf(place) }, nameOf(place)), h("span", { class: "head-screen kit-title kit-dim" }, viewName(ui.view))),
      h("span", { class: "head-status" }, status)),
    h("div", { class: "meta" },
      h("span", { class: "pill mono" }, `place ${place.placeId}`),
      session && h("span", { class: "pill mono" }, `pid ${session.daemonPid} · :${session.daemonPort}`),
      h("span", { class: "pill mono", title: place.folder }, shortPath(place.folder))));
}

/** The arrow of a card's corner button (↗), in the rail icons' stroke */
function CORNER_ICON() {
  const SVG = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", "M3.5 8.5l5-5M4.5 3.5h4v4");
  svg.append(path);
  return svg;
}

function stats(place) {
  const session = sessionOf(place.placeId);
  // The kit's card and big thin number (kit.css .kit-card, .kit-stat): the label over it, its
  // letter small ("261" and "K"). A card that opens a screen has the kit's small button in its
  // corner, named after that screen (the whole card still opens it). The Queue's Today tiles use
  // the same kit pieces under their own scope (views-queue.css .qtile)
  const stat = (value, label, extra = "", onclick) => {
    const [, figure, unit] = /^([\d.,–-]+)(\D*)$/.exec(value) ?? [, value, ""];
    const corner = onclick && h("button", { class: "kit-corner-btn", title: `${t("open")} ${viewName("merges")}`, "aria-label": `${t("open")} ${viewName("merges")}: ${label}`,
      onclick: (event) => { event.stopPropagation(); onclick(); } }, CORNER_ICON());
    return h("div", { class: `num kit-card${onclick ? " link" : ""} ${extra}`, onclick },
      h("div", { class: "kit-stat" }, h("span", { class: "kit-stat-label" }, label), h("span", { class: "kit-stat-value" }, figure, unit ? h("small", {}, unit) : null)), corner);
  };
  return h("div", { class: "nums" },
    stat(compact(session?.instances), t("instances")),
    stat(String(place.today), t("mergesToday"), "", () => show("merges")),
    stat(String(place.conflicts), place.conflicts === 1 ? t("conflict") : t("conflictsLabel"), place.conflicts ? "warn" : "", () => show("merges")));
}

/** Stops what the current content view runs in the background, and outdates its pending work */
function stopContent() {
  mergesTimer?.stop();
  queueTimer?.stop();
  analysisTimer?.stop();
  while (contentCleanups.length) contentCleanups.pop()();
  generation++;
}

/** Header and numbers redraw on every state tick; the content below only when it changes */
/**
 * A hub left running by an older install keeps its old code until it restarts. Restarting is a
 * click with a confirmation: every Studio drops for a few seconds and reconnects on its own.
 */
let updateKey = "";
let restartArmed = false;
/** True from the confirming click until restart_hub returns, which can take 15 s */
let restarting = false;
let disarmTimer;
function renderUpdate() {
  // The lines elsewhere that point at this bar (or at Install and restart in its place) follow it
  restartLines();
  const bar = document.getElementById("hubUpdate");
  // A hub from before build ids reports none: that one is outdated too. Not shown while a new
  // version waits: installing it restarts the hub anyway
  const outdated = Boolean(!ui.update && ui.app.build && ui.hub.online && state()?.build !== ui.app.build);
  // The hub does not take this app's approval token (another Quack started it, or the token
  // file was lost): writes cannot be accepted until a restart gives it this app's token. Never
  // restarted by itself: on Official that drops the live game's sync for a few seconds
  const noToken = Boolean(ui.hub.online && ui.hub.approvalsAnswerable === false);
  const key = JSON.stringify([outdated, noToken, restartArmed, restarting, getLanguage()]);
  if (key === updateKey) return;
  updateKey = key;
  bar.classList.toggle("hidden", !outdated && !noToken);
  if (!outdated && !noToken) return;
  const restart = h("button", { class: "btn yellow chunk-bright press" }, restartArmed ? t("restartConfirm") : t("restartHub"));
  // Every redraw while a restart runs keeps the button off: a second one would race the first
  restart.disabled = restarting;
  restart.addEventListener("click", async () => {
    if (restarting) return;
    if (!restartArmed) {
      restartArmed = true;
      renderUpdate();
      disarmTimer = setTimeout(() => {
        restartArmed = false;
        renderUpdate();
      }, 5000);
      return;
    }
    clearTimeout(disarmTimer);
    restarting = true;
    renderUpdate();
    try {
      await invoke("restart_hub");
      toast(t("hubRestarted"));
    } catch (error) {
      fail(error);
    }
    restarting = false;
    restartArmed = false;
    renderUpdate();
  });
  bar.replaceChildren(h("span", { class: "pill brand" }, t("updateLabel")), h("span", { class: "grow" }, outdated ? t("hubOutdated") : t("approvalNeedsRestart")), restart);
}

/**
 * The lines asking for a restart against an older hub (data-restart: their i18n key) follow the
 * bar over them: Restart hub, or Install and restart once an update waits (oldhub.js
 * restartLine). Rewritten in place, so an update arriving never redraws a half-typed form.
 */
function restartLines() {
  for (const line of document.querySelectorAll("[data-restart]")) {
    const text = restartLine(line.dataset.restart, ui.update, t);
    if (line.textContent !== text) line.textContent = text;
  }
}

/**
 * A new version downloaded in the background. One click installs it: the app closes, the
 * installer puts the new one in place and starts it, and it restarts the hub. Studio drops for a
 * few seconds, so the click asks for a confirmation like "Restart hub".
 */
let appUpdateKey = "";
let installArmed = false;
let installing = false;
let installDisarm;
function renderAppUpdate() {
  const bar = document.getElementById("appUpdate");
  const version = ui.update;
  const key = JSON.stringify([version, installArmed, installing, getLanguage()]);
  if (key === appUpdateKey) return;
  appUpdateKey = key;
  bar.classList.toggle("hidden", !version);
  // Keep #hubUpdate and [data-restart] lines in sync as soon as an app update arrives
  renderUpdate();
  if (!version) return;
  const install = h("button", { class: "btn yellow chunk-bright press" }, installArmed ? t("installConfirm") : t("installUpdate"));
  install.disabled = installing;
  install.addEventListener("click", async () => {
    if (installing) return;
    if (!installArmed) {
      installArmed = true;
      renderAppUpdate();
      installDisarm = setTimeout(() => {
        installArmed = false;
        renderAppUpdate();
      }, 5000);
      return;
    }
    clearTimeout(installDisarm);
    installing = true;
    renderAppUpdate();
    try {
      // Does not come back when it works: the installer closes this app
      await invoke("install_update");
    } catch (error) {
      // The download stays ready in the app: the button can be clicked again
      fail(error);
    }
    installing = false;
    installArmed = false;
    renderAppUpdate();
  });
  bar.replaceChildren(h("span", { class: "pill brand" }, t("updateLabel")), h("span", { class: "grow" }, t("appUpdateReady", { version })), install);
}

// ---------- First run: the connect checklist and the reopen notice ----------

/** The check of a step done, in the rail icons' stroke */
function CHECK_ICON() {
  const SVG = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", "M2.75 6.25l2.25 2.25 4.25-4.75");
  svg.append(path);
  return svg;
}

/**
 * The empty screen (no game open): the steps from a fresh install to a synced game, each ticking
 * itself from the hub's state (connect.js), and the button that adds a game: the Studio the hub
 * refused (its place not registered) when there is one, the empty form otherwise
 */
function connectPanel(checklist) {
  const pick = state().places.length > 0;
  const steps = checklist.steps.map((step, i) => h("li", { class: `ck-step${step.done ? " done" : ""}${step.hot ? " hot" : ""}`, dataset: { step: step.id } },
    h("span", { class: "ck-mark" }, step.done ? CHECK_ICON() : String(i + 1)),
    h("div", { class: "ck-body" },
      h("div", { class: "ck-title" }, t(step.title), step.done ? h("span", { class: "pill ck-pill" }, t("ckDone")) : null),
      step.done ? null : h("div", { class: "ck-how" }, t(step.hot ? step.hotHow : step.how)))));
  const asking = checklist.unregistered;
  const add = h("button", { class: "btn yellow chunk-bright press", onclick: () => openRegister(asking) },
    asking ? t("ckAddThis", { name: asking.placeName ?? asking.placeId }) : t("addFolder"));
  return h("div", { class: "connect" },
    h("h2", { class: "display" }, t("ckTitle")),
    h("p", { class: "muted" }, pick ? t("pickGame") : t("ckText")),
    h("ol", { class: "ck-list" }, steps),
    add);
}

let pluginNoticeKey = "";

/**
 * A connected Studio runs another plugin than the one in Studio's Plugins folder (an update put
 * a new one there): the notice asks to reopen those places, and goes once each reconnects with it
 */
function renderPluginNotice() {
  const bar = document.getElementById("pluginReopen");
  if (!bar) return;
  // Each render, so the installed plugin read after the state (readPlugin) counts too
  notePluginLoaded();
  const behind = ui.hub.online ? pluginBehind(state(), ui.plugin) : [];
  // Just installed, no Studio seen, over a game or Settings (the empty screen's checklist says it
  // there itself)
  const fresh = !behind.length && ui.hub.online && (ui.view === "settings" || !!placeOf(ui.placeId))
    && freshNotice(state(), ui.plugin, freshPlugin(ui.settings, ui.plugin));
  const key = JSON.stringify([behind.map((b) => b.name), fresh, getLanguage()]);
  if (key === pluginNoticeKey) return;
  pluginNoticeKey = key;
  bar.classList.toggle("hidden", !behind.length && !fresh);
  if (!behind.length && !fresh) return;
  bar.replaceChildren(h("span", { class: "pill" }, t("reopenLabel")),
    h("span", { class: "grow" }, fresh ? t("reopenFresh") : t("reopenNotice", { names: behind.map((b) => b.name).join(", ") })));
}

let pluginLoadedSent = "";

/**
 * A Studio seen running the plugin this app just installed ends the reopen ask: the settings
 * forget it (main.rs set_settings pluginLoaded), once per installed stamp. The app's poll loop
 * clears it too (main.rs clear_plugin_ask), with the window hidden; this stays for an app whose
 * poll has not run yet and is harmless twice
 */
function notePluginLoaded() {
  if (!freshPlugin(ui.settings, ui.plugin) || pluginLoadedSent === ui.plugin) return;
  if (!ui.hub.online || !pluginLoaded(state(), ui.plugin)) return;
  pluginLoadedSent = ui.plugin;
  invoke("set_settings", { pluginLoaded: true }).catch(() => { pluginLoadedSent = ""; });
}

let pluginReadAt = 0;

/**
 * Reads the plugin in Studio's Plugins folder (the app caches it by the file's date and size, so
 * this is cheap) at most every few seconds, from each hub state: the checklist's first step and
 * the reopen notice follow an install or an update by themselves
 */
function readPlugin() {
  const now = Date.now();
  if (now - pluginReadAt < 3000) return;
  pluginReadAt = now;
  invoke("plugin_version").then((version) => {
    const value = typeof version === "string" && version ? version : null;
    if (value === ui.plugin) return;
    ui.plugin = value;
    renderMain();
  }, () => {});
}

/** A notice is one line (shell.css): its whole text is its tooltip, for when the line is cut */
function titleNotices() {
  for (const line of document.querySelectorAll(".notices .grow, .top > .card .grow")) setAttr(line, "title", line.textContent);
}

function renderMain() {
  renderAppUpdate();
  renderRuleNotice();
  renderUpdate();
  renderPluginNotice();
  renderNav();
  renderSide();
  titleNotices();
  // Which screen the page shows (main's data-view, which the harness reads)
  const frame = !ui.hub.online ? "offline" : ["settings", "projects"].includes(ui.view) ? ui.view : placeOf(ui.placeId) ? ui.view : "none";
  if (main.dataset.view !== frame) main.dataset.view = frame;
  // The empty states are one panel; Settings and every game screen draw their own loose cards
  // straight on the stage (#content is never a card itself)
  main.classList.toggle("kit-panel", frame === "offline" || frame === "none");
  if (!ui.hub.online) {
    if (contentKey === "offline") return;
    stopContent();
    contentKey = "offline";
    main.replaceChildren(h("div", { class: "offline" },
      h("h2", { class: "display" }, t("hubOffline")),
      h("p", { class: "muted", style: "margin:0;line-height:1.6" }, t("hubOfflineText", { port: ui.settings.hubPort })),
      h("p", { class: "mono muted", style: "margin:0" }, t("hubLog"))));
    return;
  }
  if (ui.view === "projects") {
    if (contentKey !== "projects") {
      stopContent();
      contentKey = "projects";
      main.replaceChildren();
    }
    return;
  }
  if (ui.view === "settings") return renderContent();
  const place = placeOf(ui.placeId);
  if (!place) {
    const checklist = connectChecklist(state(), ui.plugin, Date.now(), freshPlugin(ui.settings, ui.plugin));
    const key = `none|${JSON.stringify([state().places.length, checklist, ui.plugin, getLanguage()])}`;
    if (contentKey === key) return;
    stopContent();
    contentKey = key;
    main.replaceChildren(connectPanel(checklist));
    return;
  }
  let top = document.getElementById("top");
  if (!top || contentKey === "offline" || contentKey.startsWith("none")) {
    contentKey = "";
    top = h("div", { id: "top", class: "top" });
    main.replaceChildren(top, h("div", { id: "content", class: "content" }));
  }
  const session = sessionOf(place.placeId);
  const key = JSON.stringify([place, session && { ...session, studioSince: undefined }, state().paused, state().ai?.state, ui.view, getLanguage(),
    session?.studioSince ? Math.floor((Date.now() - session.studioSince) / 60000) : 0]);
  if (key === topKey && top.childElementCount) return renderContent();
  topKey = key;
  const banner = state().paused
    ? h("div", { class: "card chunk row kit-panel" }, h("span", { class: "pill" }, t("paused")), h("span", { class: "grow" }, t("pausedText")),
      h("button", { class: "btn yellow chunk-bright press", onclick: () => api.post("/api/pause", { paused: false }).catch(fail) }, t("resume")))
    : null;
  // Both AIs and no choice: every merge that needs the AI keeps Studio's version until a pick
  const aiBanner = state().ai?.state === "choose"
    ? h("div", { class: "card chunk row kit-panel" }, h("span", { class: "pill brand" }, t("aiLabel")), h("span", { class: "grow" }, t("aiBanner")),
      h("button", { class: "btn yellow chunk-bright press", onclick: () => show("settings") }, t("aiBannerAction")))
    : null;
  top.replaceChildren(...[banner, aiBanner, header(place), ui.view !== "conflict" ? stats(place) : null].filter(Boolean));
  titleNotices();
  // "Open in …" sits beside the game's name: it opens this game's folder
  top.querySelector(".head-row").append(openCode);
  renderContent();
}

// ---------- Content views ----------

/**
 * The log's Live pill shows only while the game has a daemon (a session), the same fact the head
 * reads for "No daemon running": the log is not redrawn when a daemon comes or goes, so every
 * render sets it (renderContent, renderLog)
 */
function liveSign() {
  document.getElementById("logLive")?.classList.toggle("hidden", !sessionOf(ui.placeId));
}

function renderContent() {
  liveSign();
  // Settings also redraw when the registered games change (a game added or removed)
  const games = ui.view === "settings" ? JSON.stringify(state()?.places.map((p) => [p.placeId, p.folder])) : "";
  // A hub left running by an older install lacks APIs the screens hide (oldhub.js): its restart
  // brings them, and the screen redraws with them
  const lacks = [GAME_INFO, LINKED_ERRORS, CLOUD_POLICY].filter((c) => hubLacks(state(), c)).join();
  const key = `${ui.view}|${ui.placeId}|${ui.conflictId}|${getLanguage()}|${games}|${lacks}`;
  if (key === contentKey) return;
  contentKey = key;
  stopContent();
  const target = ui.view === "settings" ? main : document.getElementById("content");
  if (!target) return;
  if (ui.view === "settings") return renderSettings(target);
  if (ui.view === "overview") return renderOverview(target);
  if (ui.view === "output" || ui.view === "playtest") return renderLog(target);
  if (ui.view === "merges") return renderMerges(target);
  if (ui.view === "folder") return renderFolder(target);
  if (ui.view === "queue") return renderQueue(target);
  if (ui.view === "analysis") return renderAnalysis(target);
  if (ui.view === "conflict") return renderConflict(target);
}

// Use the daemon's parsed log and existing cursor. Its complete output stays available
// on the Activity tab, including multi-line messages and older entries.
function renderRecent() {
  const box = document.getElementById("recent");
  if (!box) return;
  const log = logs.get(ui.placeId);
  const recent = [];
  if (log && log.folder === placeOf(ui.placeId)?.folder) {
    for (let i = log.lines.length - 1; i >= 0 && recent.length < 20; i--) {
      const line = log.lines[i];
      if (!line.sep && !line.play) recent.push(line);
    }
  }
  if (!recent.length) return box.replaceChildren(emptyState(t("noLog")));
  const actions = { "~": t("scriptUpdated"), "+": t("scriptAdded"), "−": t("scriptRemoved") };
  box.replaceChildren(...recent.map(line => {
    const action = Object.hasOwn(actions, line.sym) ? actions[line.sym] : null;
    return h("button", { class: "recent-line", title: line.msg, onclick: () => show("output") },
      h("span", { class: "mono" }, line.time),
      h("span", { class: SYMBOL_CLASS[line.sym] ?? "" }, line.sym),
      h("span", { class: "recent-label" }, action || line.msg),
      action && h("span", { class: "mono file" }, splitPath(line.msg)[1]),
      h("span", { class: "chev" }, "›"));
  }));
}

function renderOverview(target) {
  const pick = (label, conflictsOnly) => h("button", {
    "aria-pressed": String(ui.conflictsOnly === conflictsOnly),
    onclick: () => {
      if (ui.conflictsOnly === conflictsOnly) return;
      ui.conflictsOnly = conflictsOnly;
      contentKey = "";
      renderContent();
    },
  }, label);
  const top = h("div", { class: "panel-top" }, h("strong", { class: "grow" }, t("activity")),
    h("div", { class: "activity-options" }, pick(t("activityAll"), false), pick(t("conflictsLabel"), true)));
  if (ui.conflictsOnly) return renderMerges(target, top);
  target.replaceChildren(h("div", { class: "panel log-panel kit-card" }, top, h("div", { id: "recent" })));
  renderRecent();
  readLog(ui.placeId);
}

function renderLog(target) {
  const playtest = ui.view === "playtest";
  const box = h("div", { class: "log mono", id: "log" });
  target.replaceChildren(h("div", { class: "panel log-panel kit-card" },
    h("div", { class: "panel-top" }, h("span", { class: "label" }, playtest ? t("playtest") : t("daemon")), h("span", { class: "grow" }), h("span", { class: "pill live", id: "logLive" }, t("live"))),
    box));
  liveSign();
  const lines = (logs.get(ui.placeId)?.lines ?? []).filter((l) => l.play === playtest);
  if (lines.length) {
    const frag = document.createDocumentFragment();
    for (const line of lines) frag.append(lineNode(line));
    box.append(frag);
  } else {
    box.append(h("div", { class: "empty" }, t(playtest ? "noPlaytest" : "noLog")));
  }
  box.scrollTop = box.scrollHeight;
  readLog(ui.placeId);
}

const hhmmFormatters = new Map();
let todayStampAt = 0;
let todayStamp = "";
const hhmm = (iso) => {
  const locale = getLanguage() === "pt" ? "pt-BR" : "en-GB";
  let fmt = hhmmFormatters.get(locale);
  if (!fmt) {
    fmt = {
      time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }),
      date: new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit" }),
    };
    hhmmFormatters.set(locale, fmt);
  }
  const now = Date.now();
  if (now - todayStampAt > 30_000) {
    todayStampAt = now;
    todayStamp = new Date(now).toDateString();
  }
  const d = new Date(iso);
  const time = fmt.time.format(d);
  return d.toDateString() === todayStamp ? time : `${fmt.date.format(d)} ${time}`;
};

/** A script's path as its folder and its file name, for a name read at a glance over a quiet folder */
const splitPath = (file = "") => {
  const at = file.lastIndexOf("/");
  return at < 0 ? ["", file] : [file.slice(0, at), file.slice(at + 1)];
};

/** A merge's time in a row: seconds under one, ms below that */
const mergeMs = (ms) => (ms === undefined ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/**
 * An empty state: its first sentence as the heading, the rest under it. The strings were written
 * as one paragraph ("No merges yet. When ..."); split here, so the text stays exactly as it was
 */
function emptyState(text) {
  const at = text.indexOf(". ");
  return at < 0 ? h("div", { class: "empty" }, text)
    : h("div", { class: "empty" }, h("strong", {}, text.slice(0, at + 1)), text.slice(at + 2));
}

async function renderMerges(target, conflictHeader = null) {
  const list = h("div", { class: "list mlist" });
  // One kit card on the stage, as tall as its rows (views-merges.css): a long history scrolls inside it
  target.replaceChildren(h("div", { class: "panel mpanel kit-card" }, conflictHeader ?? h("div", { class: "panel-top" }, h("span", { class: "label" }, t("merges"))), list));
  const placeId = ui.placeId;
  const mine = generation;
  let pending = false;
  let lastKey = "";
  let hadError = false;
  const fill = async () => {
    // A slow hub must not pile up requests: a tick that finds one out skips its turn
    if (pending) return;
    pending = true;
    let merges;
    try {
      merges = await api.get(`/api/merges?placeId=${placeId}`);
      hadError = false;
    } catch (error) {
      if (mine === generation && !hadError) {
        hadError = true;
        fail(error);
      }
      return;
    } finally {
      pending = false;
    }
    if (mine !== generation) return;
    const key = JSON.stringify(merges);
    if (key === lastKey) return;
    lastKey = key;
    // Unresolved conflicts older than the listed history still need a row to be opened from
    const listed = new Set(merges.entries.map((e) => e.agentVersion).filter(Boolean));
    const history = [...merges.conflicts.filter((c) => !listed.has(c.agentVersion)), ...merges.entries];
    const rows = conflictHeader ? history.filter((entry) => entry.agentVersion && !entry.resolved) : history;
    if (!rows.length) return list.replaceChildren(emptyState(conflictHeader ? t("noConflictsPending") : t("noMerges")));
    list.replaceChildren(...rows.map((entry) => {
      // A conflict older than the history comes with its file and id only: no time, no method
      const method = entry.method === "ai" ? h("span", { class: "pill sky" }, t("methodAi"))
        : entry.method === "error" ? h("span", { class: "pill bad" }, t("methodError"))
        : entry.method ? h("span", { class: "pill" }, t("methodText")) : h("span");
      const waiting = entry.agentVersion && !entry.resolved;
      const action = entry.agentVersion
        ? entry.resolved
          ? h("span", { class: "result" }, t("seen"))
          : h("button", { class: "pill warn", onclick: () => show("conflict", entry.agentVersion) }, entry.conflictingHunks ? tn("hunks", entry.conflictingHunks) : t("open"), h("span", { class: "chev" }, "›"))
        : h("span", { class: "result mono" }, mergeMs(entry.ms));
      const [dir, name] = splitPath(entry.file);
      return h("div", { class: `mrow${waiting ? " waiting" : ""}${entry.method === "error" ? " failed" : ""}` },
        h("span", { class: "time mono" }, entry.t ? hhmm(entry.t) : ""),
        h("span", { class: "file", title: entry.error ? `${entry.file}: ${entry.error}` : entry.file }, h("b", {}, name), h("span", { class: entry.error ? "dir why" : "dir mono" }, entry.error || dir)),
        method, action);
    }));
  };
  await fill();
  // Left before the first answer came: no timer for a view that is gone
  if (mine === generation) mergesTimer = every(MERGES_POLL_MS, fill);
}

// ---------- Analysis: the findings panel, the production errors, what runs on its own ----------

const ANALYSIS_POLL_MS = 2000;
const AUTO_FEATURES = ["review", "panel", "errors", "precommit", "tests", "playTests"];

/**
 * One row per feature that runs on its own (Settings: for every game; a game's Analysis tab: for
 * that game, which may differ). A game's own value shows a way back to the global one.
 */
function autoRows(view, placeId) {
  return AUTO_FEATURES.map((f) => {
    const on = placeId ? !!view.effective?.[placeId]?.[f] : !!view.settings.global[f];
    const own = placeId ? view.settings.places?.[placeId]?.[f] : undefined;
    const set = async (value) => {
      try {
        await api.post("/api/automation", placeId ? { placeId, values: { [f]: value } } : { global: { [f]: value } });
        contentKey = "";
        renderContent();
      } catch (error) {
        fail(error);
      }
    };
    const hook = f === "precommit" && placeId ? view.precommitHooks?.[placeId] : undefined;
    const hookPill = hook && hook !== "installed" && hook !== "not installed" ? h("span", { class: "pill warn", title: hook }, hook) : null;
    const back = own !== undefined ? h("button", { class: "pill", onclick: () => set(null) }, t("autoFollowGlobal")) : null;
    return h("div", { class: "field" }, h("span", { class: "grow" }, t(`auto_${f}`), h("span", { class: "hint" }, t(`auto_${f}_hint`))), hookPill, back, toggle(on, () => set(!on)));
  });
}

function automationCard(view) {
  const card = h("div", { class: "card chunk" }, h("span", { class: "label" }, t("autoCard")));
  if (!view) return card.append(h("p", { class: "note bad" }, t("error", { e: "the hub has no automation" }))), card;
  card.append(...autoRows(view, null), h("p", { class: "note" }, t("autoNote")));
  return card;
}

let analysisTimer;
async function renderAnalysis(target) {
  const place = placeOf(ui.placeId);
  const placeId = place.placeId;
  const mine = generation;
  // No height cap on the lists: the view is the one scroll, never a scroll inside a scroll
  const findings = h("div", { class: "list alist" });
  const findingsInfo = h("span", { class: "ainfo" });
  const rerun = h("button", { class: "btn sm press" }, t("analysisRerun"));
  const errors = h("div", { class: "list alist" });
  const errorsInfo = h("span", { class: "ainfo" });
  const dismiss = h("button", { class: "btn sm ghost press hidden" }, t("errorsDismiss"));
  const check = h("button", { class: "btn sm press" }, t("errorsCheck"));
  const own = h("div", { class: "card aown kit-card" }, h("span", { class: "label" }, t("autoPlace")));
  // Linked games (Spec section 3): the universe of the tab shown (null: the game's own), the tabs
  // row and the field that links another game
  let tab = null;
  const tabs = h("div", { class: "etabs hidden", role: "tablist", "aria-label": t("errorsTabsLabel") });
  const linked = linkedErrorsSlot(placeId, () => {
    lastErrors = "";
    return fill(true);
  });
  // Three tabs over the stage (17/12/26): the findings, the production errors and what runs on its
  // own for this game, one kit card shown at a time; the tab row stays put over the view's scroll.
  // In the errors card the field that links a game comes first, over the per-game tabs and the
  // list, so adding one never needs a scroll
  const findingsPanel = h("div", { class: "panel apanel kit-card" },
    h("div", { class: "panel-top" }, h("span", { class: "label" }, t("analysisFindings")), findingsInfo, h("span", { class: "grow" }), rerun),
    findings);
  const errorsPanel = h("div", { class: "panel apanel kit-card" },
    h("div", { class: "panel-top" }, h("span", { class: "label" }, t("errorsTitle")), errorsInfo, h("span", { class: "grow" }), dismiss, check),
    linked.node,
    tabs,
    errors);
  const sections = analysisTabs({ findings: findingsPanel, errors: errorsPanel, auto: own });
  target.replaceChildren(sections.node, h("div", { class: "view analysis" }, findingsPanel, errorsPanel, own));
  // A finding's file in the editor the app found or the user picked (its name and its line are buttons)
  const open = (where) => {
    const file = `${place.folder}\\${where.replace(/:\d+$/, "").replace(/\//g, "\\")}`;
    return invoke("open_path", { path: file, editor: true }).catch(fail);
  };
  /**
   * One finding or error: its line (opens the file), the rule or side, the message. Without a
   * line the cell holds `bare` (an error's hash when it names no script) or nothing
   */
  const row = (where, rule, message, pill, extra, bare = "") => {
    const line = /:(\d+)$/.exec(where ?? "");
    return h("div", { class: "frow" },
      where && line
        ? h("button", { class: "file mono", title: where, onclick: () => open(where) }, `:${line[1]}`)
        : h("span", { class: "file mono", title: where ?? "" }, bare),
      h("span", { class: `pill ${pill}`, title: rule }, rule),
      h("span", { class: "msg", title: message }, message),
      extra);
  };
  /**
   * A production error's second line under its message (errorview.js): the version it first
   * appeared in and its example session, or how the search for one goes. An older hub sends
   * neither and the row stays as it was. The shortened session id copies the whole one
   */
  const withSubline = (node, e) => {
    const parts = errorSubline(e, t, tn);
    if (!parts) return node;
    const pieces = parts.flatMap((p, i) => [i ? " · " : null,
      p.copy
        ? h("button", { class: "sid mono", title: p.title, onclick: () => copyText(p.copy).then(() => toast(t("errorsSessionCopied"))).catch(fail) }, p.text)
        : h("span", { title: p.title }, p.text)]);
    node.append(h("div", { class: "fsub" }, ...pieces));
    return node;
  };
  /** Rows grouped by file, in the order each file first shows up: the file's name, its folder and how many */
  const grouped = (items) => {
    const groups = new Map();
    for (const item of items) {
      const key = item.file ?? "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return [...groups].map(([file, list]) => {
      const [dir, name] = splitPath(file);
      const head = file
        ? h("button", { class: "fhead", title: file, onclick: () => open(file) }, h("b", {}, name), h("span", { class: "dir mono" }, dir), h("span", { class: "pill mono" }, list.length))
        : null;
      return h("div", { class: "fgroup" }, head, ...list.map((item) => item.row));
    });
  };
  let pending = false;
  let queued = false;
  let hadError = false;
  let lastProdOff = false;
  let lastPanel = "";
  let lastErrors = "";
  const fill = async (immediate = false) => {
    if (pending) {
      if (immediate) queued = true;
      return;
    }
    pending = true;
    let panel;
    let prod;
    try {
      // A linked game removed meanwhile (here or by another window) is a 400: back to the own tab
      const errorsOf = () => api.get(`/api/production-errors?placeId=${placeId}${tab ? `&universe=${tab}` : ""}`).catch((error) => {
        if (!tab) throw error;
        tab = null;
        return errorsOf();
      });
      [panel, prod] = await Promise.all([api.get(`/api/analysis?placeId=${placeId}`), errorsOf()]);
      hadError = false;
    } catch (error) {
      if (mine === generation && !hadError) {
        hadError = true;
        fail(error);
      }
      return;
    } finally {
      pending = false;
      if (queued && mine === generation) {
        queued = false;
        fill();
      }
    }
    if (mine !== generation) return;
    // The tabs' counts, the rail's number split in two: the findings, and the new errors over the
    // game's own universe and every linked one (not only the per-game tab shown)
    sections.count("findings", panel.findings?.length ?? 0);
    sections.count("errors", newErrorsCount(prod));
    const panelKey = JSON.stringify(panel);
    if (panelKey !== lastPanel) {
      lastPanel = panelKey;
      rerun.disabled = panel.state === "off";
      findingsInfo.textContent = panel.state === "off" ? t("analysisOff")
        : panel.state === "error" ? t("error", { e: panel.error })
        : panel.at === undefined ? t("analysisRunning")
        : t("analysisInfo", { n: panel.findings.length, scripts: panel.scripts ?? "?", s: ((panel.ms ?? 0) / 1000).toFixed(1), at: hhmm(new Date(panel.at).toISOString()) }) + (panel.state === "running" ? ` · ${t("analysisRunning")}` : "");
      findingsInfo.className = `ainfo${panel.state === "error" ? " bad" : panel.state === "running" || panel.at === undefined ? " busy" : ""}`;
      findings.replaceChildren(...(panel.findings.length
        ? grouped(panel.findings.map((f) => ({ file: f.file, row: row(`${f.file}:${f.line}`, f.rule, f.message, "warn") })))
        // An analysis that failed says so in its info line: "nothing found" would contradict it
        : panel.state === "error" ? [] : [emptyState(t(panel.state === "off" ? "analysisOffText" : panel.at === undefined ? "analysisRunning" : "analysisNone"))]));
    }
    const errorsKey = JSON.stringify([tab, prod]);
    if (errorsKey !== lastErrors) {
      lastErrors = errorsKey;
      renderErrorTabs(tabs, errorTabs(prod), tab, (universe) => {
        tab = universe;
        lastErrors = "";
        fill(true);
      });
      linked.update(prod);
      lastProdOff = prod.state === "off";
      check.disabled = lastProdOff;
      dismiss.classList.toggle("hidden", !prod.fresh.length);
      errorsInfo.textContent = prod.state === "off" ? t("errorsOff")
        : prod.state === "problem" ? t("errorsProblemShort")
        : prod.checkedAt ? t("errorsChecked", { at: hhmm(new Date(prod.checkedAt).toISOString()) }) : t("errorsWaiting");
      errorsInfo.className = `ainfo${prod.state === "problem" ? " bad" : ""}`;
      // An error with no script line has no file to group under or open: its hash stands alone
      errors.replaceChildren(...(prod.state === "problem" ? [h("p", { class: "note bad aproblem" }, prod.problem)] : []),
        ...(prod.fresh.length
          ? grouped(prod.fresh.slice().reverse().map((e) => ({
            file: e.at ? e.at.replace(/:\d+$/, "") : undefined,
            // An empty or missing field falls back like a missing one: no "undefined×", no "#undefi"
            row: withSubline(row(e.at || e.hash, e.source || "?", e.message || (e.hash ? `hash ${e.hash}` : "?"), e.source === "Server" ? "bad" : "sky",
              Number.isFinite(e.count) ? h("span", { class: "pill mono", title: `${e.count}×` }, `${e.count}×`) : null, e.at || !e.hash ? "" : `#${String(e.hash).slice(0, 6)}`), e),
          })))
          // A key that cannot read the errors says so above: "no new error" would contradict it
          : prod.state === "problem" ? [] : [emptyState(t(prod.state === "off" ? "errorsOffText" : "errorsNone"))]));
    }
  };
  rerun.addEventListener("click", () => api.post("/api/analysis/run", { placeId }).then(() => fill(true)).catch(fail));
  dismiss.addEventListener("click", () => api.post("/api/production-errors/dismiss", { placeId, ...(tab ? { universe: tab } : {}) }).then(() => fill(true)).catch(fail));
  check.addEventListener("click", async () => {
    check.disabled = true;
    try {
      await api.post("/api/production-errors/check", { placeId, ...(tab ? { universe: tab } : {}) });
      lastErrors = "";
      await fill(true);
    } catch (error) {
      fail(error);
    } finally {
      check.disabled = lastProdOff;
    }
  });
  const [view] = await Promise.all([api.get("/api/automation").catch(() => null), fill()]);
  if (mine !== generation) return;
  if (view) own.append(...autoRows(view, placeId), h("p", { class: "note" }, t("autoPlaceNote")));
  if (mine === generation) analysisTimer = every(ANALYSIS_POLL_MS, fill);
}

/**
 * The Analysis screen's tab row (17/12/26, Ender: the linked games field and the toggles sat at the
 * bottom, under two lists with no height cap): Findings, Production errors and Runs on its own,
 * one of `panels` shown at a time. The pick lives in `ui.analysisTab`, so the screen's own redraws
 * (the language, a toggle, the hub's capabilities) open on the same tab; a click only shows and
 * hides, with no redraw and no fetch. Arrows, Home and End move between the tabs (role tablist,
 * as .etabs). `count(name, n)` sets a tab's count, none at zero
 */
function analysisTabs(panels) {
  const labels = { findings: t("analysisFindings"), errors: t("analysisTabErrors"), auto: t("autoCard") };
  const buttons = {};
  const counts = {};
  const node = h("div", { class: "atabs", role: "tablist", "aria-label": t("analysisTabsLabel") });
  const pick = (name, focus = false) => {
    ui.analysisTab = name;
    for (const key of ANALYSIS_TABS) {
      const on = key === name;
      buttons[key].classList.toggle("on", on);
      buttons[key].setAttribute("aria-selected", on ? "true" : "false");
      buttons[key].tabIndex = on ? 0 : -1;
      panels[key].classList.toggle("hidden", !on);
    }
    // Each tab opens at its top, not where the previous one was scrolled to
    const view = panels[name].closest(".view");
    if (view) view.scrollTop = 0;
    if (focus) buttons[name].focus();
  };
  for (const key of ANALYSIS_TABS) {
    counts[key] = h("span", { class: `atab-count mono${key === "errors" ? " bad" : ""} hidden` });
    buttons[key] = h("button", { class: "atab", id: `atab-${key}`, role: "tab", "aria-controls": `apanel-${key}`, onclick: () => pick(key) }, h("span", {}, labels[key]), counts[key]);
    panels[key].id = `apanel-${key}`;
    panels[key].setAttribute("role", "tabpanel");
    panels[key].setAttribute("aria-labelledby", `atab-${key}`);
    node.append(buttons[key]);
  }
  node.addEventListener("keydown", (event) => {
    const at = ANALYSIS_TABS.indexOf(analysisTabOf(ui.analysisTab));
    const last = ANALYSIS_TABS.length - 1;
    const to = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    pick(ANALYSIS_TABS[to], true);
  });
  pick(analysisTabOf(ui.analysisTab));
  const count = (key, n) => {
    const shown = Number.isFinite(n) && n > 0 ? String(n) : "";
    if (counts[key].textContent !== shown) counts[key].textContent = shown;
    counts[key].classList.toggle("hidden", !shown);
    setAttr(buttons[key], "aria-label", shown ? `${labels[key]} (${shown})` : labels[key]);
  };
  for (const key of ANALYSIS_TABS) count(key, 0);
  return { node, count };
}

/**
 * The tabs over a game's production errors, one per universe (errorview.js errorTabs): the game's
 * own first, then each linked game by name, with its count of new errors. Hidden with none
 */
function renderErrorTabs(row, list, current, pick) {
  row.classList.toggle("hidden", !list.length);
  row.replaceChildren(...list.map((tab) => {
    const on = tab.universe === current;
    return h("button", { class: `chip etab${on ? " on" : ""}`, role: "tab", "aria-selected": on ? "true" : "false", title: tab.label, onclick: () => on || pick(tab.universe) },
      h("span", { class: "etab-name" }, tab.label),
      tab.count ? h("span", { class: "etab-count mono" }, tab.count) : null);
  }));
}

/**
 * "Also show errors from": the games linked to this one for its production errors, each with a
 * remove button, and a field taking a place id or a roblox.com link. The hub resolves the game
 * (src/hub/hub.ts linkGame) and refuses what it cannot link, with the reason. `changed` redraws
 * the errors card; `update(view)` takes the list from the hub's answer. Against a hub that lacks
 * linked games (oldhub.js) it is one line asking for Restart hub instead (Install and restart
 * while an app update waits)
 */
function linkedErrorsSlot(placeId, changed) {
  if (!hubLacks(state(), LINKED_ERRORS)) return linkedErrorsField(placeId, changed);
  // A hub left running by an older install cannot link games (its /api/production-errors/link is
  // a 404): one line saying a restart brings it, in place of a field whose Add would fail
  const node = h("div", { class: "elink" },
    h("div", { class: "elink-head" }, h("span", { class: "label" }, t("errorsLinked")), h("span", { class: "elink-restart", "data-restart": "errorsLinkedNeedsRestart" }, restartLine("errorsLinkedNeedsRestart", ui.update, t))));
  return { node, update: () => {} };
}

/** The field itself, with the hub's linked games over it */
function linkedErrorsField(placeId, changed) {
  const list = h("div", { class: "elink-list hidden" });
  const input = h("input", { class: "field-input", type: "text", placeholder: t("errorsLinkedPlaceholder"), spellcheck: "false", "aria-label": t("errorsLinked") });
  const add = h("button", { class: "btn sm press" }, t("errorsLinkedAdd"));
  const submit = async () => {
    const game = input.value.trim();
    if (!game || add.disabled) return;
    add.disabled = true;
    try {
      const { games } = await api.post("/api/production-errors/link", { placeId, game });
      input.value = "";
      toast(t("errorsLinkedAdded", { name: games?.at(-1)?.name ?? game }));
      await changed();
    } catch (error) {
      fail(error);
    } finally {
      add.disabled = false;
    }
  };
  add.addEventListener("click", submit);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") submit();
  });
  let key = "";
  const update = (view) => {
    const games = linkedGamesOf(view);
    const next = JSON.stringify(games);
    if (next === key) return;
    key = next;
    list.classList.toggle("hidden", !games.length);
    list.replaceChildren(...games.map((g) => h("span", { class: "chip elink-game" }, h("span", { class: "etab-name", title: g.name }, g.name),
      h("button", { class: "elink-x", title: t("errorsLinkedRemove", { name: g.name }), "aria-label": t("errorsLinkedRemove", { name: g.name }),
        onclick: () => api.post("/api/production-errors/unlink", { placeId, universe: g.universe }).then(changed).catch(fail) }, h("span", { class: "ico i-cross" })))));
  };
  const node = h("div", { class: "elink" },
    h("div", { class: "elink-head" }, h("span", { class: "label" }, t("errorsLinked")), h("span", { class: "hint" }, t("errorsLinkedHint"))),
    list,
    h("div", { class: "elink-row" }, input, add));
  return { node, update };
}

// ---------- Queue ----------

const QUEUE_POLL_MS = 1500;
/** A short wait: seconds under a minute, else what duration() says */
const span = (ms) => (ms == null ? "–" : ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : duration(ms));
const who = (client) => client?.name || client?.id || "?";

/** A square slot (.slot, controls.css) in a state's colour, "lg" for a block's big one: a glyph (.ico.i-<glyph>) or a short text, a place in line */
const qslot = (kind, glyph, text) => h("span", { class: `slot${kind ? ` ${kind}` : ""}` }, glyph ? h("span", { class: `ico i-${glyph}` }) : text);

/** One line of the Queue: its slot, the name with a hint under it, its pills, and a time at the end */
function qrow({ slot, name, hint, mono = true, hintTitle, bad = false, title, tags = [], time, timeTitle }) {
  const pills = tags.filter(Boolean);
  return h("div", { class: "qrow", title },
    slot,
    h("div", { class: `qmain${bad ? " bad" : ""}` }, h("b", { title: name }, name), hint ? h("span", { class: `hint${mono ? " mono" : ""}`, title: hintTitle ?? hint }, hint) : null),
    pills.length ? h("div", { class: "qtags" }, ...pills) : null,
    time === undefined ? null : h("span", { class: "qtime mono", title: timeTitle }, time));
}

/** A card's heading: the label, and what sits at its right end */
const qhead = (label, ...end) => h("div", { class: "qhead" }, h("span", { class: "label" }, label), h("span", { class: "grow" }), ...end);

/**
 * The place's Studio queue: who holds Studio and for how long, who waits (level and wait), the
 * tests queued and running, the play, and the day's speed. Free the lock frees it, whoever holds
 * it (armed by a first click, as Remove is); it is a danger action, never the screen's main one.
 */
async function renderQueue(target) {
  const body = h("div", { class: "view queue" });
  target.replaceChildren(body);
  const placeId = ui.placeId;
  const mine = generation;
  let pending = false;
  let queued = false;
  let armed = false;
  let armedTimer;
  let unstickArmed = false;
  let unstickTimer;
  let unsticking = false;
  let lastStuck = null;
  let lastQueueKey = "";
  onContentStop(() => {
    clearTimeout(armedTimer);
    clearTimeout(unstickTimer);
  });
  const fill = async (immediate = false) => {
    if (pending) {
      if (immediate) queued = true;
      return;
    }
    pending = true;
    let q;
    try {
      q = await api.get(`/api/queue?placeId=${placeId}`);
    } catch (error) {
      lastQueueKey = "";
      if (mine === generation) body.replaceChildren(h("div", { class: "empty qfail kit-card" }, qslot("bad lg", "alert"), h("span", {}, t("error", { e: error }))));
      return;
    } finally {
      pending = false;
      if (queued && mine === generation) {
        queued = false;
        fill();
      }
    }
    if (mine !== generation) return;

    const now = Date.now();
    // Skip tearing down all 6 cards when idle and nothing displayed changed
    const activeTick = Boolean(q.holder || q.play || q.jobs.length || q.waiters.length || q.publish?.current || stuckOf(q, now));
    const qKey = activeTick ? "" : JSON.stringify([
      q, armed, unstickArmed, unsticking,
      q.publish?.last ? Math.floor((now - q.publish.last.at) / 60_000) : 0,
      recentOf(q).map((r) => span(now - r.at)),
    ]);
    if (qKey && qKey === lastQueueKey) return;
    lastQueueKey = qKey;

    const release = h("button", { class: `btn danger press${armed ? " armed" : ""}` }, armed ? t("queueReleaseSure") : t("queueRelease"));
    release.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        release.textContent = t("queueReleaseSure");
        release.classList.add("armed");
        clearTimeout(armedTimer);
        armedTimer = setTimeout(() => {
          armed = false;
          if (release.isConnected) {
            release.textContent = t("queueRelease");
            release.classList.remove("armed");
          } else {
            lastQueueKey = "";
            fill(true);
          }
        }, 3000);
        return;
      }
      clearTimeout(armedTimer);
      armed = false;
      await api.post("/api/queue/force-release", { placeId }).then(() => toast(t("queueReleased"))).catch(fail);
      lastQueueKey = "";
      fill(true);
    });
    // Studio refusing every play start (decision 24), or a play Quack did not start up in Studio
    // (a Local Server test): the jobs wait instead of failing, and the button stops the play left
    // up in Studio (armed by a first click, as Free the lock is)
    // While the stop runs (9 to 13 s) the hub may already report no stuck state: the row stays,
    // saying it works, so the click is not followed by a row that just vanishes
    const stuck = stuckOf(q, Date.now()) ?? (unsticking ? lastStuck : null);
    if (stuck) lastStuck = stuck;
    let stuckRow = null;
    if (stuck) {
      // The poll redraws the card while the POST is out: the flag keeps the new button disabled
      const unstick = h("button", { class: `btn danger press${unstickArmed ? " armed" : ""}`, disabled: unsticking }, unsticking ? t("queueUnsticking") : unstickArmed ? t("queueUnstickSure") : t("queueUnstick"));
      unstick.addEventListener("click", async () => {
        if (unsticking) return;
        if (!unstickArmed) {
          unstickArmed = true;
          unstick.textContent = t("queueUnstickSure");
          unstick.classList.add("armed");
          clearTimeout(unstickTimer);
          unstickTimer = setTimeout(() => {
            unstickArmed = false;
            if (unstick.isConnected) {
              unstick.textContent = t("queueUnstick");
              unstick.classList.remove("armed");
            } else {
              lastQueueKey = "";
              fill(true);
            }
          }, 3000);
          return;
        }
        clearTimeout(unstickTimer);
        unstickArmed = false;
        unsticking = true;
        unstick.disabled = true;
        unstick.textContent = t("queueUnsticking");
        // Success in his language (the hub's message is English and the toast was easy to miss);
        // a refusal keeps the hub's reason, which says what to do in Studio
        await api.post("/api/queue/unstick", { placeId })
          .then((r) => (r?.ok === false ? toast(r?.message || t("queueUnstickFailed"), true) : toast(t("queueUnstuck"), false, 6000)))
          .catch(fail)
          .finally(() => {
            unsticking = false;
          });
        lastQueueKey = "";
        fill(true);
      });
      const foreign = stuck.kind === "foreign-play";
      // The one red block of the tab, a loose card of its own under Studio's: everything waits on it
      stuckRow = h("div", { class: "kit-card qalert" },
        qslot("bad", "alert"),
        h("div", { class: "qmain bad" }, h("b", {}, stuck.kind === "foreign-play" ? t("queueForeignPlay", { d: span(stuck.forMs) }) : t("queueStuck", { d: span(stuck.forMs) })),
          h("span", { class: "hint", title: stuck.error }, foreign ? t("queueForeignPlayHint") : [t("queueStuckTries", { n: stuck.tries }), stuck.error].filter(Boolean).join(" · "))),
        unstick);
    }

    // Studio: the lock first, in a big line (free is green), then what holds the queue back
    const holder = q.holder;
    const studio = h("div", { class: "kit-card qcard qstudio" },
      qhead(t("queueStudio"), h("span", { class: "pill qphase" }, t("queuePhase"), h("b", { class: "mono" }, q.phase))),
      h("div", { class: `qlock${holder ? "" : " free"}` },
        qslot(holder ? "lg" : "live lg", holder ? "lock" : "unlock"),
        h("div", { class: "qmain" },
          h("b", {}, holder ? (holder.runner ? t("queueHeldByQueue", { d: span(holder.heldMs) }) : t("queueHeldBy", { who: who(holder.client), d: span(holder.heldMs) })) : t("queueFree")),
          holder && h("span", { class: "hint" }, [holder.requestedMin ? t("queueAsked", { n: holder.requestedMin }) : null, t("queueLastCall", { d: span(holder.idleMs), tool: holder.tool })].filter(Boolean).join(" · "))),
        holder ? release : null),
      q.cap?.active ? h("p", { class: "note" }, t("queueCapped", { who: q.cap.clientId })) : null,
      q.publish?.current ? qrow({
        slot: qslot("sky", "up"),
        name: t("queuePublishing", { who: who(q.publish.current.client), d: span(q.publish.current.ms) }),
        hint: q.publish.current.head ? q.publish.current.head.slice(0, 8) : null,
        tags: [q.publish.current.riders?.length ? h("span", { class: "pill sky" }, t("queueRiders", { n: q.publish.current.riders.length })) : null],
      }) : null,
      q.publish?.last ? h("p", { class: "note" }, [
        t("queueLastPublish", { what: q.publish.last.version !== undefined ? `v${q.publish.last.version}` : (q.publish.last.head ?? "").slice(0, 8), who: who(q.publish.last.client), d: span(Date.now() - q.publish.last.at) }),
        q.publish.last.covered?.length ? t("queueLastCovered", { n: q.publish.last.covered.length }) : null].filter(Boolean).join(" · ")) : null);

    // Tests: the running one first (green), then the queued ones by their place in line
    // An empty card is one line: its label, and the empty text at the other end
    const noJobs = !q.jobs.length && !q.play;
    const jobs = h("div", { class: `kit-card qcard${noJobs ? " none" : ""}` }, qhead(t("queueJobs"), noJobs ? h("span", { class: "qnone" }, t("queueNoJobs")) : null));
    let inLine = 0;
    for (const j of runningFirst(q.jobs, q.running?.id)) {
      const running = q.running?.id === j.id;
      const wait = jobWait(j);
      if (!running) inLine++;
      jobs.append(qrow({
        slot: running ? qslot("live", "run") : qslot(wait === "stuck" ? "bad" : wait === "infra" ? "warn" : "", null, String(inLine)),
        name: j.name,
        hint: `${who(j.client)} · ${shortPath(j.root)}`,
        hintTitle: j.root,
        tags: [
          running ? h("span", { class: "pill live" }, t("queueRunning")) : null,
          wait === "stuck" ? h("span", { class: "pill bad", title: j.stuck.last ?? "" }, t("queueStuckJob")) : null,
          wait === "infra" ? h("span", { class: "pill warn", title: j.infra.last }, t("queueInfraTry", { n: j.infra.tries, d: span(j.infra.retryInMs) })) : null,
          j.alone ? h("span", { class: "pill sky" }, t("queueAlone")) : null],
        time: span(running ? q.running.ms : j.waitedMs),
      }));
    }
    if (q.play) {
      jobs.append(qrow({
        slot: qslot("", "play"),
        name: t("queuePlay"),
        hint: q.play.roots.map(shortPath).join(" + "),
        hintTitle: q.play.roots.join("\n"),
        tags: [q.play.held ? h("span", { class: "pill warn" }, t("queuePlayHeld", { who: q.play.held.client, d: span(q.play.held.leftMs) })) : null],
        time: span(Date.now() - q.play.since),
      }));
    }

    // Who waits for Studio, in line; the level pill is neutral (the brand stays off this tab)
    const waiting = h("div", { class: `kit-card qcard${q.waiters.length ? "" : " none"}` }, qhead(t("queueWaiting"), q.waiters.length ? null : h("span", { class: "qnone" }, t("queueNoWaiting"))));
    q.waiters.forEach((w, i) => waiting.append(qrow({
      slot: qslot(w.rush ? "bad" : "", null, String(i + 1)),
      name: who(w.client),
      // The task, then how long it asks to hold Studio (the commit of a publish rides in its pill)
      hint: [w.task, `~${w.holdMin} min`].filter(Boolean).join(" · "),
      mono: false,
      tags: [
        w.rush ? h("span", { class: "pill bad" }, t("queueRush")) : null,
        w.publish ? h("span", { class: "pill warn", title: w.publish.commit ?? "" }, w.publish.commit ? `${t("queuePublishPill")} ${w.publish.commit.slice(0, 8)}` : t("queuePublishPill"))
          : w.exclusive ? h("span", { class: "pill sky" }, t("queueLive")) : null,
        h("span", { class: "pill strong", title: w.effectiveLevel !== w.level ? t("queueWasLevel", { level: w.level }) : "" }, w.effectiveLevel)],
      time: span(w.waitedMs),
    })));

    // The day's answers (decision 25): a job that never ran is red and says so, never a result
    const recent = recentOf(q);
    const answers = recent.length ? h("div", { class: "kit-card qcard" }, qhead(t("queueRecent"))) : null;
    for (const r of recent) {
      const notRun = r.verdict === "infra";
      const pass = r.verdict === "pass";
      answers.append(qrow({
        slot: qslot(pass ? "live" : notRun ? "bad" : "warn", pass ? "check" : notRun ? "alert" : "cross"),
        name: r.name,
        bad: notRun,
        title: r.reason ?? "",
        hint: [who(r.client), notRun ? r.reason : span(r.ms)].filter(Boolean).join(" · "),
        tags: [pass ? h("span", { class: "pill live" }, t("queueRecentPass"))
          : r.verdict === "fail" ? h("span", { class: "pill warn", title: r.reason ?? "" }, t("queueRecentFail"))
            : h("span", { class: "pill bad", title: r.reason ?? "" }, t("queueRecentNotRun"))],
        time: t("queueAgo", { d: span(Date.now() - r.at) }),
        timeTitle: new Date(r.at).toLocaleTimeString(),
      }));
    }

    const d = q.today;
    // A tile: the kit's big thin number under its small label, each unit small ("38" and "s",
    // "1" "h" "5" "min"), as the game's numbers above (header stats())
    const stat = (value, label, kind = "") => h("div", { class: `kit-stat qtile${kind ? ` ${kind}` : ""}` }, h("span", { class: "kit-stat-label" }, label),
      h("span", { class: "kit-stat-value" }, ...value.split(/(\d[\d.,]*)/).map((part) => part.trim()).filter(Boolean)
        .map((part) => (/^\d/.test(part) || !/\d/.test(value) ? part : h("small", {}, part)))));
    const { notRun, failures } = todayOf(d);
    // A hub that counts the not-run jobs apart gets their own tile; p50 and p90 share one so the
    // row keeps six tiles
    const stats = notRun === null
      ? [
        stat(String(d.jobs), t("queueJobsDone")),
        stat(String(d.passed), t("queuePassed")),
        stat(`${d.plays}`, `${t("queuePlays")} (${d.sharedPlays} ${t("queueShared")})`),
        stat(d.jobsPerPlay == null ? "–" : String(d.jobsPerPlay), t("queuePerPlay")),
        stat(span(d.queueP50Ms), t("queueP50")),
        stat(span(d.queueP90Ms), t("queueP90"))]
      : [
        stat(String(d.jobs), t("queueJobsDone")),
        stat(String(d.passed), t("queuePassed")),
        stat(String(notRun), t("queueNotRun"), notRun > 0 ? "bad" : ""),
        stat(`${d.plays}`, `${t("queuePlays")} (${d.sharedPlays} ${t("queueShared")})`),
        stat(d.jobsPerPlay == null ? "–" : String(d.jobsPerPlay), t("queuePerPlay")),
        stat(span(d.queueP50Ms), `${t("queueP50")} (p90 ${span(d.queueP90Ms)})`)];
    const today = h("div", { class: "kit-card qcard qtoday" },
      qhead(t("queueToday")),
      h("div", { class: "qstats" }, ...stats),
      failures.length ? h("div", { class: "field" }, h("span", { class: "grow" }, t("queueFailures")), ...failures.map(([k, n]) => h("span", { class: "pill warn" }, `${k} ${n}`))) : null,
      notRun ? h("p", { class: "note" }, t("queueNotRunNote", { n: notRun })) : null,
      h("p", { class: "note" }, `${d.grants} ${t("queueHolds", { n: d.grantsCapped })}`));

    // The lock on top (and what refuses Studio under it), then now (the tests, who waits), then the
    // day (answers and numbers): loose cards in one column, so a row keeps its name readable
    // beside its pills at every width
    body.replaceChildren(...[studio, stuckRow, jobs, waiting, answers, today].filter(Boolean));
  };
  await fill();
  if (mine === generation) queueTimer = every(QUEUE_POLL_MS, fill);
}

/**
 * The game's folder and its registration: the folder, the place id, what lives there, opening it,
 * and Remove from Quack as the danger action (armed by a first click: the button turns red and
 * the line under the buttons says what removing does).
 */
function renderFolder(target) {
  const place = placeOf(ui.placeId);
  // The registry never keeps a place without a folder; a game removed meanwhile lands here
  if (!place?.folder) {
    target.replaceChildren(h("div", { class: "view folder" }, h("div", { class: "empty kit-card" }, qslot("lg", "folder"), h("strong", {}, t("folder")), t("noFolder"))));
    return;
  }
  let armed = false;
  const sure = h("p", { class: "note bad hidden" }, t("removeConfirm", { name: nameOf(place) }));
  const remove = h("button", { class: "btn danger press", "aria-label": `${t("removeGame")}: ${nameOf(place)}` }, t("removeGame"));
  remove.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      remove.classList.add("armed");
      sure.classList.remove("hidden");
      // On a short window the line lands under the fold of the view: brought into it, so the
      // warning is read before the second click
      sure.scrollIntoView({ block: "nearest" });
      remove.setAttribute("aria-label", t("removeConfirm", { name: nameOf(place) }));
      setTimeout(() => {
        armed = false;
        remove.classList.remove("armed");
        sure.classList.add("hidden");
        remove.setAttribute("aria-label", `${t("removeGame")}: ${nameOf(place)}`);
      }, 4000);
      return;
    }
    try {
      await api.post("/api/unregister", { placeId: place.placeId });
      ui.placeId = null;
      logs.delete(place.placeId);
      contentKey = "";
      renderMain();
      toast(t("done"));
    } catch (error) {
      fail(error);
    }
  });
  target.replaceChildren(h("div", { class: "view folder" }, h("div", { class: "kit-card fcard" },
    h("span", { class: "label" }, t("folder")),
    h("div", { class: "place" }, qslot("lg", "folder"), h("div", { class: "grow" }, h("b", {}, nameOf(place)), h("span", { class: "mono" }, place.folder))),
    nameField(place),
    h("div", { class: "field" }, h("span", { class: "grow" }, t("placeId")), h("span", { class: "mono muted" }, place.placeId)),
    h("p", { class: "note" }, t("folderTab")),
    h("div", { class: "actions" },
      h("button", { class: "btn light press", onclick: () => invoke("open_path", { path: place.folder, editor: false }).catch(fail) }, t("openFolder")),
      h("span", { class: "grow" }), remove),
    // Under the buttons, so the armed one stays where the second click lands
    sure)));
}

/**
 * The game's name as Quack shows it (the sidebar, the header, the tools), with Rename beside it:
 * a click turns it into a text field, Enter or Save keeps it, Esc or Cancel puts it back. The
 * name Studio sent at setup is often the place's default ("Place1"), so this is where it changes.
 */
function nameField(place) {
  const row = h("div", { class: "field" });
  const showing = () => {
    const rename = h("button", { class: "btn press", "aria-label": `${t("rename")}: ${nameOf(place)}` }, t("rename"));
    rename.addEventListener("click", editing);
    row.replaceChildren(h("span", { class: "grow" }, t("name")), h("span", { class: "muted" }, nameOf(place)), rename);
  };
  const editing = () => {
    const input = h("input", { class: "field-input grow", value: place.name ?? "", placeholder: nameOf(place), maxlength: "100", "aria-label": t("name") });
    const save = h("button", { class: "btn light press" }, t("saveName"));
    const cancel = h("button", { class: "btn press" }, t("cancel"));
    const keep = async () => {
      const name = input.value.trim();
      if (!name || name === place.name) return showing();
      save.disabled = true;
      try {
        await api.post("/api/rename", { placeId: place.placeId, name });
        // The state's own copy, so the sidebar, the header and this card show it now, before
        // the hub's next state says the same
        const shown = placeOf(place.placeId);
        if (shown) shown.name = name;
        toast(t("done"));
        contentKey = "";
        renderMain();
      } catch (error) {
        save.disabled = false;
        fail(error);
      }
    };
    save.addEventListener("click", keep);
    cancel.addEventListener("click", showing);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") keep();
      else if (event.key === "Escape") showing();
    });
    row.replaceChildren(input, save, cancel);
    input.focus();
    input.select();
  };
  showing();
  return row;
}

/** Line diff by longest common subsequence: [op, aIndex, bIndex] with op "=", "a" or "b" */
function diffLines(a, b) {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  // Strip identical prefix and suffix before allocating the DP table
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n * m > DIFF_MAX_CELLS) return null;
  const ops = [];
  for (let k = 0; k < start; k++) ops.push(["=", k, k]);
  if (n > 0 && m > 0) {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      const ai = a[start + i];
      const row = i * width;
      const next = row + width;
      for (let j = m - 1; j >= 0; j--) {
        table[row + j] = ai === b[start + j] ? table[next + j + 1] + 1 : Math.max(table[next + j], table[row + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) ops.push(["=", start + i++, start + j++]);
      else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) ops.push(["a", start + i++, -1]);
      else ops.push(["b", -1, start + j++]);
    }
    while (i < n) ops.push(["a", start + i++, -1]);
    while (j < m) ops.push(["b", -1, start + j++]);
  } else {
    for (let i = start; i < endA; i++) ops.push(["a", i, -1]);
    for (let j = start; j < endB; j++) ops.push(["b", -1, j]);
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) ops.push(["=", i, j]);
  return ops;
}

function codeLine(no, text, cls = "") {
  return h("div", { class: `ln ${cls}` }, h("span", { class: "no" }, no), text);
}

/** Both panes show only the changed stretches, with a few unchanged lines around each */
function diffPanes(current, saved) {
  // The panes hold code only: each side's name, count and choice are around it (renderConflict)
  const left = h("div", { class: "pane mono" });
  const right = h("div", { class: "pane mono" });
  if (current === null) {
    left.append(h("div", { class: "gap" }, t("fileGone")));
    saved.split("\n").forEach((line, i) => right.append(codeLine(i + 1, line, "lost")));
    return [left, right, null];
  }
  const a = current.split("\n");
  const b = saved.split("\n");
  const ops = diffLines(a, b);
  if (!ops) {
    a.forEach((line, i) => left.append(codeLine(i + 1, line)));
    b.forEach((line, i) => right.append(codeLine(i + 1, line)));
    return [left, right, t("tooBig")];
  }
  const changed = ops.map((op) => op[0] !== "=");
  // Nothing differs any more: both whole, so the choice is still made over the text it keeps
  if (!changed.some(Boolean)) {
    a.forEach((line, i) => left.append(codeLine(i + 1, line)));
    b.forEach((line, i) => right.append(codeLine(i + 1, line)));
    return [left, right, t("sameText")];
  }
  const near = ops.map((_, k) => {
    for (let d = -CONTEXT_LINES; d <= CONTEXT_LINES; d++) if (changed[k + d]) return true;
    return false;
  });
  let skipped = 0;
  const flushGap = () => {
    if (!skipped) return;
    for (const pane of [left, right]) pane.append(h("div", { class: "gap" }, `⋯ ${tn("linesAround", skipped)}`));
    skipped = 0;
  };
  ops.forEach(([op, ai, bi], k) => {
    if (!near[k]) {
      skipped++;
      return;
    }
    flushGap();
    if (op === "=") {
      left.append(codeLine(ai + 1, a[ai]));
      right.append(codeLine(bi + 1, b[bi]));
    } else if (op === "a") left.append(codeLine(ai + 1, a[ai], "kept"));
    else right.append(codeLine(bi + 1, b[bi], "lost"));
  });
  flushGap();
  return [left, right, null];
}

async function renderConflict(target) {
  const placeId = ui.placeId;
  const id = ui.conflictId;
  const mine = generation;
  // While the hub answers: a kit card where the conflict's card will be
  target.replaceChildren(h("div", { class: "empty cf-wait kit-card" }, "…"));
  let view;
  let entry;
  try {
    [view, entry] = await Promise.all([
      api.get(`/api/conflict?placeId=${placeId}&id=${encodeURIComponent(id)}`),
      api.get(`/api/merges?placeId=${placeId}`).then((m) => m.entries.find((e) => e.agentVersion === id)).catch(() => undefined),
    ]);
  } catch (error) {
    if (mine !== generation) return;
    fail(error);
    return show("merges");
  }
  if (mine !== generation) return;
  const [left, right, note] = diffPanes(view.current, view.saved);
  const resolve = (action) => async () => {
    try {
      await api.post("/api/conflict/resolve", { placeId, id, action });
      toast(t("done"));
      show("merges");
    } catch (error) {
      fail(error);
    }
  };
  // A conflict older than the merge history has no entry: no time and no method to show
  const method = entry ? t(entry.method === "ai" ? "methodAi" : entry.method === "error" ? "methodError" : "methodText") : "";
  const [dir] = splitPath(view.file);
  /** One side, a kit card: its name and how many lines only it has, its code, and the button that makes it win */
  const side = (label, pane, only, cls, choice) => h("div", { class: "cf-side kit-card" },
    h("div", { class: "cf-head" }, h("span", { class: "label grow" }, label), only ? h("span", { class: `pill mono ${cls}` }, `+${only}`) : null),
    pane,
    h("div", { class: "actions" }, choice));
  // A kit card with what it is over the full width, the script's name with what can be done to it
  // beside it; the two sides under it, a card each. The script's name is the card's heading (h2):
  // the page's one big title is the shell's
  target.replaceChildren(h("div", { class: "view conflict" },
    h("div", { class: "cf-title kit-card" },
      h("div", { class: "cf-meta" },
        h("span", { class: "label" }, [t("conflictTitle"), entry?.t ? hhmm(entry.t) : "", method].filter(Boolean).join(" · ")),
        entry?.conflictingHunks ? h("span", { class: "pill warn" }, h("span", { class: "dot warn" }), tn("hunks", entry.conflictingHunks)) : null),
      h("div", { class: "cf-name" },
        h("h2", { class: "display grow", title: view.file }, view.file.split("/").pop()),
        h("div", { class: "actions" },
          editorButtons(view.path, "sm"),
          h("button", { class: "btn sm ghost press", onclick: () => show("merges") }, h("span", { class: "chev" }, "‹"), t("back")))),
      h("div", { class: "cf-path mono" }, dir ? `${dir} · ${id}` : id)),
    note ? h("p", { class: "note cf-note" }, note) : null,
    // Each side's choice sits under its own code: the left keeps the merge, the right takes the disk's text
    h("div", { class: "diff" },
      side(t("kept"), left, left.querySelectorAll(".kept").length, "live", h("button", { class: "btn press", onclick: resolve("keep") }, t("keep"))),
      side(t("lost"), right, right.querySelectorAll(".lost").length, "bad", h("button", { class: "btn yellow press", onclick: resolve("useDisk") }, t("useDisk"))))));
}

function toggle(on, onclick, readOnly = false) {
  return h("button", { class: `tog${on ? "" : " off"}${readOnly ? " ro" : ""}`, onclick: readOnly ? undefined : onclick, "aria-pressed": on ? "true" : "false" });
}

const AI_NAMES = { claude: "Claude Code", codex: "Codex" };

/**
 * The AI merge offers only what this computer has: nothing = off, with what to install; one =
 * that one; both = a choice. The hub checks the CLIs and refuses a choice it cannot run.
 */
function aiCard(ai) {
  const redraw = () => {
    contentKey = "";
    renderContent();
  };
  const check = h("button", { class: "btn sm press" }, t("aiCheck"));
  check.addEventListener("click", () => {
    check.disabled = true;
    ui.aiRefresh = true;
    redraw();
  });
  const card = h("div", { class: "card set-group" }, setHead(t("aiCard"), check));
  if (!ai) {
    card.append(h("p", { class: "note" }, t("aiUnknown")));
    return card;
  }
  const { effective, settings, usable, detected } = ai;
  const set = (body) => api.post("/api/ai", body).then(redraw).catch(fail);
  const none = usable.length === 0;
  const on = !none && settings.ai;
  // The model of the AI in use: a menu of its models, or read-only from a hub without the lists
  const model = modelPill(ai) || (effective.provider === "codex" ? t("aiModelDefault") : "");
  // The menu's name for it ("Opus", not "opus"); a menu with no model known yet still says what it picks
  const shown = model ? modelLabel(model) : t("aiModelDefault");
  const choice = modelChoice(ai);
  let pill = null;
  if (choice) {
    pill = h("button", { class: "pill strong", title: t("aiModelPick"), "aria-haspopup": "menu" }, shown, " ▾");
    const items = choice.options.map((o) => ({
      label: o.value ? modelLabel(o.value) : t("aiModelDefault"),
      on: o.on,
      pick: () => set({ [choice.field]: o.value }),
    }));
    pill.addEventListener("click", () => popMenu(pill, "ai-model", t("aiModel", { name: AI_NAMES[choice.provider] }), items));
  } else if (model) {
    pill = h("span", { class: "pill strong" }, shown);
  }
  // What the switch does now, one line under its name (the choice to make has its own warning)
  const now = none || effective.state === "choose" ? null
    : effective.state === "off" ? t("aiOffNote")
    : t("aiAccount", { name: AI_NAMES[effective.provider] });
  card.append(h("div", { class: "field" },
    h("span", { class: "grow" }, t("aiMerge"), now ? h("span", { class: "hint" }, now) : null),
    pill,
    toggle(on, () => set({ ai: !on }), none)));
  if (usable.length === 2 && settings.ai) {
    const pick = (provider) => h("button", { class: settings.provider === provider || effective.provider === provider ? "on" : "", onclick: () => set({ provider }) }, AI_NAMES[provider]);
    card.append(h("div", { class: "field" }, h("span", { class: "grow" }, t("aiUse")), kitSeg(pick("claude"), pick("codex"))));
  }
  if (none) {
    card.append(h("p", { class: "note" }, t("aiNone")));
    for (const provider of ["claude", "codex"]) {
      const status = detected[provider];
      card.append(h("p", { class: "note mono" }, t(status.installed ? "aiLoggedOut" : "aiNotInstalled", { name: AI_NAMES[provider] })));
    }
  } else if (effective.state === "choose") {
    card.append(h("p", { class: "note set-warn" }, t("aiChoose")));
  }
  return card;
}

/**
 * What a connect puts in place: the MCP server, Quack's rule in the AI's instructions and, in
 * Claude Code, Quack's guard. A folder missing any of them (an older rule, a folder connected
 * before the guard existed) needs connecting again.
 */
const aiNeeds = (c) => c.installed && (!c.connected || c.guarded === false || c.reviewed === false || c.rule === "outdated" || c.rule === "missing");
const aiState = (c) => c.problem ? c.problem : t(!c.installed ? "mcpMissing" : !c.connected ? "mcpNo" : aiNeeds(c) ? "mcpUpdate" : "mcpHas");

/**
 * Connect to AI asks first: every Claude Code, Codex, Grok Build, Antigravity and Muse config folder found, each with a
 * box, and only the ones ticked are written. The folders ticked last time come ticked; with no
 * choice saved yet, only each AI's default folder does, so an account folder (a T3 Code provider,
 * ~/.claude-*) gets Quack only when the user ticks it. Resolves with the connect's result, or
 * null when closed without connecting.
 */
function aiConnectDialog() {
  return new Promise((resolve) => {
    document.getElementById("aiConnect")?.remove();
    const list = h("div", { class: "setup-options" }, h("p", { class: "note" }, t("mcpFinding")));
    const go = h("button", { class: "btn yellow chunk-bright press", disabled: true }, t("mcpConnect"));
    const cancel = h("button", { class: "btn ghost press" }, t("cancel"));
    const picked = new Set();
    let clients = [];
    let busy = false;
    let dialog;
    const close = (result) => {
      dialog.remove();
      resolve(result);
    };
    const paint = () => {
      go.disabled = busy || !picked.size;
      go.textContent = busy ? t("mcpConnecting") : picked.size ? `${t("mcpConnect")} (${picked.size})` : t("mcpConnect");
    };
    const row = (c) => {
      const box = h("input", { type: "checkbox", class: "checkbox", disabled: !c.installed || busy });
      box.checked = picked.has(c.id);
      box.addEventListener("change", () => {
        if (box.checked) picked.add(c.id); else picked.delete(c.id);
        paint();
      });
      return h("label", { class: `setup-option ai-option${c.installed ? "" : " off"}` },
        box,
        h("div", { class: "grow" }, h("b", {}, c.label), c.dir ? h("span", { class: "mono muted", title: c.dir }, c.dir) : null),
        // Its state in its own colour; the brand stays on Connect
        h("span", { class: c.problem ? "pill bad" : !c.connected ? "pill" : aiNeeds(c) ? "pill warn" : "pill live", title: c.problem ?? "" }, aiState(c)));
    };
    const show = (found) => {
      clients = found;
      list.replaceChildren(...clients.map(row));
      if (!clients.some((c) => c.installed)) list.append(h("p", { class: "note" }, t("mcpNone")));
      paint();
    };
    go.addEventListener("click", async () => {
      if (busy || !picked.size) return;
      busy = true;
      cancel.disabled = true;
      show(clients);
      const only = [...picked];
      try {
        const result = await invoke("ai_clients", { connect: true, only });
        if (result.error) throw new Error(result.error);
        // A saved choice for a folder not found today stays for the day it is back
        const present = new Set(clients.map((c) => c.id));
        const kept = (ui.settings.aiTargets ?? []).filter((id) => !present.has(id));
        await invoke("set_settings", { aiTargets: [...kept, ...only] }).catch(() => {});
        close({ ...result, only });
      } catch (error) {
        fail(error);
        busy = false;
        cancel.disabled = false;
        show(clients);
      }
    });
    const onKey = (event) => {
      if (event.key !== "Escape" || busy || document.getElementById("approval") || document.getElementById("movePlace")) return;
      event.preventDefault();
      close(null);
    };
    const closeOrig = close;
    close = (value) => {
      document.removeEventListener("keydown", onKey);
      closeOrig(value);
    };
    cancel.addEventListener("click", () => close(null));
    dialog = h("div", { id: "aiConnect", class: "overlay" },
      h("div", { class: "card chunk dialog", role: "dialog", "aria-modal": "true", "aria-labelledby": "aiConnectTitle" },
        h("div", { class: "dlg-head" },
          h("div", { class: "grow" },
            h("span", { class: "label" }, t("mcpCard")),
            h("h2", { class: "display", id: "aiConnectTitle" }, t("aiPickTitle")))),
        h("p", {}, t("aiPickNote")),
        list,
        h("div", { class: "dlg-foot" }, h("p", { class: "dlg-hint" }, t("aiPickKeep")), cancel, go)));
    document.addEventListener("keydown", onKey);
    document.body.append(dialog);
    popIn(dialog.firstChild);
    if (!document.getElementById("approval")) cancel.focus();
    invoke("ai_clients", { connect: false })
      .then((result) => {
        if (result?.error && !Array.isArray(result.clients)) throw new Error(result.error);
        const saved = Array.isArray(ui.settings.aiTargets) ? new Set(ui.settings.aiTargets) : null;
        for (const c of result.clients) {
          if (c.installed && (saved ? saved.has(c.id) : !c.id.includes(":"))) picked.add(c.id);
        }
        show(result.clients);
        if (dialog.isConnected && !document.getElementById("approval")) go.focus();
      })
      .catch((error) => {
        list.replaceChildren(h("p", { class: "note bad" }, String(error?.message ?? error)));
      });
  });
}

/**
 * Connect to AI in Settings: what each AI folder has, and the button that opens the dialog to
 * choose which of them to set up.
 */
function mcpCard(mine) {
  const list = h("div", { class: "set-rows" });
  const button = h("button", { class: "btn light press" }, t("mcpFind"));
  const card = h("div", { class: "card set-group" }, setHead(t("mcpCard"), button), setNote(t("mcpNoteShort"), t("mcpNote")), list);
  let found = null;
  // Connected and current is live, connected but behind needs an update, a problem is an error
  const look = (c) => c.problem ? "pill bad" : !c.connected ? "pill" : aiNeeds(c) ? "pill warn" : "pill live";
  const paint = (clients) => {
    list.replaceChildren(...clients.map((c) => h("div", { class: "field" },
      h("span", { class: "grow" }, c.label),
      h("span", { class: look(c), title: c.problem ?? "" }, aiState(c)))));
    if (!clients.some((c) => c.installed)) list.append(h("p", { class: "note" }, t("mcpNone")));
  };
  const show = (clients) => {
    found = clients;
    ui.mcpClients = clients;
    ui.mcpClientsAt = Date.now();
    paint(clients);
  };
  // The last answer at once: a redraw of Settings (a toggle, the language) keeps the page's height
  // instead of growing the list back under the reader's eyes
  if (ui.mcpClients) paint(ui.mcpClients);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const result = await aiConnectDialog();
      if (!result) return;
      show(result.clients);
      const { done, problem } = connectOutcome(result);
      if (problem) fail(problem);
      else if (done.length) toast(t("mcpRestart"), "info");
    } finally {
      button.disabled = false;
    }
  });
  // What each AI has, as soon as the card opens; skip re-spawning node on rapid Settings toggles
  if (!ui.mcpClients || Date.now() - (ui.mcpClientsAt ?? 0) > 15_000) {
    invoke("ai_clients", { connect: false }).then((result) => {
      if (mine === generation && !found && Array.isArray(result?.clients)) show(result.clients);
    }).catch(() => {});
  }
  card.append(h("div", { class: "field" }, h("span", { class: "grow" }, t("ruleOther"), h("span", { class: "hint", title: t("ruleNote") }, t("ruleHintShort"))), ruleButton()));
  return card;
}

/**
 * Copy rule for AI: `rule --prompt` to the clipboard. The text is fetched when the card is drawn,
 * so the click writes it at once, while the click still counts as the user's own gesture.
 */
function ruleButton() {
  const button = h("button", { class: "btn press" }, t("ruleCopy"));
  const fetchRule = () => {
    const pending = invoke("ai_rule").then((result) => {
      if (typeof result?.text !== "string") throw new Error(result?.error ?? "no rule");
      ui.rule = result;
      return result;
    });
    pending.catch(() => {});
    return pending;
  };
  let ready = ui.rule ? Promise.resolve(ui.rule) : fetchRule();
  button.addEventListener("click", async () => {
    try {
      const { version, text } = await ready;
      await copyText(text);
      toast(t("ruleCopied", { version }));
    } catch (error) {
      ready = fetchRule();
      fail(error);
    }
  });
  return button;
}

/**
 * Open Cloud for upload_asset: the key and the creator, written to open-cloud.env by the shipped
 * `cloud` command. The key field is always empty: a saved key shows only its last 4 characters.
 */
function cloudCard(mine) {
  const card = h("div", { class: "card set-group" }, setHead(t("cloudCard")), setNote(t("cloudNoteShort"), t("cloudNote")));
  const status = h("p", { class: "note set-path" }, t("cloudLoading"));
  const keyInput = h("input", { class: "field-input mono set-key", type: "password", autocomplete: "off", spellcheck: "false", placeholder: t("cloudKeyNew"), "aria-label": t("cloudKey") });
  let kind = "user";
  const idInput = h("input", { class: "field-input mono set-id", inputmode: "numeric", placeholder: t("cloudIdPlaceholder"), "aria-label": t("cloudCreator") });
  const kindButton = (value) => {
    const button = h("button", { onclick: () => { kind = value; paintKind(); } }, t(value === "user" ? "cloudUser" : "cloudGroup"));
    button.dataset.kind = value;
    return button;
  };
  const kinds = kitSeg(kindButton("user"), kindButton("group"));
  const paintKind = () => kinds.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.kind === kind));
  const save = h("button", { class: "btn light press" }, t("cloudSave"));
  const remove = h("button", { class: "btn danger press hidden" }, t("cloudRemove"));
  const show = (s) => {
    ui.cloudState = s;
    ui.cloudStateAt = Date.now();
    keyInput.value = "";
    keyInput.placeholder = s.hasKey ? (s.keyEnd ? t("cloudKeySaved", { end: s.keyEnd }) : t("cloudKeySavedShort")) : t("cloudKeyNew");
    kind = s.groupId ? "group" : "user";
    idInput.value = s.groupId ?? s.userId ?? "";
    paintKind();
    remove.classList.toggle("hidden", !s.hasKey);
    status.textContent = [t("cloudFile", { file: s.file }), s.fromEnvironment?.length ? t("cloudEnv", { names: s.fromEnvironment.join(", ") }) : ""].filter(Boolean).join(" ");
  };
  const run = async (args, done) => {
    save.disabled = remove.disabled = true;
    try {
      const result = await invoke("cloud_settings", args);
      if (mine !== generation) return;
      show(result);
      if (done) toast(t(done));
    } catch (error) {
      if (mine === generation) fail(error);
    } finally {
      save.disabled = remove.disabled = false;
    }
  };
  save.addEventListener("click", () => {
    const id = idInput.value.trim();
    if (id && !/^\d+$/.test(id)) return fail(t("cloudIdNumber"));
    const args = { key: keyInput.value.trim() || null, userId: null, groupId: null, clear: null };
    if (kind === "user") args.userId = id; else args.groupId = id;
    run(args, "cloudSaved");
  });
  remove.addEventListener("click", () => run({ key: null, userId: null, groupId: null, clear: true }, "cloudRemoved"));
  paintKind();
  if (ui.cloudState) show(ui.cloudState);
  if (!ui.cloudState || Date.now() - (ui.cloudStateAt ?? 0) > 15_000) {
    run({ key: null, userId: null, groupId: null, clear: null });
  }
  card.append(
    h("div", { class: "field" }, h("span", { class: "grow" }, t("cloudKey")), keyInput),
    h("div", { class: "field" }, h("span", { class: "grow" }, t("cloudCreator")), kinds, idInput),
    h("div", { class: "field set-foot" }, status, remove, save));
  return card;
}

/**
 * Cloud writes (Ender's call, 17/12/26, and his correction the same day: "o padrão que vale para
 * todo jogo novo, e tbm poder alterar por jogo"): per kind of write, a default every game follows
 * (Allow with no Accept, Ask, or Forbid), and games with their own choice for the kinds they
 * change. The hub keeps it signed with the key (src/cloud/policy.ts) and takes a change only from
 * this app (cloud_policy_save adds the approval token). Below, the writes the policy let through.
 */
const CLOUD_MODES = ["allow", "ask", "deny"];
/** The Cloud writes choices changed and not saved yet: a redraw of Settings keeps them, leaving Settings drops them */
let policyDraft = null;

function cloudPolicyCard(mine) {
  const card = h("div", { class: "card set-group" }, setHead(t("cpCard")), setNote(t("cpNoteShort"), t("cpNote")));
  if (hubLacks(state(), CLOUD_POLICY)) {
    card.append(h("p", { class: "note", "data-restart": "cpNeedsRestart" }, restartLine("cpNeedsRestart", ui.update, t)));
    return card;
  }
  const body = h("div", { class: "cp-body" }, h("p", { class: "note" }, t("cloudLoading")));
  card.append(body);
  let view = null;
  let draft = null;
  // Which games' blocks are open, kept across repaints (by universe, or place before the hub resolved it)
  const open = new Set();
  const gameKey = (g) => g.universeId ?? `p${g.placeId}`;
  const modeSelect = (kind, value, label, onChange, inherit) => {
    const modes = kind.permanent ? ["ask", "deny"] : CLOUD_MODES;
    const el = h("select", { class: "field-input cp-col", "aria-label": label },
      ...(inherit ? [h("option", { value: "" }, t("cpFollow", { mode: t(`cpMode_${inherit}`) }))] : []),
      ...modes.map((m) => h("option", { value: m }, t(`cpMode_${m}`))));
    el.value = value ?? "";
    el.addEventListener("change", () => onChange(el.value || undefined));
    return el;
  };
  const kindLabel = (kind) => h("span", { class: "grow", title: kind.ops.join(", ") }, t(`cpKind_${kind.id}`), kind.permanent ? h("span", { class: "muted" }, ` ${t("cpPermanent")}`) : "");
  const changed = () => {
    policyDraft = draft;
    paint();
  };
  const paint = () => {
    if (mine !== generation) return;
    // The default: one choice per kind, for every game with nothing of its own
    const defaults = h("div", { class: "cp-rules cp-defaults" });
    for (const kind of view.kinds) {
      defaults.append(h("div", { class: "field cp-row" }, kindLabel(kind),
        modeSelect(kind, draft.defaults[kind.id] ?? "ask", `${t(`cpKind_${kind.id}`)}: ${t("cpDefaults")}`, (m) => { draft.defaults[kind.id] = m ?? "ask"; changed(); })));
    }
    // The games with their own choices
    const games = h("div", { class: "cp-games" });
    for (const game of draft.games) {
      const own = Object.keys(game.rules ?? {}).length;
      const rows = h("div", { class: "cp-rules" });
      for (const kind of view.kinds) {
        rows.append(h("div", { class: "field cp-row" + (game.rules[kind.id] ? " cp-own" : "") }, kindLabel(kind),
          modeSelect(kind, game.rules[kind.id], `${t(`cpKind_${kind.id}`)}: ${game.name ?? game.placeId ?? game.universeId}`, (m) => {
            if (m) game.rules[kind.id] = m;
            else delete game.rules[kind.id];
            changed();
          }, draft.defaults[kind.id] ?? "ask")));
      }
      const block = h("details", { class: "cp-game" },
        h("summary", {},
          h("span", { class: "cp-game-name" }, game.name ?? t("cpGameUnnamed")),
          h("span", { class: "mono muted" }, ` ${game.universeId ? t("cpUniverse", { id: game.universeId }) : t("cpPlace", { id: game.placeId })}`),
          h("span", { class: "pill cp-count" }, own ? t("cpOwnCount", { n: own }) : t("cpAllDefault"))),
        rows,
        h("div", { class: "field" }, h("span", { class: "grow" }),
          h("button", { class: "btn ghost sm press", onclick: () => { draft.games = draft.games.filter((g) => g !== game); changed(); } }, t("cpRemoveGame"))));
      block.open = open.has(gameKey(game));
      block.addEventListener("toggle", () => (block.open ? open.add(gameKey(game)) : open.delete(gameKey(game))));
      games.append(block);
    }
    if (!draft.games.length) games.append(h("p", { class: "note" }, t("cpNoGames")));
    const addGame = (placeId, name) => {
      if (draft.games.some((g) => g.placeId === placeId)) return;
      // The hub finds the universe (and the name Roblox gives) when it saves
      const game = { placeId, ...(name ? { name } : {}), rules: {} };
      draft.games.push(game);
      open.add(gameKey(game));
      changed();
    };
    const placeInput = h("input", { class: "field-input mono set-id", placeholder: t("cpPlacePlaceholder"), "aria-label": t("cpAddGame") });
    const add = h("button", { class: "btn press" }, t("cpAddGame"));
    add.addEventListener("click", () => {
      const placeId = placeIdOf(placeInput.value);
      if (!placeId) return fail(t("cpPlaceBad"));
      const known = (state()?.places ?? []).find((p) => String(p.placeId) === placeId);
      addGame(placeId, known?.name);
    });
    // The games registered in this Quack, one click each
    const chips = (state()?.places ?? []).filter((p) => p.placeId && !draft.games.some((g) => g.placeId === String(p.placeId)))
      .map((p) => h("button", { class: "btn ghost sm press cp-chip", onclick: () => addGame(String(p.placeId), p.name) }, `+ ${p.name ?? p.placeId}`));
    const save = h("button", { class: "btn light press" }, t("cpSave"));
    save.addEventListener("click", async () => {
      save.disabled = true;
      try {
        const answer = await invoke("cloud_policy_save", { policy: draft });
        policyDraft = null;
        if (mine !== generation) return;
        load(answer);
        toast(t("cpSaved"));
      } catch (error) {
        if (mine === generation) fail(error);
      } finally {
        save.disabled = false;
      }
    });
    const status = h("p", { class: "note set-path" }, t(`cpState_${view.state}`, { at: view.savedAt ? new Date(view.savedAt).toLocaleString() : "" }));
    const recent = h("div", { class: "cp-recent" }, h("div", { class: "set-head" }, h("span", { class: "label" }, t("cpRecent"))));
    if (!view.recent.length) recent.append(h("p", { class: "note" }, t("cpRecentNone")));
    for (const w of view.recent.slice(0, 20)) {
      recent.append(h("details", { class: "cp-write" },
        h("summary", {}, h("span", { class: "mono muted" }, `${new Date(w.at).toLocaleTimeString()} `), `${w.title}${w.ok === false ? ` · ${t("cpFailed")}` : ""}`),
        h("pre", { class: "mono cp-text" }, `${w.text}${w.error ? `\n\n${w.error}` : ""}`)));
    }
    body.replaceChildren(
      h("div", { class: "set-head" }, h("span", { class: "label" }, t("cpDefaults"))),
      h("p", { class: "note" }, t("cpDefaultsHint")),
      defaults,
      h("div", { class: "set-head cp-games-head" }, h("span", { class: "label" }, t("cpGames"))),
      games,
      chips.length ? h("div", { class: "cp-chips" }, ...chips) : "",
      h("div", { class: "field" }, h("span", { class: "grow" }, t("cpAddGameHint")), placeInput, add),
      h("div", { class: "field set-foot" }, status, save),
      recent);
  };
  const load = (answer) => {
    view = answer;
    draft = policyDraft ?? JSON.parse(JSON.stringify(answer.policy));
    for (const g of draft.games) g.rules ??= {};
    paint();
  };
  api.get("/api/cloud-policy").then((answer) => mine === generation && load(answer), (error) => {
    if (mine === generation) body.replaceChildren(h("p", { class: "note" }, t("error", { e: error })));
  });
  return card;
}

// ---------- The rule for AI: a notice until Connect to AI put it in place (or the user dismisses it) ----------

let ruleKey = "";
function renderRuleNotice() {
  const bar = document.getElementById("ruleUpdate");
  if (!bar) return;
  const version = ui.rule?.version;
  const seen = ui.settings.ruleSeen ?? null;
  const visible = Boolean(version && seen !== version);
  const key = JSON.stringify([visible, version, seen, getLanguage()]);
  if (key === ruleKey) return;
  ruleKey = key;
  bar.classList.toggle("hidden", !visible);
  if (!visible) return;
  // The same dialog as Settings' Connect to AI: the user ticks which AI folders get the rule,
  // with its tools and guard
  const connect = h("button", { class: "btn yellow chunk-bright press" }, t("mcpFind"));
  connect.addEventListener("click", async () => {
    connect.disabled = true;
    try {
      const result = await aiConnectDialog();
      if (!result) return;
      // Only the folders ticked now: one connected before and left alone is not news
      const { done, problem } = connectOutcome(result);
      // The notice stays while one of them has a problem: its rule may not be written
      if (problem || !done.length) throw new Error(problem ?? t("mcpNone"));
      toast(t("ruleConnected", { version, clients: done.map((c) => c.label).join(", ") }));
      await invoke("set_settings", { ruleSeen: version });
    } catch (error) {
      fail(error);
    } finally {
      connect.disabled = false;
    }
  });
  const done = h("button", { class: "btn press" }, t("ruleDone"));
  done.addEventListener("click", () => invoke("set_settings", { ruleSeen: version }).catch(fail));
  bar.replaceChildren(h("span", { class: "pill brand" }, t("ruleLabel")), h("span", { class: "grow" }, t(seen ? "ruleChanged" : "ruleFirst", { version })), connect, done);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // An older WebView without the async clipboard: a hidden field and the copy command
    const field = h("textarea", { style: "position:fixed;opacity:0" });
    field.value = text;
    document.body.append(field);
    field.select();
    const ok = document.execCommand("copy");
    field.remove();
    if (!ok) throw new Error("the clipboard refused the text");
  }
}

/**
 * The kit's segmented control (kit.css .kit-seg) over buttons that keep their own onclick and .on:
 * Settings' choices of two. The pill under the lit one follows .on, set here or later (Open
 * Cloud's owner kind flips it without a redraw), and the control's size (the font, the window);
 * with none lit it hides. It slides only once placed: a redraw of Settings draws it in place
 */
function kitSeg(...buttons) {
  const pill = h("span", { class: "kit-seg-pill", "aria-hidden": "true" });
  for (const button of buttons) button.classList.add("kit-seg-btn");
  const seg = h("span", { class: "kit-seg" }, pill, ...buttons);
  const place = () => {
    const on = buttons.find((b) => b.classList.contains("on"));
    pill.hidden = !on;
    if (!on || !on.offsetWidth) return;
    pill.style.width = `${on.offsetWidth}px`;
    pill.style.transform = `translateX(${on.offsetLeft}px)`;
    if (!seg.dataset.placed) requestAnimationFrame(() => { seg.dataset.placed = "1"; });
  };
  const ro = new ResizeObserver(place);
  ro.observe(seg);
  const mo = new MutationObserver(place);
  mo.observe(seg, { subtree: true, attributes: true, attributeFilter: ["class"] });
  onContentStop(() => {
    ro.disconnect();
    mo.disconnect();
  });
  return seg;
}

/** A section's heading in Settings: its name, and what sits at its end (a pill, a button) */
function setHead(label, ...end) {
  return h("div", { class: "set-head" }, h("span", { class: "label" }, label), ...end);
}

/**
 * The one line under a section's heading, and its long text behind a small info button beside it:
 * the page stays short, and the whole story is one click away (and in the button's tooltip)
 */
function setNote(short, long) {
  const more = h("p", { class: "note set-more hidden" }, long);
  const info = h("button", { class: "btn ghost sm icon press set-info", title: long, "aria-label": t("setMore"), "aria-expanded": "false" }, h("span", { class: "ico i-info" }));
  info.addEventListener("click", () => {
    const open = more.classList.toggle("hidden") === false;
    info.setAttribute("aria-expanded", String(open));
    info.classList.toggle("on", open);
  });
  return h("div", { class: "set-lead" }, h("div", { class: "set-lead-row" }, h("p", { class: "note" }, short), info), more);
}

/** Settings' sections in page order: the id the index scrolls to and the key of its short name */
const SETTINGS_SECTIONS = [
  ["general", "setGeneral"],
  ["games", "setGames"],
  ["connect", "mcpCard"],
  ["ai", "aiCard"],
  ["auto", "autoCard"],
  ["cloud", "setCloud"],
  ["cloudWrites", "cpCard"],
  ["queue", "queueCard"],
  ["daemon", "daemonSettings"],
  ["about", "setAbout"],
];

/** Lower case and no accents: "configuracoes" finds "Configurações" */
const fold = (text) => String(text).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** What a search reads in a node: its text and the words it only shows on hover or to a screen reader */
function searchText(node) {
  const extra = [node, ...node.querySelectorAll("[title], [placeholder], [aria-label]")]
    .flatMap((n) => ["title", "placeholder", "aria-label"].map((a) => n.getAttribute(a)))
    .filter(Boolean);
  return fold(`${node.textContent} ${extra.join(" ")}`);
}

/**
 * The rows a search shows or hides in a section: each child under the heading, and inside a list
 * of rows (the games, the AIs found) each row of it
 */
function searchUnits(section) {
  return [...section.children]
    .filter((c) => !c.classList.contains("set-head") && !c.classList.contains("label"))
    .flatMap((c) => (!c.classList.contains("field") && c.querySelector(":scope > .field, :scope > .place") ? [...c.children] : [c]));
}

/** A registered game's icon, empty until fillGameIcons gets it from Roblox */
function gameIcon(placeId) {
  return h("span", { class: "game-icon", dataset: { place: placeId }, "aria-hidden": "true" });
}

/** The icons of the registered games, after the rows are drawn: Settings never waits on Roblox */
function fillGameIcons(list, mine) {
  // A hub left running by an older install has no /api/game-info: plain tiles, nothing asked
  if (hubLacks(state(), GAME_INFO)) return;
  for (const slot of list.querySelectorAll(".game-icon[data-place]")) {
    api.get(`/api/game-info?placeId=${encodeURIComponent(slot.dataset.place)}`).then((info) => {
      if (mine !== generation || typeof info?.icon !== "string" || !info.icon.startsWith("data:image/")) return;
      slot.replaceChildren(h("img", { src: info.icon, alt: "" }));
      if (info.name) slot.title = info.name;
    }).catch(() => {});
  }
}

/** "Open in Roblox": the game's page in the default browser (main.rs open_game builds the URL) */
function openInRoblox(place) {
  return h("button", {
    class: "btn press",
    "aria-label": `${t("openInRoblox")} ${nameOf(place)}`,
    onclick: () => invoke("open_game", { placeId: place.placeId }).catch(fail),
  }, t("openInRoblox"));
}

/**
 * The last card's answer and the text it answered: Settings redraws on every hub change, and a
 * card drawn again as "looking up" grew back later, under a reader scrolled further down
 */
let lastGameCard = null;

/**
 * The card under the place id field: the game Roblox has for the id or link typed (gamecard.js),
 * its name filled into Name unless the user typed one. Register never waits for it.
 */
function registerCard(placeInput, nameInput, mine) {
  const card = h("div", { class: "game-card hidden", role: "status", "aria-live": "polite" });
  // The name this card filled in last: still that, it is not the user's own
  let filled = null;
  const show = (answer) => {
    if (mine !== generation) return;
    if (!answer) {
      card.className = "game-card hidden";
      card.replaceChildren();
      return;
    }
    if (answer.pending) {
      card.className = "game-card pending";
      card.replaceChildren(h("span", { class: "game-icon" }), h("div", { class: "grow" }, h("span", { class: "muted" }, t("gameLooking"))));
      return;
    }
    const view = cardView(answer, t);
    card.className = `game-card ${view.kind}`;
    card.replaceChildren(
      h("span", { class: "game-icon" }, view.icon ? h("img", { src: view.icon, alt: "" }) : null),
      h("div", { class: "grow" }, view.title ? h("b", {}, view.title) : null, ...view.lines.map((line) => h("span", view.kind === "restart" ? { "data-restart": "gameNeedsRestart" } : {}, line))));
    const name = prefillName(nameInput.value, filled, answer.info);
    if (name !== null) {
      nameInput.value = name;
      filled = name;
    }
  };
  // A hub left running by an older install cannot look games up (oldhub.js): text that is an id
  // or a link gets the restart card at once, never cached (the restart brings the real card)
  if (hubLacks(state(), GAME_INFO)) {
    const local = () => {
      const typed = placeInput.value.trim();
      show(!typed ? null : placeIdOf(typed) ? { restart: true, update: ui.update } : { error: "placeId must be a place id or a roblox.com game link" });
    };
    placeInput.addEventListener("input", local);
    local();
    return card;
  }
  const run = lookupRunner(async (text) => {
    const info = await api.get(`/api/game-info?placeId=${encodeURIComponent(text)}`);
    lastGameCard = { text, answer: { info } };
    return info;
  }, show);
  placeInput.addEventListener("input", () => run(placeInput.value));
  // A form drawn again shows the card it had; a refusal's prefill asks at once
  const text = placeInput.value.trim();
  if (text && lastGameCard?.text === text) show(lastGameCard.answer);
  else if (text) run(text);
  return card;
}

async function renderSettings(target) {
  const s = state();
  const mine = generation;
  const aiRefresh = ui.aiRefresh;
  ui.aiRefresh = false;
  const adding = ui.registerOpen === true;
  if (!target.querySelector(".set-list")) policyDraft = null;
  ui.registerOpen = false;
  const [autostart, daemon, ai, queueSettings, pluginVersion, automation] = await Promise.all([
    invoke("get_autostart").catch(() => false),
    invoke("read_daemon_config"),
    api.get(`/api/ai${aiRefresh ? "?refresh=1" : ""}`).catch(() => null),
    api.get("/api/queue/settings").then((r) => r.settings).catch(() => null),
    // The app version that last changed the plugin: not every app update does
    invoke("plugin_version").catch(() => null),
    api.get("/api/automation").catch(() => null),
  ]);
  if (mine !== generation) return;

  // A row of a section: its name, a one-line hint under it (the long one in its tooltip), its controls
  const row = (title, hint, ...controls) => h("div", { class: "field" },
    h("span", { class: "grow" }, title, hint ? h("span", { class: "hint", title: hint.long ?? null }, hint.short ?? hint) : null),
    ...controls);

  // Registered games and the form to add one (prefilled when it comes from a refusal)
  const games = h("div", { class: "set-rows" });
  for (const place of s?.places ?? []) {
    let armed = false;
    // Named after its game: a row of identical "Remove" buttons cannot be told apart by a
    // screen reader (or by automation, which removed the wrong game in a test on 20/10/26)
    const remove = h("button", { class: "btn danger press", "aria-label": `${t("remove")} ${nameOf(place)}` }, t("remove"));
    remove.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        remove.classList.add("armed");
        remove.textContent = `${t("remove")}?`;
        remove.setAttribute("aria-label", `${t("remove")} ${nameOf(place)}?`);
        setTimeout(() => {
          armed = false;
          remove.classList.remove("armed");
          remove.textContent = t("remove");
          remove.setAttribute("aria-label", `${t("remove")} ${nameOf(place)}`);
        }, 3000);
        return;
      }
      await api.post("/api/unregister", { placeId: place.placeId }).then(() => toast(t("done"))).catch(fail);
    });
    const icon = gameIcon(place.placeId);
    games.append(h("div", { class: "place" }, icon, h("div", { class: "grow" }, h("b", {}, nameOf(place)), h("span", { class: "mono" }, `${place.placeId} · ${place.folder}`)), openInRoblox(place), remove));
  }
  fillGameIcons(games, mine);
  if (!s?.places.length) games.append(h("p", { class: "note" }, t("noGames")));

  const placeInput = h("input", { class: "field-input mono", placeholder: t("placeIdOrLink"), value: ui.register?.placeId ?? "", "aria-label": t("placeIdOrLink") });
  const nameInput = h("input", { class: "field-input", placeholder: t("name"), value: ui.register?.placeName ?? "", "aria-label": t("name") });
  let folder = ui.register?.folder ?? null;
  const folderLabel = h("span", { class: "mono muted grow set-folder", title: folder ?? "" }, folder ?? t("noFolder"));
  // A redraw (a switch, the language) builds the form again: what was typed and picked waits in
  // ui.register. A name the game card filled in is not kept: the card fills it again
  const keep = (field) => { ui.register = { ...ui.register, ...field }; };
  placeInput.addEventListener("input", () => keep({ placeId: placeInput.value }));
  nameInput.addEventListener("input", () => keep({ placeName: nameInput.value }));
  const choose = h("button", { class: "btn press" }, t("chooseFolder"));
  choose.addEventListener("click", async () => {
    const picked = await invoke("pick_folder");
    if (picked) {
      folder = picked;
      keep({ folder });
      folderLabel.textContent = picked;
      folderLabel.title = picked;
    }
  });
  const save = h("button", { class: "btn light press" }, t("save"));
  let saving = false;
  save.addEventListener("click", async () => {
    if (saving) return;
    saving = true;
    save.disabled = true;
    try {
      // The id of a pasted link, read here: a hub left running by an older install takes only an
      // id. Text that is neither goes as typed, for the hub's own refusal
      const typed = placeInput.value.trim();
      const placeId = placeIdOf(typed) ?? typed;
      const name = nameInput.value.trim() || undefined;
      const move = await askMove(placeId, name, folder);
      if (!move) return;
      await api.post("/api/registry", { placeId, folder: folder ?? "", name, ...move });
      ui.register = null;
      toast(t(move.move ? "moveDone" : "done"));
      contentKey = "";
      renderContent();
    } catch (error) {
      fail(error);
    } finally {
      saving = false;
      save.disabled = false;
    }
  });

  const form = h("div", { class: "set-form" },
    h("span", { class: "set-sub" }, t("setAddGame")),
    h("div", { class: "set-pair" }, placeInput, nameInput),
    registerCard(placeInput, nameInput, mine),
    h("div", { class: "row" }, choose, folderLabel, save));

  const lang = (code, label) => h("button", {
    class: ui.settings.language === code ? "on" : "",
    onclick: () => invoke("set_settings", { language: code }).catch(fail),
  }, label);
  const autostartToggle = toggle(autostart, async () => {
    try {
      await invoke("set_autostart", { enabled: !autostart });
      contentKey = "";
      renderContent();
    } catch (error) {
      fail(error);
    }
  });
  const notifyToggle = toggle(ui.settings.notify, () => invoke("set_settings", { notify: !ui.settings.notify }).catch(fail));
  // "" is the one used last, which the list in Rust's order cannot show once one is picked
  const lastUsed = [...ui.editors].sort((a, b) => b.lastUsed - a.lastUsed || (a.name < b.name ? -1 : 1))[0];
  const picked = ui.editors.some((e) => e.id === ui.settings.editor) ? ui.settings.editor : "";
  const editorSelect = ui.editors.length
    ? h("select", { class: "field-input", "aria-label": t("editorSetting"), onchange: (event) => invoke("set_settings", { editor: event.target.value }).catch(fail) },
      h("option", { value: "", selected: picked === "" }, t("editorAuto", { name: lastUsed.name })),
      [...ui.editors].sort((a, b) => (a.name < b.name ? -1 : 1)).map((e) => h("option", { value: e.id, selected: picked === e.id }, e.name)))
    : h("span", { class: "muted" }, t("noEditor"));
  // The background check runs every 6 hours: a release published right after the app opened waited that long
  const checkUpdate = h("button", { class: "btn press" }, t("checkUpdate"));
  checkUpdate.addEventListener("click", async () => {
    checkUpdate.disabled = true;
    // The shorter label would pull the version beside it sideways
    checkUpdate.style.minWidth = `${checkUpdate.offsetWidth}px`;
    checkUpdate.textContent = t("checkingUpdate");
    try {
      const { ready } = await invoke("check_update");
      if (ready) {
        ui.update = ready;
        renderAppUpdate();
      } else {
        toast(t("upToDate", { version: ui.app.version }), "info");
      }
    } catch (error) {
      fail(error);
    } finally {
      checkUpdate.disabled = false;
      checkUpdate.textContent = t("checkUpdate");
    }
  });

  // The daemon's own settings are shown, never changed here: a value, not a switch that does nothing
  const cfg = daemon.config ?? {};
  const ro = (label, on) => row(label, null, h("span", { class: `set-value${on ? " on" : ""}` }, t(on ? "setOn" : "setOff")));

  const automationSection = automationCard(automation);
  const sections = Object.entries({
    general: h("div", { class: "card set-group" },
      setHead(t("setGeneral")),
      row(t("language"), null, kitSeg(lang("en", "English"), lang("pt", "Português"))),
      row(t("startWin"), null, autostartToggle),
      row(t("notify"), null, notifyToggle),
      row(t("editorSetting"), { short: t("editorHintShort"), long: t("editorHint") }, editorSelect),
      row(t("obReplay"), t("obReplayHint"), h("button", { class: "btn press", onclick: () => openOnboarding(0) }, t("obReplayButton")))),
    games: h("div", { class: "card set-group" },
      setHead(t("registered")),
      games,
      form),
    connect: mcpCard(mine),
    ai: aiCard(ai),
    auto: automationSection,
    cloud: cloudCard(mine),
    cloudWrites: cloudPolicyCard(mine),
    queue: queueCard(queueSettings),
    daemon: h("div", { class: "card set-group" },
      setHead(t("daemonSettings"), h("span", { class: "pill" }, t("setReadOnly"))),
      ro(t("mergeCrossed"), cfg.merge?.enabled !== false),
      ro(t("deleteOrphans"), !!cfg.deleteOrphansOnConnect),
      h("p", { class: "note set-path" }, t("sharedConfig", { path: daemon.path }))),
    about: h("div", { class: "card set-group" },
      setHead(t("setAbout")),
      row(t("version"), null, h("span", { class: "mono muted", title: `hub ${s?.build ?? "?"}` }, `${ui.app.version}${ui.app.build ? ` · ${ui.app.build}` : ""}`), checkUpdate),
      row(t("hub"), t("setHubBuild"), h("span", { class: "mono muted" }, s?.build ?? "?")),
      row(t("pluginVersion"), { short: t("pluginHintShort"), long: t("pluginVersionHint") }, h("span", { class: "mono muted" }, pluginVersion ?? t("pluginVersionUnknown")))),
  });
  // Each section a loose card of the kit on the stage, whoever drew it (the automation card is
  // Analysis' own, drawn here for every game)
  for (const [id, node] of sections) {
    node.classList.add("set-group", "kit-card");
    node.id = `set-${id}`;
    node.dataset.sec = id;
  }

  // The index: a click scrolls to its section; scrolling lights the section being read
  const list = h("div", { class: "set-list scroll" });
  const indexButtons = new Map();
  let clicked = null;
  const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const lit = () => {
    const box = list.getBoundingClientRect();
    const threshold = box.top + 6 * rem();
    const shown = sections.filter(([, node]) => !node.classList.contains("hidden"));
    // The last section whose top came within a few lines of the list's top
    let at = shown[0]?.[0] ?? null;
    for (const [id, node] of shown) if (node.getBoundingClientRect().top <= threshold) at = id;
    // The section clicked stays lit, on its way and once there, until the reader scrolls on their
    // own: a short one near the end never reaches the top, the list stops scrolling first
    if (clicked && !document.getElementById(`set-${clicked}`)?.classList.contains("hidden")) at = clicked;
    for (const [id, button] of indexButtons) {
      button.classList.toggle("on", id === at);
      if (id === at) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  };
  let litRaf = 0;
  const litSoon = () => {
    if (litRaf) return;
    litRaf = requestAnimationFrame(() => {
      litRaf = 0;
      if (mine === generation) lit();
    });
  };
  onContentStop(() => {
    if (litRaf) cancelAnimationFrame(litRaf);
    litRaf = 0;
  });
  const go = (id) => {
    const node = document.getElementById(`set-${id}`);
    if (!node) return;
    clicked = id;
    const top = node.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    list.scrollTo({ top, behavior: "smooth" });
    lit();
  };
  const index = h("nav", { class: "set-index", "aria-label": t("setSections") }, SETTINGS_SECTIONS.map(([id, key]) => {
    const button = h("button", { class: "press", "data-sec": id, onclick: () => go(id) }, t(key));
    indexButtons.set(id, button);
    return button;
  }));
  list.addEventListener("scroll", litSoon, { passive: true });
  // The reader's own scroll (wheel, the bar, keys) hands the index back to the position
  const own = () => {
    clicked = null;
  };
  for (const type of ["wheel", "pointerdown", "keydown", "touchstart"]) list.addEventListener(type, own, { passive: true });

  // Settings opened fresh (no page of it on screen) starts with no search, and so does a call to
  // add a game (the sidebar's + Add folder, a refused Studio): the form must not be filtered away.
  // That call is used once: the redraws after it keep the reader's place
  const before = target.querySelector(".set-list");
  if (!before || adding) ui.setSearch = "";

  // The search: rows whose words do not match hide, and so does a section left with none. A match
  // in a section's heading (or its long note) keeps the whole section
  const search = h("input", { class: "field-input set-q", placeholder: t("setSearch"), "aria-label": t("setSearch"), spellcheck: "false", autocomplete: "off", value: ui.setSearch ?? "" });
  const emptyTitle = h("strong", {});
  const empty = h("div", { class: "empty set-empty kit-card hidden" }, emptyTitle, t("setNoMatchHint"));
  const filter = () => {
    ui.setSearch = search.value;
    const query = fold(search.value.trim());
    let any = false;
    for (const [id, node] of sections) {
      const head = node.querySelector(":scope > .set-head, :scope > .label");
      const whole = !query || (head && searchText(head).includes(query));
      let shown = whole;
      let first = true;
      for (const unit of searchUnits(node)) {
        const hit = whole || searchText(unit).includes(query);
        unit.classList.toggle("set-miss", !hit);
        // The first row left under the heading drops its hairline, as the first row always does
        unit.classList.toggle("set-first", hit && first);
        if (hit) first = false;
        shown ||= hit;
      }
      node.classList.toggle("hidden", !shown);
      indexButtons.get(id).classList.toggle("set-out", !shown);
      any ||= shown;
    }
    emptyTitle.textContent = t("setNoMatch", { q: search.value.trim() });
    empty.classList.toggle("hidden", any);
    lit();
  };
  search.addEventListener("input", filter);
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      search.value = "";
      filter();
    }
  });
  list.append(...sections.map(([, node]) => node), empty);
  // Rows that arrive later (the AIs found, the Open Cloud file) go through the search too
  const late = new MutationObserver(() => {
    if (mine === generation && search.value.trim()) filter();
  });
  for (const [, node] of sections) late.observe(node, { childList: true, subtree: true, characterData: true });
  onContentStop(() => late.disconnect());

  // A redraw (a switch, the language, a game added) keeps the place in the page and the search
  const scrolled = adding ? 0 : before?.scrollTop ?? 0;
  const typing = !adding && document.activeElement?.classList.contains("set-q");
  const caret = typing ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  // The big title of the kit, as a game's page, with the search at the end of its row
  target.replaceChildren(h("div", { class: "set-view" },
    h("div", { class: "set-title" },
      h("h1", { class: "display kit-title" }, t("settings")),
      h("label", { class: "search-field" }, h("span", { class: "ico i-search" }), search)),
    h("div", { class: "set-body" }, list)));
  // The shell leaves a slot for the section shortcuts above Settings.
  const slot = document.getElementById("setIndexSlot");
  if (slot) slot.replaceChildren(index);
  else target.querySelector(".set-body").prepend(index);
  filter();
  list.scrollTop = scrolled;
  if (adding) {
    // The form whole in view, its first field ready to type in
    const below = form.getBoundingClientRect().bottom + 0.75 * rem() - list.getBoundingClientRect().bottom;
    if (below > 0) list.scrollTop += below;
    clicked = "games";
    placeInput.focus({ preventScroll: true });
  }
  lit();
  if (typing) {
    search.focus();
    search.setSelectionRange(...caret);
  }
}

// Ctrl+F in Settings goes to its search
addEventListener("keydown", (event) => {
  if (ui.view !== "settings" || !event.ctrlKey || event.key.toLowerCase() !== "f") return;
  const search = document.querySelector(".set-q");
  if (!search) return;
  event.preventDefault();
  search.focus();
  search.select();
});

// ---------- Navigation ----------

/**
 * Settings > Queue: every timing of the Studio queue (Spec decision 16), for every game. The hub
 * checks each value and refuses one out of range; a game's .claude/studio-test.json may change
 * them for that game.
 */
const QUEUE_FIELDS = [
  ["historyDays", "qsHistoryDays"],
  ["lockIdleMin", "qsLockIdleMin"],
  ["lockIdleWaitingMin", "qsLockIdleWaitingMin"],
  ["capMin", "qsCapMin"],
  ["holdSec", "qsHoldSec"],
  ["readySec", "qsReadySec"],
  ["infraWaitSec", "qsInfraWaitSec"],
  ["infraTries", "qsInfraTries"],
  ["lingerSec", "qsLingerSec"],
  ["agingMin", "qsAgingMin"],
  ["stuckRetrySec", "qsStuckRetrySec"],
  ["stuckGiveUpMin", "qsStuckGiveUpMin"],
];

function queueCard(settings) {
  const card = h("div", { class: "card set-group" }, setHead(t("queueCard")));
  if (!settings) {
    card.append(h("p", { class: "note bad" }, t("error", { e: "the hub has no Studio queue" })));
    return card;
  }
  card.append(h("p", { class: "note set-lead" }, t("queueNote")));
  const save = (patch) =>
    api.post("/api/queue/settings", { settings: patch }).then(() => {
      toast(t("qsSaved"));
      contentKey = "";
      renderContent();
    }).catch(fail);
  for (const [key, label] of knownFields(QUEUE_FIELDS, settings)) {
    // An older hub may send one number here, not a list: shown as it is, never a broken card
    const list = key === "infraWaitSec" && Array.isArray(settings[key]);
    const input = h("input", { class: "field-input mono set-num", value: list ? settings[key].join(", ") : String(settings[key] ?? ""), inputmode: "decimal", "aria-label": t(label) });
    input.addEventListener("change", () => {
      const raw = input.value.trim();
      const value = list ? raw.split(/[,\s]+/).filter(Boolean).map(Number) : Number(raw);
      save({ [key]: value });
    });
    card.append(h("div", { class: "field" }, h("span", { class: "grow" }, t(label)), input));
  }
  const pick = (value, label) => h("button", { class: settings.sharedRetry === value ? "on" : "", onclick: () => save({ sharedRetry: value }) }, t(label));
  card.append(h("div", { class: "field" }, h("span", { class: "grow" }, t("qsSharedRetry")), kitSeg(pick("all", "qsSharedAll"), pick("foreign", "qsSharedForeign"))));
  return card;
}

function show(view, conflictId = null) {
  if (view === "overview" && ui.conflictsOnly) {
    ui.conflictsOnly = false;
    contentKey = "";
  }
  ui.view = view;
  ui.conflictId = conflictId;
  renderMain();
}

function select(placeId, view = "output") {
  ui.placeId = placeId;
  show(view);
}

function openRegister(refusal) {
  ui.register = refusal ? { placeId: refusal.placeId, placeName: refusal.placeName } : null;
  // Settings scrolls to the form and focuses it once, for this call (renderSettings)
  ui.registerOpen = true;
  contentKey = "";
  show("settings");
}

for (const button of document.querySelectorAll(".fita-tabs button")) button.addEventListener("click", () => show(button.dataset.page));
for (const link of document.querySelectorAll(".navlink")) link.addEventListener("click", () => show(link.dataset.view));
// The window's own minimise, maximise and close, at the top bar's end (the window has no frame)
document.querySelector(".topbar").append(windowControls());
// Over a dialog's dim, the bar's drag area and the buttons again (windowcontrols.js)
windowLayer();
// An editor installed or used while the window was away changes the list
addEventListener("focus", loadEditors);

// ---------- The first-run tour ----------

/**
 * Five short steps over the window the first time it opens with no game (onboarding.js
 * onboardingDue), and again from Settings' "Show again". Under the choice and the approval dialogs
 * (dialogs.css): a Studio asking where to save is the tour's own next step, so it covers the tour.
 * Finishing or skipping saves `onboarded`; the step survives a redraw (the language pick).
 */
const tour = { open: false, step: 0, autoTried: false };

function closeOnboarding() {
  tour.open = false;
  document.getElementById("onboarding")?.remove();
  if (ui.settings.onboarded !== true) invoke("set_settings", { onboarded: true }).catch(fail);
}

function openOnboarding(step = 0) {
  tour.open = true;
  tour.step = clampStep(step);
  renderOnboarding(true);
}

/** Opens the tour once per start of the window, when it is due */
function maybeOnboard() {
  if (tour.open || tour.autoTried || !onboardingDue(ui.settings, ui.hub)) return;
  tour.autoTried = true;
  // A first run on a Portuguese system starts in Portuguese; the first step can switch it back
  const language = firstLanguage(navigator.language);
  if (ui.settings.language !== language) invoke("set_settings", { language }).catch(() => {});
  openOnboarding(0);
}

function renderOnboarding(entrance = false) {
  if (!tour.open) return;
  const step = ONBOARDING_STEPS[tour.step];
  const last = tour.step === ONBOARDING_STEPS.length - 1;
  const go = (index) => {
    tour.step = clampStep(index);
    renderOnboarding();
  };

  const parts = [h("p", { class: "ob-text" }, t(step.text))];
  if (step.points) {
    parts.push(h("ol", { class: "ob-points" }, step.points.map((key, i) =>
      h("li", {}, h("span", { class: "ob-num", "aria-hidden": "true" }, String(i + 1)), h("span", {}, t(key))))));
  }
  if (step.tabs) {
    // The rail's own icons, so the list looks like what the reader sees on the left
    parts.push(h("ul", { class: "ob-tabs" }, step.tabs.map((view) =>
      h("li", {},
        h("span", { class: "ob-icon", "aria-hidden": "true" }, document.querySelector(`.rail .navlink[data-view="${view}"] svg`)?.cloneNode(true)),
        h("span", { class: "grow" }, h("b", {}, viewName(view)), h("span", { class: "muted" }, t(TAB_LINES[view])))))));
  }
  if (step.lang) {
    const lang = (code, label) => h("button", { class: ui.settings.language === code ? "on" : "", onclick: () => invoke("set_settings", { language: code }).catch(fail) }, label);
    parts.push(h("div", { class: "ob-lang" }, h("span", { class: "label" }, t("language")), kitSeg(lang("en", "English"), lang("pt", "Português"))));
  }
  if (step.note) parts.push(h("p", { class: "note ob-note" }, t(step.note)));

  const dots = h("span", { class: "ob-dots", "aria-hidden": "true" }, ONBOARDING_STEPS.map((_, i) => h("span", { class: i === tour.step ? "on" : "" })));
  const skip = last ? null : h("button", { class: "btn ghost press", onclick: closeOnboarding }, t("obSkip"));
  const back = tour.step > 0 ? h("button", { class: "btn press", onclick: () => go(tour.step - 1) }, t("obBack")) : null;
  const connect = step.ai
    ? h("button", { class: "btn press", onclick: async () => {
      closeOnboarding();
      const result = await aiConnectDialog();
      if (!result) return;
      ui.mcpClients = result.clients;
      ui.mcpClientsAt = Date.now();
      const { done, problem } = connectOutcome(result);
      if (problem) fail(problem);
      else if (done.length) toast(t("mcpRestart"), "info");
    } }, t("obConnectAi"))
    : null;
  const next = h("button", { class: "btn yellow chunk-bright press", onclick: () => (last ? closeOnboarding() : go(tour.step + 1)) }, t(last ? "obDone" : "obNext"));

  const dialog = h("div", { id: "onboarding", class: "overlay" },
    h("div", { class: "card chunk dialog onboarding", role: "dialog", "aria-modal": "true", "aria-labelledby": "obTitle" },
      h("div", { class: "dlg-head" },
        h("div", { class: "grow" },
          h("span", { class: "label" }, t("obLabel", { n: tour.step + 1, total: ONBOARDING_STEPS.length })),
          h("h2", { class: "display", id: "obTitle" }, t(step.title)))),
      ...parts,
      h("div", { class: "dlg-foot" }, dots, skip, back, connect, next)));
  document.getElementById("onboarding")?.remove();
  document.body.append(dialog);
  if (entrance) popIn(dialog.firstChild);
  next.focus();
}

// Esc skips and the arrows walk the steps, unless a dialog over the tour has the keys
document.addEventListener("keydown", (event) => {
  if (!tour.open || document.getElementById("movePlace") || document.getElementById("choice") || document.getElementById("approval") || document.getElementById("aiConnect")) return;
  const move = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  if (event.key === "Escape") {
    closeOnboarding();
  } else if (move && clampStep(tour.step + move) !== tour.step) {
    tour.step = clampStep(tour.step + move);
    renderOnboarding();
  } else {
    return;
  }
  event.preventDefault();
});

// ---------- A connection waiting for the user's choice ----------

let choiceShown = null;
let setupGen = 0;
let moveAsking = false;
let cancelChoiceMove = null;

/** The last two folders of a path, the part people recognise */
const shortFolder = (folder) => String(folder).split(/[\\/]/).filter(Boolean).slice(-2).join("\\");
const lastFolder = (folder) => String(folder).split(/[\\/]/).filter(Boolean).pop() ?? folder;

/**
 * Asks before a folder another place synced goes to this one: the first sync makes its files the
 * new place's. Answers what the registration adds ({} when the folder is nobody's), or null when
 * the user keeps the folder where it is.
 */
async function askMove(placeId, name, folder, { fromChoice = false } = {}) {
  if (moveAsking || document.getElementById("movePlace")) return null;
  moveAsking = true;
  let others = [];
  try {
    try {
      if (folder) ({ others } = await api.get(`/api/folder-place?${new URLSearchParams({ placeId, folder })}`));
    } catch {
      // A hub left running by an older install has no such path, and a bad id or folder gets its
      // own refusal from the registration
    }
    if (fromChoice && !document.getElementById("choice")) return null;
    if (!others?.length) return {};

    const place = name || placeId;
    const old = others.map((o) => o.name || `place ${o.placeId}`).join(", ");
    return await new Promise((resolve) => {
      const before = document.activeElement;
      let settled = false;
      const answer = (value) => {
        if (settled) return;
        settled = true;
        if (fromChoice) cancelChoiceMove = null;
        document.removeEventListener("keydown", onKey, true);
        dialog.remove();
        if (before?.isConnected && !document.getElementById("approval")) before.focus?.();
        resolve(value);
      };
      if (fromChoice) cancelChoiceMove = () => answer(null);
      // Esc keeps the folder, and closes only this dialog — never steals Esc from #approval above it
      const onKey = (event) => {
        if (event.key !== "Escape" || document.getElementById("approval")) return;
        event.preventDefault();
        event.stopPropagation();
        answer(null);
      };
      const option = (cls, title, effect, value) => h("button", { class: `option chunk press ${cls}`, onclick: () => answer(value) },
        h("b", {}, title), h("span", {}, effect));
      const keep = option("keep", t("moveKeep"), t("moveKeepEffect"), null);
      const go = option("take", t("moveGo"), t("moveGoEffect", { old }), { move: true });
      const party = (tag, cls, title, detail) => h("div", { class: `party ${cls}` },
        h("span", { class: "label" }, tag), h("b", {}, title), h("span", { class: "mono muted" }, detail));
      const dialog = h("div", { id: "movePlace", class: "overlay" },
        h("div", { class: "card chunk dialog wide", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "moveTitle" },
          h("div", { class: "dlg-head" },
            h("div", { class: "grow" },
              h("span", { class: "label" }, t("moveLabel")),
              h("h2", { class: "display", id: "moveTitle" }, t("moveTitle")))),
          h("div", { class: "parties" },
            party(t("moveFrom"), "current", old, others.map((o) => `place ${o.placeId}`).join(", ")),
            h("span", { class: "arrow" }, "→"),
            h("div", { class: "party folder" },
              h("span", { class: "label" }, t("folderLabel")),
              h("b", { class: "display" }, lastFolder(folder)),
              h("span", { class: "mono muted", title: folder }, shortFolder(folder))),
            h("span", { class: "arrow" }, "→"),
            party(t("moveTo"), "new", place, `place ${placeId}`)),
          h("p", {}, t("moveText", { place, old })),
          // The risky answer first, the main one last on the right with the focus, as in the choice
          h("div", { class: "options" }, go, keep),
          h("p", { class: "note center" }, t("moveNote"))));
      document.addEventListener("keydown", onKey, true);
      document.body.append(dialog);
      popIn(dialog.firstChild);
      if (!document.getElementById("approval")) keep.focus();
    });
  } finally {
    moveAsking = false;
  }
}

/**
 * Setting a place up: the folders already stamped with it come first, then a new folder under
 * Documents\Dev named after the place. Registering it is what the Studio waits for.
 */
async function renderSetup(choice) {
  const token = ++setupGen;
  const place = choice.placeName || choice.placeId;
  let roots = [];
  let found = { existing: [], folderName: place };
  try {
    roots = await invoke("project_roots");
    const query = new URLSearchParams({ placeId: choice.placeId, name: place });
    for (const r of roots) query.append("root", r);
    found = await api.get(`/api/setup-candidates?${query}`);
  } catch (error) {
    fail(error);
  }
  if (choiceShown !== choice.id || token !== setupGen) return;

  const options = [
    ...found.existing.map((folder) => ({ kind: "existing", folder })),
    { kind: "new", folder: `${roots[0] ?? ""}\\${found.folderName}` },
  ];
  let selected = 0;
  const newInput = h("input", { class: "field-input mono", value: options[options.length - 1].folder, spellcheck: "false" });
  newInput.addEventListener("input", () => (options[options.length - 1].folder = newInput.value));

  const optionNodes = options.map((option, index) => {
    const node = h("button", { class: "setup-option chunk press" },
      h("span", { class: "radio" }),
      h("span", { class: "grow" },
        h("b", {}, option.kind === "existing" ? t("setupUseExisting", { name: lastFolder(option.folder) }) : t("setupNewFolder")),
        option.kind === "existing"
          ? h("span", { class: "mono muted" }, option.folder)
          : h("span", { class: "muted" }, t("setupNewHint"))));
    node.addEventListener("click", () => select(index));
    return node;
  });
  function select(index) {
    selected = index;
    optionNodes.forEach((n, i) => n.classList.toggle("on", i === index));
    newRow.classList.toggle("hidden", options[index].kind !== "new");
  }
  const choose = h("button", { class: "btn press" }, t("chooseFolder"));
  choose.addEventListener("click", async () => {
    const picked = await invoke("pick_folder");
    if (picked) {
      newInput.value = picked;
      options[options.length - 1].folder = picked;
    }
  });
  const newRow = h("div", { class: "setup-new" }, h("div", { class: "grow" }, newInput), choose);

  let dialog;
  const go = h("button", { class: "btn yellow chunk-bright press" }, t("setupGo"));
  let submitting = false;
  go.addEventListener("click", async () => {
    if (submitting) return;
    submitting = true;
    go.disabled = true;
    const option = options[selected];
    const folder = option.folder.trim();
    try {
      const move = await askMove(choice.placeId, place, folder, { fromChoice: true });
      if (!move || !dialog.isConnected) return;
      if (option.kind === "new") await invoke("make_folder", { path: folder });
      await api.post("/api/registry", { placeId: choice.placeId, folder, name: place, ...move });
      toast(t("setupDone", { place }));
      dialog.remove();
    } catch (error) {
      fail(error);
    } finally {
      submitting = false;
      go.disabled = false;
    }
  });
  const cancel = h("button", { class: "btn ghost press" }, t("cancel"));
  cancel.addEventListener("click", async () => {
    try {
      await api.post("/api/choice", { id: choice.id, decision: "cancel" });
    } catch (error) {
      fail(error);
      return;
    }
    dialog.remove();
  });

  dialog = h("div", { id: "choice", class: "overlay" },
    h("div", { class: "card chunk dialog", role: "dialog", "aria-modal": "true" },
      h("div", { class: "dlg-head" },
        h("div", { class: "grow" },
          h("span", { class: "label" }, t("setupLabel")),
          h("h2", { class: "display" }, place),
          h("span", { class: "pill mono" }, `place ${choice.placeId}`))),
      h("p", {}, found.existing.length ? t("setupFound", { n: found.existing.length }) : t("setupNoneFound")),
      h("div", { class: "setup-options" }, optionNodes),
      newRow,
      h("div", { class: "dlg-foot" }, h("p", { class: "dlg-hint" }, t("setupNote")), cancel, go)));
  document.getElementById("choice")?.remove();
  document.body.append(dialog);
  popIn(dialog.firstChild);
  select(0);
  go.focus();
}

/** One dialog over everything for the oldest waiting choice; keeping the current one is the default */
function renderChoice() {
  const choice = ui.hub.online ? state()?.pending?.[0] : undefined;
  if (choice?.id === choiceShown) return;
  cancelChoiceMove?.();
  document.getElementById("choice")?.remove();
  choiceShown = choice?.id ?? null;
  if (!choice) return;
  if (choice.kind === "setup") {
    renderSetup(choice);
    return;
  }

  const folderCase = choice.kind === "folderInUse";
  const place = choice.placeName || choice.placeId;
  const current = choice.other.kind === "standalone"
    ? { title: t("currentStandalone"), detail: t("pidPort", { pid: choice.other.pid, port: choice.other.port }) }
    : choice.other.kind === "hub"
      ? { title: t("currentHub"), detail: t("portOnly", { port: choice.other.port }) }
      : { title: t("currentStudio"), detail: place };

  // Only this choice's dialog goes, and only once the hub took the answer: a failed request
  // leaves it up to try again, and a newer dialog opened meanwhile stays
  let dialog;
  const decide = (decision) => async () => {
    try {
      await api.post("/api/choice", { id: choice.id, decision });
    } catch (error) {
      fail(error);
      return;
    }
    dialog.remove();
  };

  const party = (tag, cls, title, detail, dot) => h("div", { class: `party ${cls}` },
    h("span", { class: "label" }, tag),
    h("div", { class: "row" }, h("span", { class: `dot ${dot}` }), h("b", {}, title)),
    h("span", { class: "mono muted" }, detail));

  const option = (cls, title, effect, onclick) => h("button", { class: `option chunk press ${cls}`, onclick },
    h("b", {}, title), h("span", {}, effect));

  const keep = option("keep", t("keepCurrent"), folderCase ? t("keepEffectFolder", { place }) : t("keepEffectStudio"), decide("cancel"));
  const take = option("take", t("takeOver"), folderCase ? t("takeEffectFolder", { place }) : t("takeEffectStudio"), decide("continue"));

  dialog = h("div", { id: "choice", class: "overlay" },
    h("div", { class: "card chunk dialog wide", role: "alertdialog", "aria-modal": "true" },
      h("div", { class: "dlg-head" },
        h("div", { class: "grow" },
          h("span", { class: "label" }, t("oneConnection")),
          h("h2", { class: "display" }, folderCase ? t("choiceFolderTitle") : t("choiceStudioTitle")))),
      h("div", { class: "parties" },
        party(t("wantsIn"), "new", place, `place ${choice.placeId}`, "warn"),
        h("span", { class: "arrow" }, "→"),
        h("div", { class: "party folder" },
          h("span", { class: "label" }, t("folderLabel")),
          h("b", { class: "display" }, lastFolder(choice.folder)),
          h("span", { class: "mono muted", title: choice.folder }, shortFolder(choice.folder))),
        h("span", { class: "arrow" }, "←"),
        party(t("syncingNow"), "current", current.title, current.detail, "live")),
      // The risky answer first, the main one last on the right (the dialogs' button order); Keep
      // still has the focus, so Enter keeps
      h("div", { class: "options" }, take, keep),
      h("p", { class: "note center" }, t("choiceWaiting"))));
  document.body.append(dialog);
  popIn(dialog.firstChild);
  keep.focus();
}

// ---------- A write to the live game waiting for the user's answer ----------

/**
 * The oldest write the hub holds for the user (Open Cloud: a save, a publish, a badge...), over
 * everything, the choice dialog too. Its title and its whole text, read only and scrolling, as
 * the hub's `describe` wrote it (hidden characters already shown as \u{...}). Refuse is the
 * default: it has the focus, so Enter refuses, and Esc refuses too. The answer goes through the
 * app's Rust side, which adds the token only it holds; the window never sees the token.
 */
let approvalShown = null;
let approvalTimer;
let approvalEscape = null;
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && approvalEscape) {
    event.preventDefault();
    approvalEscape();
  }
});

/** m:ss left */
const countdown = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function renderApproval() {
  const approval = ui.hub.online ? ui.hub.approvals?.[0] : undefined;
  const answerable = ui.hub.approvalsAnswerable === true;
  const key = approval ? JSON.stringify([approval.id, answerable, getLanguage()]) : null;
  if (key === approvalShown) return;
  approvalShown = key;
  clearInterval(approvalTimer);
  approvalEscape = null;
  document.getElementById("approval")?.remove();
  if (!approval) return;

  let dialog;
  let sending = false;
  const answer = (approve) => async () => {
    if (sending || !answerable) return;
    sending = true;
    refuse.disabled = accept.disabled = true;
    try {
      await invoke("approval_answer", { id: approval.id, approve });
    } catch (error) {
      // Still up, to try again (or to refuse); the hub's own timeout is a No anyway
      sending = false;
      refuse.disabled = accept.disabled = false;
      fail(error);
      return;
    }
    clearInterval(approvalTimer);
    approvalEscape = null;
    dialog.remove();
    toast(t("approvalSent"));
  };
  const refuse = h("button", { class: "btn yellow chunk-bright press", onclick: answer(false) }, t("approvalRefuse"));
  const accept = h("button", { class: "btn danger press", onclick: answer(true) }, t("approvalAccept"));
  refuse.disabled = accept.disabled = !answerable;
  approvalEscape = answer(false);

  const text = h("textarea", { class: "approval-text mono", readonly: true, spellcheck: "false", "aria-label": approval.title });
  text.value = approval.text;
  const expires = h("p", { class: "dlg-hint" });
  const tick = () => {
    expires.textContent = t("approvalExpires", { time: countdown(approval.expiresAt - Date.now()) });
  };
  tick();
  approvalTimer = setInterval(tick, 1000);

  dialog = h("div", { id: "approval", class: "overlay" },
    h("div", { class: "card chunk dialog approval", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "approvalTitle" },
      h("div", { class: "dlg-head" },
        h("span", { class: "slot lg warn", "aria-hidden": "true" }, h("span", { class: "ico i-alert" })),
        h("div", { class: "grow" },
          h("span", { class: "label" }, t("approvalLabel")),
          h("h2", { class: "display approval-title", id: "approvalTitle" }, approval.title))),
      h("p", { class: "note approval-ask" }, t("approvalAsk")),
      text,
      answerable ? null : h("p", { class: "note bad" }, t("approvalCannotAnswer")),
      // The countdown on the left; Accept, then Refuse (the default) at the end
      h("div", { class: "dlg-foot" }, expires, accept, refuse)));
  document.body.append(dialog);
  popIn(dialog.firstChild);
  refuse.focus();
}

ui.app = await invoke("app_info").catch(() => ui.app);
// Listening first: a download finishing between the two would otherwise never show;
// ai_rule spawns node.exe so it loads in the background without delaying first paint or navigate
const rulePromise = invoke("ai_rule").then((r) => (typeof r?.version === "string" && typeof r?.text === "string" ? r : null)).catch(() => null);
await Promise.all([
  listen("update-ready", (event) => {
    ui.update = event.payload.version;
    renderAppUpdate();
  }),
  invoke("update_status").then((s) => {
    if (s?.ready) {
      ui.update = s.ready;
      renderAppUpdate();
    }
  }).catch(() => {}),
]);
await listen("navigate", (event) => {
  const { placeId, view, id } = event.payload;
  if (view === "register") return openRegister(state()?.refused.find((r) => r.placeId === id) ?? null);
  if (placeId) ui.placeId = placeId;
  const nextView = view ?? (ui.view === "settings" ? "output" : ui.view);
  show(nextView, view == null && nextView === "conflict" ? ui.conflictId : null);
});
await start({
  onSettings: (settings) => {
    const langChanged = ui.settings.language !== settings.language;
    ui.settings = settings;
    contentKey = "";
    renderMain();
    // The editor picked changes which one opens first
    loadEditors();
    // Redraw open dialogs only when the language actually changed, never on background saves
    if (langChanged) {
      choiceShown = null;
      renderChoice();
      approvalShown = null;
      renderApproval();
    }
    // The tour redrawn in the new language, on the same step; or due now that settings are known
    if (tour.open) {
      if (langChanged) renderOnboarding();
    } else maybeOnboard();
  },
  onState: (payload) => {
    const wasOnline = ui.hub.online;
    ui.hub = payload;
    if (payload.online) {
      const s = payload.state;
      // Drop cached logs for unregistered places so RAM stays bounded
      const activeIds = new Set(s.places.map((p) => p.placeId));
      for (const id of logs.keys()) if (!activeIds.has(id)) logs.delete(id);
      // Keep the chosen game while it exists; otherwise the first connected one, then any
      if (!placeOf(ui.placeId)) {
        ui.placeId = (s.sessions.find((x) => x.studioConnected) ?? s.places[0])?.placeId ?? null;
        if (!["settings", "projects"].includes(ui.view)) ui.view = "overview";
      }
    }
    if (wasOnline !== payload.online) contentKey = "";
    readPlugin();
    renderMain();
    renderChoice();
    renderApproval();
    maybeOnboard();
  },
});
rulePromise.then((rule) => {
  if (!rule) return;
  ui.rule = rule;
  renderRuleNotice();
});
