// The window's own title bar pieces, for the main window (decorations false in both tauri
// confs): the three window buttons, and the layer that keeps them and the bar's drag area usable
// while a full-window overlay (a dialog) is open. A plain-DOM port of Quackify's
// src/components/WindowControls.tsx (origin/main, f9adbbc): the same icons, classes, aria and
// behaviour. Close asks the window to close, so it does what the frame's close did: main.rs
// on_window_event hides the main window to the tray (CloseRequested, prevent_close).
//
// Not ported, and why: WindowStrip (every state of Quack's main window draws the top bar) and
// WindowEdges (the top resize edge Quackify draws because its Cargo feature "unstable" removes
// Tauri's own; Quack does not use it, so Tauri's native top strip is there, tauri-runtime-wry
// undecorated_resizing.rs). The labels go through Quack's i18n keys (winMinimize...), not
// Quackify's English keys.
import { h } from "./common.js";
import { t } from "./i18n.js";

const win = window.__TAURI__.window.getCurrentWindow();
const SVG = "http://www.w3.org/2000/svg";

/** An SVG element with its attributes and children (h() makes HTML elements only) */
export function s(tag, attrs, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

const icon = (attrs, ...children) => s("svg", { width: "12", height: "12", viewBox: "0 0 12 12", "aria-hidden": "true", ...attrs }, ...children);
const minimizeIcon = () => icon({}, s("path", { d: "M2 6h8", stroke: "currentColor", "stroke-width": "1.4" }));
const maximizeIcon = () => icon({}, s("rect", { x: "2", y: "2", width: "8", height: "8", rx: "2.2", fill: "none", stroke: "currentColor", "stroke-width": "1.3" }));
const restoreIcon = () => icon({ fill: "none", stroke: "currentColor", "stroke-width": "1.2" },
  s("rect", { x: "1.8", y: "3.8", width: "6.4", height: "6.4", rx: "1.8" }),
  s("path", { d: "M4 1.8h4.2a1.8 1.8 0 0 1 1.8 1.8V8" }));
const closeIcon = () => icon({}, s("path", { d: "M3 3l6 6M9 3l-6 6", stroke: "currentColor", "stroke-width": "1.4" }));

// ---- The window's state: one store and one Resized listener for every set of buttons ----

let windowState = { max: false, full: false };
const stateListeners = new Set();
let listening = false;
let reads = 0;

/**
 * Reads whether the window is maximised or fullscreen, on every resize (a maximise is one). A
 * drag-resize sends a stream of these, and their answers can come back out of order: only the
 * newest read counts, so an older one never puts back a state already gone.
 */
function readWindowState() {
  const mine = ++reads;
  Promise.all([win.isMaximized(), win.isFullscreen()]).then(
    ([max, full]) => {
      if (mine !== reads || (max === windowState.max && full === windowState.full)) return;
      windowState = { max, full };
      stateListeners.forEach((f) => f());
    },
    () => {},
  );
}

function onWindowState(f) {
  stateListeners.add(f);
  if (!listening) {
    listening = true;
    win.onResized(readWindowState);
    readWindowState();
  }
}

// ---- The buttons ----

const relabels = new Set();

/** The labels in the current language and the maximise icon for the window's state, on every set */
export function relabelWindowControls() {
  relabels.forEach((f) => f());
}

/**
 * Minimise, maximise (restore when maximised) and close, in place of Windows' own. The gaps
 * between the buttons drag the window, as on Windows' own title bar; the buttons don't.
 */
export function windowControls() {
  const min = h("button", { class: "kit-icon-btn", onclick: () => win.minimize() }, minimizeIcon());
  const max = h("button", { class: "kit-icon-btn", onclick: () => win.toggleMaximize() });
  const close = h("button", { class: "kit-icon-btn close", onclick: () => win.close() }, closeIcon());
  // Written only when the text changed: renderNav calls this on every hub poll, and a rewrite
  // could reset a tooltip being shown
  const label = (button, text) => {
    if (button.title === text) return;
    button.setAttribute("aria-label", text);
    button.title = text;
  };
  const relabel = () => {
    label(min, t("winMinimize"));
    label(max, windowState.max ? t("winRestore") : t("winMaximize"));
    label(close, t("winClose"));
    const state = windowState.max ? "restore" : "maximize";
    if (max.dataset.state !== state) {
      max.dataset.state = state;
      max.replaceChildren(windowState.max ? restoreIcon() : maximizeIcon());
    }
  };
  relabel();
  relabels.add(relabel);
  onWindowState(relabel);
  return h("div", { class: "window-controls", "data-tauri-drag-region": "" }, min, max, close);
}

// ---- Full-window overlays: they cover the bar, so the layer draws the buttons and the drag
// area above them while one is open ----

/**
 * Once per window, after the top bar has its buttons. Quackify's WindowLayer with its
 * useWindowModal: Quack's overlays are plain DOM, so the layer counts them itself, every
 * `body > .overlay` (the four dialogs of main.js), instead of each one registering. While one is
 * open, a drag area lies over the bar that holds the window buttons and a second set of buttons
 * exactly over the first, above every overlay. The bar is the outermost run of
 * data-tauri-drag-region elements around the page's .window-controls.
 */
export function windowLayer() {
  const drag = h("div", { class: "window-layer-drag", "data-tauri-drag-region": "" });
  const controls = h("div", { class: "window-layer-controls" }, windowControls());
  const layer = h("div", { class: "window-layer hidden" }, drag, controls);
  document.body.append(layer);
  const measure = () => {
    const own = [...document.querySelectorAll(".window-controls")].find((el) => !el.closest(".window-layer"));
    if (!own) return layer.classList.add("hidden");
    let bar = own;
    for (let el = own.parentElement; el?.hasAttribute("data-tauri-drag-region"); el = el.parentElement) bar = el;
    const b = bar.getBoundingClientRect();
    const c = own.getBoundingClientRect();
    Object.assign(drag.style, { left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` });
    Object.assign(controls.style, { left: `${c.left}px`, top: `${c.top}px` });
  };
  let wasOpen = null;
  const update = () => {
    const open = !!document.querySelector("body > .overlay");
    if (open === wasOpen) return;
    wasOpen = open;
    layer.classList.toggle("hidden", !open);
    // The covered buttons leave the tab order while their copies are shown: each window button
    // is reached once by Tab, with a dialog open or not
    const own = [...document.querySelectorAll(".window-controls")].find((el) => !el.closest(".window-layer"));
    if (own && own.inert !== open) own.inert = open;
    if (open) measure();
  };
  new MutationObserver(update).observe(document.body, { childList: true });
  addEventListener("resize", () => !layer.classList.contains("hidden") && measure());
  update();
}
