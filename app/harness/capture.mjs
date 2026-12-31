// Captures the app's UI in a headless Edge of its own (its own temporary profile, driven over
// CDP from this process: no window, no focus taken, no global mouse or keyboard). Each shot
// opens the page served by serve.mjs in a given state and size, waits for it to settle, saves a
// PNG, and lists every console error, uncaught exception and unanswered stub call.
//
//   node app/harness/capture.mjs --out <dir> [--ui <dir>] [--only <name,name>] [--prefix <p>]
//
// Edge runs with --disable-gpu, as the app's WebView2 does (tauri.conf.json).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "./serve.mjs";

const EDGE = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].find((p) => fs.existsSync(p));
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

/** The window's own size (tauri.conf.json: 1120 x 740) and a big screen */
const WINDOW = { width: 1120, height: 740 };
const BIG = { width: 1920, height: 1080 };
const HUGE = { width: 2560, height: 1440 };
const SMALL = { width: 820, height: 560 };
const WAIT_LOG = "document.querySelectorAll('#log .ln, #recent .recent-line').length > 5";

/** name, page and query, size, what to wait for, and what to do once it is there */
export const SHOTS = [
  { name: "overview", query: "", size: WINDOW, ready: "document.querySelector('#recent .recent-line')",
    check: `(() => {
      const picker = document.querySelector('.project-picker');
      const arrow = picker.querySelector('.i-chevron-down');
      const center = ({ y, height }) => y + height / 2;
      return document.querySelector('.main').dataset.view === 'overview' && !document.querySelector('#side').getClientRects().length
        && !!arrow && getComputedStyle(arrow).maskImage !== 'none'
        && center(arrow.getBoundingClientRect()) === center(picker.querySelector('.i-folder').getBoundingClientRect());
    })()` },
  { name: "overview-conflicts", query: "lang=pt&flavor=dev", size: SMALL, ready: WAIT_LOG,
    then: "document.querySelector('.activity-options button:last-child').click()", settle: "document.querySelector('.mrow.waiting')",
    check: "document.querySelectorAll('.mrow').length === 1 && document.querySelectorAll('.mrow.waiting').length === 1" },
  { name: "projects-switch", query: "", size: WINDOW, ready: WAIT_LOG,
    then: "document.querySelector('.project-picker').click(); document.querySelectorAll('#side .game')[1].click()",
    settle: "document.querySelector('.head h1')?.textContent === 'PA'", check: "document.querySelector('.main').dataset.view === 'overview'" },
  { name: "official", query: "update=1.0.41", size: WINDOW, ready: WAIT_LOG },
  // Dev: the tag beside the lockup, and not on the update notice's .pill.brand (another .brand)
  { name: "dev", query: "flavor=dev&update=1.0.41", size: WINDOW, ready: WAIT_LOG,
    check: "getComputedStyle(document.querySelector('.topbar .brand'), '::after').content === '\"Dev\"' && document.querySelectorAll('.pill.brand').length > 0 && [...document.querySelectorAll('.pill.brand')].every((p) => getComputedStyle(p, '::after').content === 'none')" },
  { name: "official-1920", query: "update=1.0.41", size: BIG, ready: WAIT_LOG },
  { name: "official-2560", query: "update=1.0.41", size: HUGE, ready: WAIT_LOG },
  { name: "official-820", query: "update=1.0.41", size: SMALL, ready: WAIT_LOG },
  { name: "official-pt-820", query: "lang=pt&update=1.0.41&rule=1", size: SMALL, ready: WAIT_LOG },
  // A view full of shared controls, on a big screen: the controls grow with the window too
  { name: "settings-1920", query: "view=settings", size: BIG, ready: "document.querySelectorAll('.card').length > 5" },
  { name: "notices", query: "rule=1&hubOld=1", size: WINDOW, ready: WAIT_LOG },
  { name: "playtest", query: "view=playtest", size: WINDOW, ready: WAIT_LOG },
  // The log's Live pill only with a daemon (the owner's call, 04/12/26): Anime Astral Copy has a
  // session, Quack Lab none ("No daemon running" in the head); one log card read in each
  { name: "b-output-daemon", query: "view=output&place=122779716334700", size: WINDOW, ready: WAIT_LOG,
    check: "document.querySelectorAll('.log-panel').length === 1 && [...document.querySelectorAll('.log-panel .pill.live')].filter((n) => n.getClientRects().length).length === 1" },
  { name: "b-output-no-daemon", query: "view=output&place=98112345678901", size: WINDOW, ready: "document.querySelector('.head h1')?.textContent === 'Quack Lab' && document.querySelector('.log-panel')",
    check: "document.querySelectorAll('.log-panel').length === 1 && document.querySelectorAll('#logLive').length === 1 && [...document.querySelectorAll('.log-panel .pill.live')].filter((n) => n.getClientRects().length).length === 0 && document.querySelector('.head-status').textContent.includes('No daemon running')" },
  { name: "merges", query: "view=merges", size: WINDOW, ready: "document.querySelectorAll('.mrow').length > 2", c1: [1, "merges", "s.c1.fits"] },
  { name: "conflict", query: "view=merges", size: WINDOW, ready: "document.querySelectorAll('.mrow').length > 2", then: "document.querySelector('.mrow .pill.warn').click()", settle: "document.querySelector('.diff')", c1: [3, "conflict", "true"] },
  // A write changes the example data: resolving the conflict clears the tab's count and its row
  { name: "resolved", query: "view=merges", size: WINDOW, ready: "document.querySelectorAll('.mrow').length > 2",
    then: "document.querySelector('.mrow .pill.warn').click(); new Promise((r) => { const t = setInterval(() => { const b = [...document.querySelectorAll('.actions .btn')].find((x) => x.textContent === 'Keep'); if (b) { clearInterval(t); b.click(); r(); } }, 50); })",
    settle: "document.getElementById('mergeBadge').classList.contains('hidden') && !document.querySelector('.mrow .pill.warn') && document.querySelectorAll('.mrow').length > 2" },
  { name: "analysis", query: "view=analysis", size: WINDOW, ready: "document.querySelectorAll('.frow').length > 1", c1: [1, "analysis", "true"] },
  // A production error's second line (Observability phase 2): one row of each shape, in English
  // and Portuguese. Four lines under five rows (an older hub's error has none), each on a line of
  // its own below the message (the row with no count too), the session id shortened with the
  // whole one in its title, and no "undefined"
  ...[["errors-examples", ""], ["errors-examples-pt", "&lang=pt"]].map(([name, lang]) => ({
    name, query: `view=analysis&errors=examples${lang}`, size: WINDOW,
    ready: "document.querySelectorAll('.apanel')[1]?.querySelectorAll('.frow').length === 5",
    then: "document.getElementById('atab-errors').click()",
    check: `(() => { const p = document.querySelectorAll('.apanel')[1]; const subs = [...p.querySelectorAll('.frow .fsub')];
      const sid = p.querySelector('.fsub .sid');
      return subs.length === 4 && !/undefined|NaN/.test(p.textContent)
        && subs.every((s) => s.getBoundingClientRect().top >= s.closest('.frow').querySelector('.msg').getBoundingClientRect().bottom - 1)
        && sid?.textContent === '3f9c2a1e' && sid.title === '3f9c2a1e-7b44-4d2a-9c1e-5a0b6d2e8f17'
        && [...p.querySelectorAll('.frow')].filter((r) => !r.querySelector('.fsub')).length === 1; })()` })),
  // A click on the shortened session id copies the whole one and says so
  { name: "errors-examples-copy", query: "view=analysis&errors=examples", size: WINDOW,
    ready: "document.querySelectorAll('.apanel')[1]?.querySelectorAll('.frow').length === 5",
    then: "window.__copied = []; const w = navigator.clipboard.writeText.bind(navigator.clipboard); navigator.clipboard.writeText = (s) => { window.__copied.push(s); return w(s).catch(() => {}); }; document.getElementById('atab-errors').click(); document.querySelector('.fsub .sid').click()",
    settle: "document.querySelector('.toast')",
    check: "window.__copied.length === 1 && window.__copied[0] === '3f9c2a1e-7b44-4d2a-9c1e-5a0b6d2e8f17' && document.querySelector('.toast').textContent.includes('Session id copied')" },
  // Linked games (Spec section 3): Anime Astral Copy shows the official game's errors too. Two
  // tabs over the list (the copy's own first, lit), the linked game under the field; a click on
  // its tab shows its two errors, and a game linked from the field gets its tab
  { name: "errors-linked", query: "view=analysis&linked=1", size: WINDOW,
    ready: "document.querySelectorAll('.etabs .etab').length === 2 && document.querySelectorAll('.apanel')[1]?.querySelectorAll('.frow').length === 1",
    then: "document.getElementById('atab-errors').click()",
    check: "(() => { const tabs = [...document.querySelectorAll('.etabs .etab')]; return tabs[0].classList.contains('on') && tabs[0].textContent.startsWith('Anime Astral Copy') && tabs[1].textContent === 'Anime Astral2' && document.querySelectorAll('.elink-game').length === 1; })()" },
  { name: "errors-linked-tab", query: "view=analysis&linked=1", size: WINDOW,
    ready: "document.querySelectorAll('.etabs .etab').length === 2",
    then: "document.querySelectorAll('.etabs .etab')[1].click()",
    // The settle scrolls the card in once it is there (the shot is taken after the settle, the check after the shot)
    settle: "(() => { const ok = document.querySelectorAll('.etabs .etab')[1].classList.contains('on') && document.querySelectorAll('.apanel')[1].querySelectorAll('.frow').length === 2; if (ok) document.getElementById('atab-errors').click(); return ok; })()",
    check: "(() => { const p = document.querySelectorAll('.apanel')[1]; return p.textContent.includes('GachaController:97') && !p.textContent.includes(\"index nil with 'Inventory'\"); })()" },
  { name: "errors-linked-add-pt-820", query: "view=analysis&lang=pt", size: SMALL,
    ready: "document.querySelector('.elink input') && document.querySelectorAll('.etabs .etab').length === 0",
    then: "const i = document.querySelector('.elink input'); i.value = 'https://www.roblox.com/games/138530444532741/PA'; document.querySelector('.elink .btn').click()",
    settle: "(() => { const ok = document.querySelectorAll('.etabs .etab').length === 2 && document.querySelectorAll('.elink-game').length === 1; if (ok) document.getElementById('atab-errors').click(); return ok; })()",
    check: "(() => { return document.querySelector('.elink .label').textContent === 'Ver erros também de' && document.querySelector('.elink input').value === ''; })()" },
  // Quack Test's two settings, in a game's Analysis tab (its own value off) and in Settings
  { name: "quacktest-game", query: "view=analysis", size: WINDOW, ready: "document.querySelectorAll('.frow').length > 1",
    then: "document.getElementById('atab-auto').click(); document.querySelector('.view.analysis').scrollTop = 1e6",
    check: "[...document.querySelectorAll('.field')].filter((f) => f.textContent.includes('Quack Test')).length === 2" },
  { name: "quacktest-game-pt-820", query: "view=analysis&lang=pt", size: SMALL, ready: "document.querySelectorAll('.frow').length > 1",
    then: "document.getElementById('atab-auto').click(); document.querySelector('.view.analysis').scrollTop = 1e6" },
  { name: "quacktest-settings", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.card').length > 5",
    then: "[...document.querySelectorAll('.card')].find((c) => c.textContent.includes('Quack Test')).scrollIntoView({ block: 'end' })",
    check: "[...document.querySelectorAll('.field')].filter((f) => f.textContent.includes('Quack Test')).length === 2" },
  { name: "queue", query: "view=queue", size: WINDOW, ready: "document.querySelectorAll('.queue .qcard').length > 3", check: stageCheck(5, 6, 6) },
  { name: "folder", query: "view=folder", size: WINDOW, ready: "document.querySelector('.place')", check: stageCheck(1, 0, 0) },
  { name: "settings", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.card').length > 5" },
  // Cloud writes (Settings): the default per kind of write, the games with their own choices, the writes run with no Accept
  { name: "cloud-writes", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.cp-defaults .cp-row').length > 5",
    then: "document.getElementById('set-cloudWrites').scrollIntoView({ block: 'start' })",
    check: "document.querySelectorAll('.cp-defaults select').length === 11 && document.querySelectorAll('.cp-game').length === 2 && [...document.querySelectorAll('.cp-defaults .cp-row')].pop().querySelectorAll('option').length === 2" },
  // A redraw of Settings (here the Notify switch) keeps the game typed in and the policy not saved yet
  { name: "settings-drafts-kept", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.cp-defaults .cp-row').length > 5 && document.querySelector('.set-form')",
    then: "(() => { const type = (el, v) => { el.value = v; el.dispatchEvent(new Event('input')); }; const [id, name] = document.querySelectorAll('.set-form .set-pair input'); type(id, '4242'); type(name, 'My game'); const pick = document.querySelector('.cp-defaults select'); pick.value = 'deny'; pick.dispatchEvent(new Event('change')); window.__form = document.querySelector('.set-form'); window.__TAURI__.core.invoke('set_settings', { notify: false }); })()",
    settle: "document.querySelector('.set-form') && document.querySelector('.set-form') !== window.__form && document.querySelectorAll('.cp-defaults .cp-row').length > 5",
    check: "[...document.querySelectorAll('.set-form .set-pair input')].map((i) => i.value).join() === '4242,My game' && document.querySelector('.cp-defaults select').value === 'deny'" },
  { name: "cloud-writes-pt", query: "view=settings&lang=pt", size: WINDOW, ready: "document.querySelectorAll('.cp-defaults .cp-row').length > 5",
    then: "document.getElementById('set-cloudWrites').scrollIntoView({ block: 'start' })" },
  { name: "cloud-writes-game-pt", query: "view=settings&lang=pt", size: WINDOW, ready: "document.querySelectorAll('.cp-game').length === 2",
    then: "document.querySelector('.cp-game').open = true; document.querySelector('.cp-games-head').scrollIntoView({ block: 'start' })",
    check: "document.querySelectorAll('.cp-game')[0].querySelectorAll('.cp-own').length === 2 && document.querySelectorAll('.cp-game')[0].querySelector('select option').textContent.startsWith('Padrão')" },
  { name: "cloud-writes-end-pt", query: "view=settings&lang=pt", size: WINDOW, ready: "document.querySelectorAll('.cp-game').length === 2",
    then: "document.querySelector('#set-cloudWrites .cp-write') && (document.querySelector('#set-cloudWrites .cp-write').open = true); document.getElementById('set-cloudWrites').scrollIntoView({ block: 'end' })",
    check: "document.querySelectorAll('#set-cloudWrites .cp-write').length === 2" },
  { name: "offline", query: "offline=1", size: WINDOW, ready: "document.querySelector('.offline')" },
  { name: "menu", query: "", size: WINDOW, ready: WAIT_LOG, then: "document.querySelector('#openCode .more').click()", settle: "document.querySelector('.menu')" },
  { name: "banners", query: "paused=1&aiChoose=1&refused=1", size: WINDOW, ready: "document.querySelectorAll('.top > .card').length === 2" },
  { name: "no-session", query: "place=98112345678901", size: WINDOW, ready: "document.querySelector('.head h1')?.textContent === 'Quack Lab'" },
  { name: "no-games", query: "noGames=1", size: WINDOW, ready: "document.querySelector('.connect .btn')" },
  // The connect checklist (Spec "App: primeira abertura...", section 2; app/ui/connect.js): a
  // fresh install (no plugin, no Studio), a Studio of an unregistered place still on the old
  // plugin (the reopen step amber, the button adds that place), and the same Studio reopened
  ...[["connect-fresh", "noGames=1&plugin=none", "", WINDOW], ["connect-reopen", "noGames=1&studio=old", "plugin,studio", WINDOW],
    ["connect-current", "noGames=1&studio=current", "plugin,studio,reopen", WINDOW], ["connect-reopen-pt-820", "noGames=1&studio=old&lang=pt", "plugin,studio", SMALL]].map(([name, query, done, size]) => ({
    name, query, size, ready: "document.querySelectorAll('.connect .ck-step').length === 4",
    check: `(() => { const steps = [...document.querySelectorAll('.connect .ck-step')]; const done = steps.filter((s) => s.classList.contains('done')).map((s) => s.dataset.step).join(',');
      const hot = steps.filter((s) => s.classList.contains('hot')).map((s) => s.dataset.step).join(',');
      const button = document.querySelector('.connect .btn.yellow').textContent;
      return done === '${done}' && hot === ('${name}'.startsWith('connect-reopen') ? 'reopen' : '')
        && (/studio=/.test('${query}') ? button.includes('Tower Tycoon') : /Add folder/.test(button))
        && document.querySelector('#pluginReopen').classList.contains('hidden'); })()` })),
  // Just installed with no Studio seen (settings pluginChanged): the reopen step amber with its
  // "if a place was already open" text, in English and Portuguese
  ...[["connect-fresh-install", "noGames=1&freshPlugin=1", WINDOW, "already open in Studio"], ["connect-fresh-install-pt-820", "noGames=1&freshPlugin=1&lang=pt", SMALL, "estava aberto no Studio"]].map(([name, query, size, text]) => ({
    name, query, size, ready: "document.querySelectorAll('.connect .ck-step').length === 4",
    check: `(() => { const steps = [...document.querySelectorAll('.connect .ck-step')];
      const done = steps.filter((s) => s.classList.contains('done')).map((s) => s.dataset.step).join(',');
      const hot = steps.filter((s) => s.classList.contains('hot')).map((s) => s.dataset.step).join(',');
      return done === 'plugin' && hot === 'reopen' && document.querySelector('.connect .ck-step.hot .ck-how').textContent.includes('${text}')
        && document.querySelector('#pluginReopen').classList.contains('hidden'); })()` })),
  // The same over a registered game with no Studio connected: the notice asks; with the example
  // Studio connected on the installed plugin it does not, and the app clears the setting
  ...[["reopen-fresh", "freshPlugin=1&noStudio=1", "just installed"], ["reopen-fresh-pt", "freshPlugin=1&noStudio=1&lang=pt", "acabou de ser instalado"]].map(([name, query, text]) => ({
    name, query, size: WINDOW, ready: WAIT_LOG,
    check: `!document.querySelector('#pluginReopen').classList.contains('hidden') && document.querySelector('#pluginReopen').textContent.includes('${text}')` })),
  { name: "reopen-fresh-loaded", query: "freshPlugin=1", size: WINDOW, ready: WAIT_LOG,
    check: "document.querySelector('#pluginReopen').classList.contains('hidden') && window.__harness.calls.filter((c) => c.command === 'set_settings' && c.args.pluginLoaded === true).length === 1" },
  // The reopen notice: shown while the connected Studio runs an older plugin (or one too old to
  // say it), naming the place; hidden with the installed one
  { name: "reopen-notice", query: "oldPlugin=1", size: WINDOW, ready: WAIT_LOG,
    check: "!document.querySelector('#pluginReopen').classList.contains('hidden') && document.querySelector('#pluginReopen').textContent.includes('Anime Astral Copy')" },
  { name: "reopen-notice-nostamp", query: "noStamp=1&lang=pt", size: WINDOW, ready: WAIT_LOG,
    check: "!document.querySelector('#pluginReopen').classList.contains('hidden') && document.querySelector('#pluginReopen').textContent.includes('Reabre o place')" },
  { name: "reopen-notice-current", query: "", size: WINDOW, ready: WAIT_LOG,
    check: "document.querySelector('#pluginReopen').classList.contains('hidden')" },
  { name: "approval", query: "approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')" },
  // Shown without the focus: body.idle pauses every animation, and a dialog must still be visible
  { name: "approval-unfocused", query: "approval=1&unfocused=1", size: WINDOW, ready: "document.body.classList.contains('idle') && document.querySelector('#approval textarea')",
    check: "[...document.querySelectorAll('#approval, #approval *')].every((n) => getComputedStyle(n).opacity === '1')" },
  // Refusing closes the popup, and the next state does not bring it back
  { name: "approval-answered", query: "approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')",
    then: "document.querySelector('#approval .btn.yellow').click(); new Promise((r) => setTimeout(r, 600))", settle: "!document.querySelector('#approval') && document.querySelector('.toast')" },
  { name: "choice-folder", query: "choice=folder&unfocused=1", size: WINDOW, ready: "document.querySelector('#choice .parties')",
    check: "[...document.querySelectorAll('#choice, #choice *')].every((n) => getComputedStyle(n).opacity === '1')" },
  { name: "choice-setup", query: "choice=setup", size: WINDOW, ready: "document.querySelector('#choice .setup-option')" },
  { name: "connect-ai", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.card').length > 5",
    then: "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Connect to AI').click()", settle: "document.querySelectorAll('#aiConnect .ai-option').length > 2" },
  // Every shared control (app/ui/controls.css) in its states, at the window's width (taller, so all of it shows; 1rem is still 14.4 px) and on a big screen
  { name: "controls", page: "__harness/controls.html", query: "", size: { width: 1120, height: 1400 }, ready: "document.readyState === 'complete' && document.fonts.status === 'loaded'" },
  { name: "controls-1920", page: "__harness/controls.html", query: "", size: { width: 1920, height: 1300 }, ready: "document.readyState === 'complete' && document.fonts.status === 'loaded'" },
  { name: "tray", page: "tray.html", query: "", size: { width: 320, height: 400 }, ready: "document.querySelectorAll('#list .game').length > 1", background: { r: 32, g: 36, b: 44, a: 1 } },
  // The Queue in each state (stub.js &queue=), at the three sizes, Dev and Portuguese, and its two danger buttons driven
  { name: "queue-busy", query: "view=queue&queue=busy", size: WINDOW, ready: "document.querySelector('.queue .qalert, .queue .qlock') && document.querySelectorAll('.queue .qrow').length > 6", check: stageCheck(5, 6, 6) },
  { name: "queue-busy-820", query: "view=queue&queue=busy", size: SMALL, ready: "document.querySelectorAll('.queue .qrow').length > 6", check: stageCheck(5, 6, 3) },
  { name: "queue-busy-1920", query: "view=queue&queue=busy", size: BIG, ready: "document.querySelectorAll('.queue .qrow').length > 6", check: stageCheck(5, 6, 6) },
  { name: "queue-820", query: "view=queue", size: SMALL, ready: "document.querySelector('.queue .qlock')", check: stageCheck(5, 6, 3) },
  { name: "queue-1920", query: "view=queue", size: BIG, ready: "document.querySelector('.queue .qlock')", check: stageCheck(5, 6, 6) },
  { name: "queue-2560", query: "view=queue", size: HUGE, ready: "document.querySelector('.queue .qlock')", check: stageCheck(5, 6, 6) },
  { name: "queue-busy-pt-820", query: "lang=pt&view=queue&queue=busy", size: SMALL, ready: "document.querySelectorAll('.queue .qrow').length > 6", check: stageCheck(5, 6, 3, 1) },
  // While the first answer is out (stub.js &queueSlow=1 holds it 4 s): the view is there, empty, and unframed
  { name: "queue-loading", query: "view=queue&queueSlow=1", size: WINDOW, ready: "document.querySelector('#content > .queue') && document.querySelector('.head h1')",
    check: "!document.getElementById('content').classList.contains('kit-card') && document.querySelector('.queue').childElementCount === 0" },
  { name: "queue-dev", query: "flavor=dev&view=queue", size: WINDOW, ready: "document.querySelector('.queue .qlock')", check: stageCheck(5, 6, 6) },
  { name: "queue-pt", query: "lang=pt&view=queue&queue=busy", size: WINDOW, ready: "document.querySelectorAll('.queue .qrow').length > 6", check: stageCheck(5, 6, 6) },
  { name: "queue-stuck", query: "view=queue&queue=stuck", size: WINDOW, ready: "document.querySelector('.queue .qalert')", check: stageCheck(6, 6, 6) },
  { name: "queue-foreign-pt-820", query: "lang=pt&view=queue&queue=foreign", size: SMALL, ready: "document.querySelector('.queue .qalert')", check: stageCheck(6, 6, 3) },
  { name: "queue-empty", query: "view=queue&queue=empty", size: WINDOW, ready: "document.querySelector('.queue .qlock.free')", check: stageCheck(4, 6, 6) },
  { name: "queue-error", query: "view=queue&queueError=1", size: WINDOW, ready: "document.querySelector('.queue .qfail')", check: stageCheck(1, 0, 0) },
  // Free the lock: a first click arms it (red), a second frees Studio
  { name: "queue-release-armed", query: "view=queue", size: WINDOW, ready: "document.querySelector('.queue .qlock .btn')",
    then: "document.querySelector('.queue .qlock .btn').click()", settle: "document.querySelector('.queue .qlock .btn.armed')?.textContent === 'Free it?'" },
  { name: "queue-released", query: "view=queue", size: WINDOW, ready: "document.querySelector('.queue .qlock .btn')",
    then: "document.querySelector('.queue .qlock .btn').click(); new Promise((r) => setTimeout(() => { document.querySelector('.queue .qlock .btn').click(); r(); }, 150))",
    settle: "document.querySelector('.queue .qlock.free') && document.querySelector('.toast .toast-text')?.textContent === 'Lock freed'" },
  // Unstick: armed, then the play stops and the red block goes
  { name: "queue-unstick-armed", query: "view=queue&queue=stuck", size: WINDOW, ready: "document.querySelector('.queue .qalert .btn')",
    then: "document.querySelector('.queue .qalert .btn').click()", settle: "document.querySelector('.queue .qalert .btn.armed')?.textContent === 'Unstick it?'" },
  { name: "queue-unstuck", query: "view=queue&queue=stuck", size: WINDOW, ready: "document.querySelector('.queue .qalert .btn')",
    then: "document.querySelector('.queue .qalert .btn').click(); new Promise((r) => setTimeout(() => { document.querySelector('.queue .qalert .btn').click(); r(); }, 150))",
    settle: "!document.querySelector('.queue .qalert') && document.querySelector('.toast .toast-text')?.textContent.startsWith('Studio unstuck')" },
  // The Folder at the three sizes, Dev, Remove armed in Portuguese, removed, and a game with no folder
  { name: "folder-820", query: "view=folder", size: SMALL, ready: "document.querySelector('.folder .place')", check: stageCheck(1, 0, 0) },
  { name: "folder-1920", query: "view=folder", size: BIG, ready: "document.querySelector('.folder .place')", check: stageCheck(1, 0, 0) },
  { name: "folder-2560", query: "view=folder", size: HUGE, ready: "document.querySelector('.folder .place')", check: stageCheck(1, 0, 0) },
  { name: "folder-dev", query: "flavor=dev&view=folder", size: WINDOW, ready: "document.querySelector('.folder .place')", check: stageCheck(1, 0, 0) },
  { name: "folder-armed-pt-820", query: "lang=pt&view=folder", size: SMALL, ready: "document.querySelector('.folder .btn.danger')",
    then: "document.querySelector('.folder .btn.danger').click()", settle: "document.querySelector('.folder .btn.danger.armed') && !document.querySelector('.folder .note.bad').classList.contains('hidden') && document.querySelector('.folder .note.bad').getBoundingClientRect().bottom <= document.querySelector('.folder').getBoundingClientRect().bottom + 1",
    check: stageCheck(1, 0, 0) },
  { name: "folder-removed", query: "view=folder", size: WINDOW, ready: "document.querySelector('.folder .btn.danger')",
    then: "document.querySelector('.folder .btn.danger').click(); document.querySelector('.folder .btn.danger').click()",
    settle: "document.querySelector('.toast') && ![...document.querySelectorAll('.side .game b')].some((b) => b.textContent === 'Anime Astral Copy')" },
  // Rename on a game that is not the first: the field open, then saved with Enter, and the
  // sidebar, the header and the card show the new name while the other games keep theirs
  { name: "folder-rename", query: "view=folder&place=98112345678901", size: WINDOW, ready: "document.querySelector('.folder .place')",
    then: "[...document.querySelectorAll('.folder .field .btn')].find((b) => b.textContent === 'Rename').click()",
    settle: "document.activeElement === document.querySelector('.folder .field .field-input')" },
  { name: "folder-renamed", query: "view=folder&place=98112345678901", size: WINDOW, ready: "document.querySelector('.folder .place')",
    then: "[...document.querySelectorAll('.folder .field .btn')].find((b) => b.textContent === 'Rename').click(); const i = document.querySelector('.folder .field .field-input'); i.value = 'Strike Reborn'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))",
    settle: "document.querySelector('.head h1')?.textContent === 'Strike Reborn' && document.querySelector('.folder .place b')?.textContent === 'Strike Reborn'",
    check: "(() => { const names = [...document.querySelectorAll('.side .game b')].map((b) => b.textContent); return names.includes('Strike Reborn') && !names.includes('Quack Lab') && names.includes('Anime Astral Copy'); })()" },
  { name: "folder-rename-pt-820", query: "lang=pt&view=folder", size: SMALL, ready: "document.querySelector('.folder .place')",
    then: "[...document.querySelectorAll('.folder .field .btn')].find((b) => b.textContent === 'Renomear').click()",
    settle: "document.querySelector('.folder .field .field-input')", check: stageCheck(1, 0, 0) },
  { name: "folder-none", query: "view=folder&noFolder=1", size: WINDOW, ready: "document.querySelector('.folder > .empty')", check: stageCheck(1, 0, 0) },
  // The busy Queue scrolled to its end: Waiting, Recent and Today
  // Scrolled, then past two polls (each 1.5 s redraws the cards): the scroll stays where it was
  { name: "queue-busy-end", query: "view=queue&queue=busy", size: WINDOW, ready: "document.querySelectorAll('.queue .qrow').length > 6",
    then: "const v = document.querySelector('.queue'); v.scrollTop = 1e6; window.__qTop = v.scrollTop; window.__qAt = Date.now()",
    settle: "window.__qTop > 0 && Date.now() - window.__qAt > 3200", check: "Math.abs(document.querySelector('.queue').scrollTop - window.__qTop) < 2" },
  // Today in Portuguese at the window's size (the narrowest six tiles, the longest labels), the
  // hour-long wait of the busy example in its last tile
  { name: "queue-busy-end-pt", query: "lang=pt&view=queue&queue=busy", size: WINDOW, ready: "document.querySelectorAll('.queue .qrow').length > 6",
    then: "document.querySelector('.queue').scrollTop = 1e6", settle: "document.querySelector('.queue').scrollTop > 0", check: stageCheck(5, 6, 6) },
  { name: "queue-busy-end-820", query: "view=queue&queue=busy", size: SMALL, ready: "document.querySelectorAll('.queue .qrow').length > 6",
    then: "document.querySelector('.queue').scrollTop = 1e6", settle: "document.querySelector('.queue').scrollTop > 0" },
  { name: "queue-busy-end-1920", query: "view=queue&queue=busy", size: BIG, ready: "document.querySelectorAll('.queue .qrow').length > 6",
    then: "document.querySelector('.queue').scrollTop = 1e6", settle: "document.querySelector('.queue').scrollTop > 0" },
  ...G1_SHOTS(),
  // The first-run tour (onboarding.js): its five steps, English at the window's size, Portuguese at the smallest
  { name: "onboarding-1", query: "onboarding=1", size: WINDOW, ready: "document.querySelector('#onboarding .dialog')" },
  { name: "onboarding-2", query: "onboarding=1", size: WINDOW, ready: "document.querySelector('#onboarding .dialog')", then: "(async () => { for (let i = 0; i < 1; i++) { document.querySelector('#onboarding .btn.yellow').click(); await new Promise((r) => setTimeout(r, 60)); } })()", settle: "document.querySelectorAll('#onboarding .ob-dots span')[1]?.classList.contains('on')" },
  { name: "onboarding-3", query: "onboarding=1", size: WINDOW, ready: "document.querySelector('#onboarding .dialog')", then: "(async () => { for (let i = 0; i < 2; i++) { document.querySelector('#onboarding .btn.yellow').click(); await new Promise((r) => setTimeout(r, 60)); } })()", settle: "document.querySelectorAll('#onboarding .ob-dots span')[2]?.classList.contains('on')" },
  { name: "onboarding-4", query: "onboarding=1", size: WINDOW, ready: "document.querySelector('#onboarding .dialog')", then: "(async () => { for (let i = 0; i < 3; i++) { document.querySelector('#onboarding .btn.yellow').click(); await new Promise((r) => setTimeout(r, 60)); } })()", settle: "document.querySelectorAll('#onboarding .ob-dots span')[3]?.classList.contains('on')" },
  { name: "onboarding-5", query: "onboarding=1", size: WINDOW, ready: "document.querySelector('#onboarding .dialog')", then: "(async () => { for (let i = 0; i < 4; i++) { document.querySelector('#onboarding .btn.yellow').click(); await new Promise((r) => setTimeout(r, 60)); } })()", settle: "document.querySelectorAll('#onboarding .ob-dots span')[4]?.classList.contains('on')" },
  { name: "onboarding-pt-820-1", query: "onboarding=1&lang=pt", size: SMALL, ready: "document.querySelector('#onboarding .dialog')", then: "document.querySelectorAll('#onboarding .kit-seg button')[1]?.click(); new Promise((r) => setTimeout(r, 300)).then(() => (async () => { for (let i = 0; i < 0; i++) { document.querySelector('#onboarding .btn.yellow').click(); await new Promise((r) => setTimeout(r, 60)); } })())", settle: "document.documentElement.lang === 'pt-BR' && document.querySelectorAll('#onboarding .ob-dots span')[0]?.classList.contains('on')" },
  { name: "onboarding-pt-820-4", query: "onboarding=1&lang=pt", size: SMALL, ready: "document.querySelector('#onboarding .dialog')", then: "document.querySelectorAll('#onboarding .kit-seg button')[1]?.click(); new Promise((r) => setTimeout(r, 300)).then(() => (async () => { for (let i = 0; i < 3; i++) { document.querySelector('#onboarding .btn.yellow').click(); await new Promise((r) => setTimeout(r, 60)); } })())", settle: "document.documentElement.lang === 'pt-BR' && document.querySelectorAll('#onboarding .ob-dots span')[3]?.classList.contains('on')" },
  { name: "onboarding-pt-820-5", query: "onboarding=1&lang=pt", size: SMALL, ready: "document.querySelector('#onboarding .dialog')", then: "document.querySelectorAll('#onboarding .kit-seg button')[1]?.click(); new Promise((r) => setTimeout(r, 300)).then(() => (async () => { for (let i = 0; i < 4; i++) { document.querySelector('#onboarding .btn.yellow').click(); await new Promise((r) => setTimeout(r, 60)); } })())", settle: "document.documentElement.lang === 'pt-BR' && document.querySelectorAll('#onboarding .ob-dots span')[4]?.classList.contains('on')" },
  // Skipped: the tour goes and the empty home shows
  { name: "onboarding-skipped", query: "onboarding=1", size: WINDOW, ready: "document.querySelector('#onboarding .dialog')", then: "document.querySelector('#onboarding .btn.ghost').click()", settle: "!document.querySelector('#onboarding') && document.querySelector('.connect .btn')" },
];

/**
 * The Queue and the Folder in the new layout (04/12/26): straight on the stage, out of the
 * #content frame, each block a loose .kit-card lined up with the game's numbers above, no card
 * inside a card, no horizontal scroll, and a name or hint cut short keeps its tooltip. `cards` is
 * how many loose cards the view shows, `tiles` and `cols` Today's tiles and their columns (0 for
 * none), `minCut` how many names or hints at least are cut short (so the tooltip check reads some:
 * on a page with Today, the rows it reads must exist too). A declaration, so the shots above can use it before the consts below exist. A failed
 * check logs what it read as a console error, which the run lists
 */
function stageCheck(cards, tiles = 0, cols = 0, minCut = 0) {
  return `(() => {
    const view = document.querySelector('#content > .view');
    const nums = document.querySelector('.nums')?.getBoundingClientRect();
    // Wide enough, and tall enough where a line may wrap (a big number's glyphs pass its line
    // box by design: line-height 1, as the game's numbers)
    const wide = (n) => n.scrollWidth <= n.clientWidth + 1;
    const fits = (n) => wide(n) && n.scrollHeight <= n.clientHeight + 1;
    const loose = view ? [...view.children].filter((n) => n.classList.contains('kit-card')) : [];
    const tileList = [...document.querySelectorAll('.queue .qstats > .kit-stat')];
    const cut = [...document.querySelectorAll('.queue .qmain b, .queue .qmain .hint')].filter((n) => n.getClientRects().length && n.scrollWidth > n.clientWidth + 1);
    const g = {
      framed: document.getElementById('content').classList.contains('kit-card'),
      nested: document.querySelectorAll('#main .kit-card .kit-card').length,
      oldCards: view ? view.querySelectorAll('.card, .stat, .stats').length : -1,
      children: view ? view.childElementCount : 0,
      cards: loose.length,
      edges: loose.map((c) => { const r = c.getBoundingClientRect(); return [Math.round(r.left - (nums?.left ?? 0)), Math.round(r.right - (nums?.right ?? 0))]; }),
      hscroll: !view || view.scrollWidth > view.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth,
      tiles: tileList.length,
      cols: new Set(tileList.map((t) => Math.round(t.getBoundingClientRect().left))).size,
      tilesFit: tileList.every((t) => wide(t.querySelector('.kit-stat-value')) && fits(t.querySelector('.kit-stat-label'))),
      mains: document.querySelectorAll('.queue .qmain').length,
      cut: cut.length,
      cutTitled: cut.every((n) => !!n.title),
      bigLines: [...document.querySelectorAll('.queue .qlock .qmain b, .folder .place b')].every(fits),
      widths: view ? [view.scrollWidth, view.clientWidth, document.documentElement.scrollWidth, innerWidth] : null,
      misfit: [...document.querySelectorAll('.queue .qstats .kit-stat-label, .queue .qlock .qmain b, .folder .place b')].filter((n) => !fits(n)).map((n) => [n.className || n.tagName, n.scrollWidth, n.clientWidth, n.scrollHeight, n.clientHeight]),
    };
    const ok = !g.framed && g.nested === 0 && g.oldCards === 0 && g.cards === ${cards} && g.children === ${cards} && !!nums && g.edges.every(([l, r]) => Math.abs(l) <= 1 && Math.abs(r) <= 1)
      && !g.hscroll && g.tiles === ${tiles} && g.cols === ${cols} && g.tilesFit && g.cutTitled && g.bigLines
      && (${tiles} === 0 || g.mains > 0) && g.cut >= ${minCut};
    window.__stage = g;
    if (!ok || window.__stageDump) console.error('stage', JSON.stringify(g));
    return ok;
  })()`;
}

// Dialogs, menu, toast and tray (the dialogs group): every dialog at the three sizes, with and
// without the focus, and the flows driven by their own buttons, checked by the command they call
// (stub.js records them in __harness.calls)
{
  const called = (command, test = "true") => `window.__harness.calls.some((c) => c.command === '${command}' && (${test}))`;
  const posted = (path, test = "true") => called("hub_post", `c.args.path === '${path}' && (${test.replace(/\bbody\b/g, "c.args.body")})`);
  // Nothing in the dialog faded (a disabled button is dimmed on purpose), and no entrance left running
  const shown = (id) => `[...document.querySelectorAll('#${id}, #${id} *:not(:disabled)')].every((n) => getComputedStyle(n).opacity === '1') && document.querySelector('#${id} .dialog').getAnimations().length === 0 && getComputedStyle(document.querySelector('#${id} .dialog')).transform === 'none'`;
  // Every one of them that shows is wholly inside the window (and at least one shows)
  const inView = (selector) => `[...document.querySelectorAll('${selector}')].filter((n) => n.getClientRects().length).every((n) => { const r = n.getBoundingClientRect(); return r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; }) && [...document.querySelectorAll('${selector}')].some((n) => n.getClientRects().length)`;
  const clickText = (text) => `[...document.querySelectorAll('button')].find((b) => b.textContent === '${text}').click()`;
  // The dialog's own background is opaque (the owner's call, 04/12/26): alpha 1, and at least one dialog read
  const opaque = (id) => `((ds) => ds.length > 0 && ds.every((n) => { const p = getComputedStyle(n).backgroundColor.replace(/[^0-9.,]/g, '').split(',').map(Number); return p.length === 3 || p[3] === 1; }))([...document.querySelectorAll('#${id} .dialog')])`;
  const later = (ms, js) => `new Promise((r) => setTimeout(() => { ${js}; r(); }, ${ms}))`;
  const dialogs = [
    { key: "approval", id: "approval", query: "approval=1", ready: "document.querySelector('#approval textarea')" },
    { key: "choice", id: "choice", query: "choice=folder", ready: "document.querySelector('#choice .parties')" },
    { key: "setup", id: "choice", query: "choice=setup&setupExisting=1", ready: "document.querySelectorAll('#choice .setup-option').length === 4" },
    { key: "ai", id: "aiConnect", query: "view=settings", ready: "document.querySelectorAll('.card').length > 5", then: clickText("Connect to AI"), settle: "document.querySelectorAll('#aiConnect .ai-option').length > 2" },
  ];
  const sizes = [["1120", WINDOW], ["820", SMALL], ["1920", BIG]];
  for (const d of dialogs) {
    for (const [label, size] of sizes) {
      for (const idle of [false, true]) {
        SHOTS.push({ name: `dlg-${d.key}-${label}${idle ? "-idle" : ""}`, query: `${d.query}${idle ? "&unfocused=1" : ""}`, size, ready: d.ready, then: d.then, settle: d.settle,
          check: `${shown(d.id)} && ${opaque(d.id)} && ${inView(`#${d.id} .btn, #${d.id} .option`)}` });
      }
    }
    // The new layout (04/12/26): every dialog on a 2560 screen, and each in Dev and in Portuguese
    // at the smallest size (the approval's and the choice's own are below); the title and every
    // button inside the window, the dialog itself not scrolled (only its list or text may be)
    const whole = `${shown(d.id)} && ${opaque(d.id)} && ${inView(`#${d.id} .btn, #${d.id} .option, #${d.id} h2`)} && document.querySelector('#${d.id} .dialog').scrollTop === 0`;
    SHOTS.push({ name: `dlg-${d.key}-2560`, query: d.query, size: HUGE, ready: d.ready, then: d.then, settle: d.settle, check: whole });
    if (d.key === "setup" || d.key === "ai") {
      SHOTS.push({ name: `dlg-${d.key}-dev`, query: `flavor=dev&${d.query}`, size: WINDOW, ready: d.ready, then: d.then, settle: d.settle, check: whole });
      // Settings' button reads "Conectar à IA" in Portuguese
      SHOTS.push({ name: `dlg-${d.key}-pt-820`, query: `lang=pt&${d.query}`, size: SMALL, ready: d.ready, then: d.then?.replace("Connect to AI", "Conectar à IA"), settle: d.settle, check: whole });
    }
  }
  const tray = { page: "tray.html", size: { width: 320, height: 520 }, background: { r: 32, g: 36, b: 44, a: 1 }, ready: "document.querySelector('#list .game, #list .traymsg') && document.getElementById('pause').textContent" };
  SHOTS.push(
    // The approval: Dev, Portuguese, a long write at the smallest size, a hub that cannot be answered
    { name: "dlg-approval-dev", query: "flavor=dev&approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')", check: shown("approval") },
    { name: "dlg-approval-pt-820", query: "lang=pt&approval=1", size: SMALL, ready: "document.querySelector('#approval textarea')", check: `${shown("approval")} && ${inView("#approval .btn")}` },
    { name: "dlg-approval-long-820", query: "approval=1&approvalLong=1", size: SMALL, ready: "document.querySelector('#approval textarea')",
      check: `${inView("#approval .btn")} && document.querySelector('#approval textarea').scrollHeight > document.querySelector('#approval textarea').clientHeight` },
    { name: "dlg-approval-unanswerable-820", query: "approval=1&approvalLong=1", size: SMALL, ready: "document.querySelector('#approval textarea')",
      then: "window.__harness.emit('hub-state', { ...window.__harness.hubState(), approvalsAnswerable: false })", settle: "document.querySelector('#approval .note.bad')",
      check: `${inView("#approval .btn, #approval .note.bad")} && [...document.querySelectorAll('#approval .btn')].every((b) => b.disabled)` },
    // Over Merges (C1's screen, the page under it restyled): the approval whole, on top of the page
    // (the point at Refuse's centre answers the approval), Refuse still focused
    ...[["dlg-approval-merges", WINDOW], ["dlg-approval-merges-pt-820", SMALL, "lang=pt&"]].map(([name, size, lang = ""]) => ({
      name, query: `${lang}approval=1&view=merges`, size, ready: "document.querySelectorAll('.mrow').length > 2 && document.querySelector('#approval textarea')",
      check: `${shown("approval")} && ${inView("#approval .btn, #approval h2")} && (() => { const r = document.querySelector('#approval .btn.yellow').getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('#approval') && document.activeElement === document.querySelector('#approval .btn.yellow'); })()` })),
    // Accept and Refuse: the answer the app sends, the popup gone, and gone still after the next state
    { name: "dlg-approval-accept", query: "approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')",
      then: `document.querySelector('#approval .btn.danger').click(); ${later(500, "window.__harness.emit('hub-state', window.__harness.hubState())")}`, settle: "!document.querySelector('#approval') && document.querySelector('.toast.success')",
      check: `!document.querySelector('#approval') && ${called("approval_answer", "c.args.id === 'a1' && c.args.approve === true")} && !${called("approval_answer", "c.args.approve === false")}` },
    { name: "dlg-approval-refuse", query: "approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')",
      then: `document.querySelector('#approval .btn.yellow').click(); ${later(500, "window.__harness.emit('hub-state', window.__harness.hubState())")}`, settle: "!document.querySelector('#approval') && document.querySelector('.toast')",
      check: `!document.querySelector('#approval') && ${called("approval_answer", "c.args.approve === false")} && !${called("approval_answer", "c.args.approve === true")}` },
    // The choice: Portuguese, Dev, a second Studio, and both answers
    { name: "dlg-choice-pt-820", query: "lang=pt&choice=folder", size: SMALL, ready: "document.querySelector('#choice .parties')", check: `${shown("choice")} && ${inView("#choice .option")}` },
    { name: "dlg-choice-dev", query: "flavor=dev&choice=folder", size: WINDOW, ready: "document.querySelector('#choice .parties')", check: shown("choice") },
    { name: "dlg-choice-studio", query: "choice=studio", size: WINDOW, ready: "document.querySelector('#choice .parties')", check: shown("choice") },
    // The two answers: Take over first, Keep (the main one, the focus) last on the right, side by side
    { name: "dlg-choice-order", query: "choice=folder", size: WINDOW, ready: "document.querySelector('#choice .parties')",
      check: "(() => { const o = [...document.querySelectorAll('#choice .option')]; if (o.length !== 2) return false; const [take, keep] = o.map((n) => n.getBoundingClientRect()); return o[0].classList.contains('take') && o[1].classList.contains('keep') && keep.left >= take.right && Math.abs(keep.top - take.top) < 0.5 && document.activeElement === o[1]; })()" },
    { name: "dlg-choice-keep", query: "choice=folder", size: WINDOW, ready: "document.querySelector('#choice .parties')", then: "document.querySelector('#choice .option.keep').click()",
      settle: "!document.querySelector('#choice')", check: posted("/api/choice", "body.id === 'c1' && body.decision === 'cancel'") },
    { name: "dlg-choice-take", query: "choice=folder", size: WINDOW, ready: "document.querySelector('#choice .parties')", then: "document.querySelector('#choice .option.take').click()",
      settle: "!document.querySelector('#choice')", check: posted("/api/choice", "body.id === 'c1' && body.decision === 'continue'") },
    // The setup: the middle folder picked (the others untouched), then each way to finish
    { name: "dlg-setup-pick", query: "choice=setup&setupExisting=1", size: WINDOW, ready: "document.querySelectorAll('#choice .setup-option').length === 4",
      then: "document.querySelectorAll('#choice .setup-option')[1].click()", settle: "document.querySelectorAll('#choice .setup-option')[1].classList.contains('on')",
      check: "[...document.querySelectorAll('#choice .setup-option')].map((n) => n.classList.contains('on')).join() === 'false,true,false,false' && document.querySelector('#choice .setup-new').classList.contains('hidden')" },
    { name: "dlg-setup-existing-go", query: "choice=setup&setupExisting=1", size: WINDOW, ready: "document.querySelectorAll('#choice .setup-option').length === 4",
      then: "document.querySelectorAll('#choice .setup-option')[1].click(); document.querySelector('#choice .btn.yellow').click()", settle: "!document.querySelector('#choice') && document.querySelector('.toast.success')",
      check: `${posted("/api/registry", "body.placeId === '55501234567890' && body.folder === 'E:\\\\Games\\\\Tower Tycoon (old)'")} && !${called("make_folder")}` },
    { name: "dlg-setup-new-picked", query: "choice=setup&picked=E:%5CGames%5CTower%20Picked", size: WINDOW, ready: "document.querySelectorAll('#choice .setup-option').length === 1",
      then: `${clickText("Choose folder")}; ${later(300, "document.querySelector('#choice .btn.yellow').click()")}`, settle: "!document.querySelector('#choice')",
      check: `${called("pick_folder")} && ${called("make_folder", "c.args.path === 'E:\\\\Games\\\\Tower Picked'")} && ${posted("/api/registry", "body.folder === 'E:\\\\Games\\\\Tower Picked'")}` },
    // Connect to AI: Cursor ticked too, then Connect: only the ticked folders are set up
    { name: "dlg-ai-tick", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.card').length > 5",
      then: `${clickText("Connect to AI")}; ${later(400, "document.querySelectorAll('#aiConnect .ai-option input')[2].click()")}`, settle: "document.querySelector('#aiConnect .btn.yellow')?.textContent === 'Connect (2)'",
      check: "document.querySelectorAll('#aiConnect .ai-option input')[1].disabled && !document.querySelectorAll('#aiConnect .ai-option input')[1].checked" },
    { name: "dlg-ai-connect", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.card').length > 5",
      then: `${clickText("Connect to AI")}; ${later(400, "document.querySelectorAll('#aiConnect .ai-option input')[2].click(); document.querySelector('#aiConnect .btn.yellow').click()")}`, settle: "!document.querySelector('#aiConnect')",
      check: called("ai_clients", "c.args.connect === true && c.args.only.join() === 'claude,cursor'") },
    // One folder to pick: the list is as tall as its one card (no empty band under it), and the
    // list's padding leaves room for the focus ring (2 px + 2 px offset) on every side the scroll clips
    ...[["dlg-setup-one", WINDOW], ["dlg-setup-one-820", SMALL]].map(([name, size]) => ({ name, query: "choice=setup", size, ready: "document.querySelectorAll('#choice .setup-option').length === 1",
      check: "(() => { const o = document.querySelectorAll('#choice .setup-option'); if (o.length !== 1) return false; const l = document.querySelector('#choice .setup-options'); const lr = l.getBoundingClientRect(); const c = o[0].getBoundingClientRect(); const pad = parseFloat(getComputedStyle(l).paddingBottom); return Math.abs(lr.bottom - pad - c.bottom) < 0.5 && c.top - lr.top >= 3.5 && c.left - lr.left >= 3.5 && lr.bottom - c.bottom >= 3.5; })()" })),
    // Ten AI folders in a window shorter than the minimum (820 x 480: at the 0.9 scale ten fit in
    // 820 x 560): the list shrinks and scrolls, the title and the buttons stay, and the dialog
    // itself is not scrolled (before 04/12/26 the title went out of sight). The list and the foot
    // end within 1 px: the scrollbar takes whole pixels of its 0.75rem
    { name: "dlg-ai-many-820", query: "view=settings&aiMany=1", size: { width: 820, height: 480 }, ready: "document.querySelectorAll('.card').length > 5",
      then: clickText("Connect to AI"), settle: "document.querySelectorAll('#aiConnect .ai-option').length === 10",
      check: `${inView("#aiConnect .btn, #aiConnect h2")} && document.querySelector('#aiConnect .dialog').scrollTop === 0 && document.querySelector('#aiConnect .setup-options').scrollHeight > document.querySelector('#aiConnect .setup-options').clientHeight && Math.abs(document.querySelector('#aiConnect .ai-option').getBoundingClientRect().right - document.querySelector('#aiConnect .dlg-foot').getBoundingClientRect().right) < 1` },
    // Not installed: greyed, and nothing to tick (the box keeps its place, unseen); two of the ten
    { name: "dlg-ai-off", query: "view=settings&aiMany=1", size: WINDOW, ready: "document.querySelectorAll('.card').length > 5",
      then: clickText("Connect to AI"), settle: "document.querySelectorAll('#aiConnect .ai-option').length === 10",
      check: "document.querySelectorAll('#aiConnect .ai-option.off').length === 2 && [...document.querySelectorAll('#aiConnect .ai-option.off input')].every((i) => i.disabled && getComputedStyle(i).visibility === 'hidden') && [...document.querySelectorAll('#aiConnect .ai-option:not(.off) input')].every((i) => getComputedStyle(i).visibility === 'visible')" },
    // The menu: at the smallest size, picking an item, and near the bottom (it opens upwards)
    { name: "dlg-menu-820", query: "", size: SMALL, ready: WAIT_LOG, then: "document.querySelector('#openCode .more').click()", settle: "document.querySelector('.menu')",
      check: `${inView(".menu")} && !document.querySelector('.menu').classList.contains('up')` },
    { name: "dlg-menu-pick", query: "", size: WINDOW, ready: WAIT_LOG, then: `document.querySelector('#openCode .more').click(); ${later(200, "[...document.querySelectorAll('.menu button')].find((b) => b.textContent === 'Zed').click()")}`,
      settle: "!document.querySelector('.menu')", check: `${called("set_settings", "c.args.editor === 'zed'")} && ${called("open_path", "c.args.editor === true")}` },
    { name: "dlg-menu-bottom-820", query: "view=settings", size: SMALL, ready: "document.querySelector('#set-ai button.pill')",
      then: `document.querySelector('#set-ai button.pill').scrollIntoView({ block: 'end' }); ${later(200, "document.querySelector('#set-ai button.pill').click()")}`, settle: "document.querySelector('.menu')",
      check: `${inView(".menu")} && document.querySelector('.menu').classList.contains('up')` },
    { name: "dlg-menu-dev", query: "flavor=dev", size: WINDOW, ready: WAIT_LOG, then: "document.querySelector('#openCode .more').click()", settle: "document.querySelector('.menu')",
      check: "document.querySelectorAll('.menu button.on').length === 1 && document.activeElement === document.querySelector('.menu button.on')" },
    { name: "dlg-menu-idle", query: "unfocused=1", size: WINDOW, ready: `document.body.classList.contains('idle') && ${WAIT_LOG}`, then: "document.querySelector('#openCode .more').click()", settle: "document.querySelector('.menu')",
      check: "getComputedStyle(document.querySelector('.menu')).opacity === '1' && document.querySelector('.menu').getAnimations().length === 0" },
    // The three toasts, and an error over a dialog
    { name: "dlg-toast-success", query: "", size: WINDOW, ready: WAIT_LOG, then: "import('/common.js').then((m) => m.toast('Answer sent'))", settle: "document.querySelector('.toast.success')" },
    { name: "dlg-toast-info", query: "", size: WINDOW, ready: WAIT_LOG, then: "import('/common.js').then((m) => m.toast('Quack 1.0.40 is the newest version', 'info'))", settle: "document.querySelector('.toast.info')" },
    { name: "dlg-toast-error", query: "", size: WINDOW, ready: WAIT_LOG, then: "import('/common.js').then((m) => m.toast('Error: the hub did not answer on port 3826', true))", settle: "document.querySelector('.toast.error')" },
    { name: "dlg-toast-success-dev", query: "flavor=dev", size: WINDOW, ready: WAIT_LOG, then: "import('/common.js').then((m) => m.toast('Answer sent'))", settle: "document.querySelector('.toast.success')" },
    { name: "dlg-toast-info-dev", query: "flavor=dev", size: WINDOW, ready: WAIT_LOG, then: "import('/common.js').then((m) => m.toast('Quack 1.0.40 is the newest version', 'info'))", settle: "document.querySelector('.toast.info')" },
    { name: "dlg-toast-error-dev", query: "flavor=dev", size: WINDOW, ready: WAIT_LOG, then: "import('/common.js').then((m) => m.toast('Error: the hub did not answer on port 3826', true))", settle: "document.querySelector('.toast.error')" },
    // A long error at the smallest size wraps inside the pill, whole and inside the window
    { name: "dlg-toast-long-820", query: "lang=pt", size: SMALL, ready: WAIT_LOG,
      then: "import('/common.js').then((m) => m.toast('Erro: não foi possível gravar ServerScriptService/Services/TradeService.luau: EBUSY, o recurso está ocupado ou bloqueado por outro programa', true))", settle: "document.querySelector('.toast.error')",
      check: `${inView(".toast")} && document.querySelector('.toast').getBoundingClientRect().height > 3 * parseFloat(getComputedStyle(document.documentElement).fontSize) && document.querySelector('.toast-text').scrollWidth <= document.querySelector('.toast-text').clientWidth` },
    { name: "dlg-toast-over-dialog-820", query: "approval=1&unfocused=1", size: SMALL, ready: "document.querySelector('#approval textarea')",
      then: "import('/common.js').then((m) => m.toast('Error: the hub did not answer on port 3826', true))", settle: "document.querySelector('.toast.error')",
      check: "getComputedStyle(document.querySelector('.toast')).opacity === '1' && document.elementFromPoint(innerWidth / 2, document.querySelector('.toast').getBoundingClientRect().top + 8)?.closest('.toast')" },
    // The tray: paused, offline, no game, errors, a long list, Dev and Portuguese
    { ...tray, name: "tray-paused", query: "paused=1" },
    { ...tray, name: "tray-offline", query: "offline=1" },
    { ...tray, name: "tray-empty", query: "noGames=1" },
    { ...tray, name: "tray-errors", query: "refused=1" },
    { ...tray, name: "tray-many", query: "manyPlaces=1&refused=1", check: "document.getElementById('list').scrollHeight > document.getElementById('list').clientHeight" },
    { ...tray, name: "tray-dev", query: "flavor=dev" },
    { ...tray, name: "tray-pt", query: "lang=pt&refused=1" },
    // Every state in Dev too
    { ...tray, name: "tray-dev-paused", query: "flavor=dev&paused=1" },
    { ...tray, name: "tray-dev-offline", query: "flavor=dev&offline=1" },
    { ...tray, name: "tray-dev-empty", query: "flavor=dev&noGames=1" },
    { ...tray, name: "tray-dev-errors", query: "flavor=dev&refused=1" },
    // The size logic kept: the last height asked of Rust is the panel plus its 9 px margin, inside Rust's 120 to 720 clamp
    { ...tray, name: "tray-dev-many", query: "flavor=dev&manyPlaces=1&refused=1", check: "document.getElementById('list').scrollHeight > document.getElementById('list').clientHeight && ((h) => h === Math.ceil(document.getElementById('tray').getBoundingClientRect().height) + 9 && h >= 120 && h <= 720)(window.__harness.calls.filter((c) => c.command === 'tray_fit').at(-1)?.args.height)" },
    // Each of its buttons, by the command it calls: a game in the middle, Open window, Pause all, Quit
    { ...tray, name: "tray-buttons", query: "",
      then: "document.querySelectorAll('#list .game')[1].click(); document.getElementById('open').click(); document.getElementById('pause').click(); document.getElementById('quit').click()",
      settle: "document.querySelector('#list .traymsg')",
      check: `${called("show_main", "c.args.placeId === '138530444532741' && c.args.view === 'output'")} && ${called("show_main", "c.args.placeId === null && c.args.view === null")} && ${posted("/api/pause", "body.paused === true")} && ${called("quit")} && document.getElementById('pause').textContent === 'Resume'` },
  );
}

/**
 * Merges, Conflict and Analysis in every size, flavour and language, their empty and error states
 * (set by changing the example data inside the page, then waiting for the view's 2 s poll), and
 * the clicks that matter checked by what they sent (stub.js records every command)
 */
function G1_SHOTS() {
  const F = "window.__QUACK_FIXTURES";
  const merges = "document.querySelectorAll('.mrow').length > 2";
  const findings = "document.querySelectorAll('.frow').length > 1";
  const open = "document.querySelector('.mrow .pill.warn').click()";
  const conflict = (before = "") => ({ query: "view=merges", ready: merges, then: `${before}${open}`, settle: "document.querySelector('.diff .cf-side')" });
  const click = (text) => `${open}; new Promise((r) => { const t = setInterval(() => { const b = [...document.querySelectorAll('.cf-side .btn')].find((x) => x.textContent === '${text}'); if (b) { clearInterval(t); b.click(); r(); } }, 50); })`;
  const sent = (action) => `window.__harness.calls.some((c) => c.command === 'hub_post' && c.args.path === '/api/conflict/resolve' && c.args.body.id === 'a3f9c1' && c.args.body.action === '${action}')`;
  const opened = (file) => `window.__harness.calls.some((c) => c.command === 'open_path' && c.args.editor === true && c.args.path === 'E:\\\\Dev\\\\AnimeAstralCopy\\\\${file}')`;
  const analysisIs = (panel, prod) => `Object.assign(${F}.analysis, ${panel}); Object.assign(${F}.productionErrors, ${prod})`;
  // The new layout's reading of each screen (C1_PROBE, attached once shell() exists): how many
  // cards it shows, which screen's own checks, and the shot's own
  const M = (extra = "true") => ({ c1: [1, "merges", extra] });
  const C = (extra = "true") => ({ c1: [3, "conflict", extra] });
  const A = (extra = "true") => ({ c1: [1, "analysis", extra] });
  return [
    { name: "g1-merges-820", query: "view=merges", size: SMALL, ready: merges, ...M("s.c1.fits") },
    { name: "g1-merges-1920", query: "view=merges", size: BIG, ready: merges, ...M("s.c1.fits") },
    { name: "g1-merges-2560", query: "view=merges", size: HUGE, ready: merges, ...M("s.c1.fits") },
    { name: "g1-merges-dev", query: "view=merges&flavor=dev", size: WINDOW, ready: merges, ...M("s.c1.fits") },
    { name: "g1-merges-pt-820", query: "view=merges&lang=pt", size: SMALL, ready: merges, ...M("s.c1.fits") },
    { name: "g1-merges-empty", query: "view=merges&place=138530444532741", size: WINDOW, ready: "document.querySelector('.mlist .empty strong')", c1: [1, "", "s.c1.fits"] },
    // The hub slow (the list before its first answer) and failing (an error toast, the list empty)
    { name: "g1-merges-loading", query: "view=merges&hold=/api/merges", size: WINDOW, ready: "document.querySelector('.mpanel') && window.__harness.calls.some((c) => c.args?.path?.startsWith('/api/merges'))",
      c1: [1, "", "s.c1.rows === 0"] },
    { name: "g1-merges-error", query: "view=merges&fail=/api/merges", size: WINDOW, ready: "document.querySelector('.mpanel') && document.querySelector('.toast.error')",
      c1: [1, "", "s.c1.rows === 0"] },
    { name: "g1-conflict-loading", query: "view=merges&hold=/api/conflict", size: WINDOW, ready: merges, then: open, settle: "document.querySelector('.cf-wait')",
      c1: [1, "", "!document.querySelector('.diff')"] },
    // The conflict cannot be read: an error toast, and back to the list
    { name: "g1-conflict-error", query: "view=merges&fail=/api/conflict", size: WINDOW, ready: merges, then: open,
      settle: "document.querySelector('.toast.error') && document.querySelector('.main').dataset.view === 'merges' && document.querySelectorAll('.mrow').length > 2", ...M() },
    // A conflict older than the history: no time and no method, never "Invalid Date"
    { name: "g1-merges-old-conflict", query: "view=merges", size: WINDOW, ready: merges,
      then: `${F}.merges['122779716334700'].conflicts.push({ agentVersion: 'b70c4e', file: 'ServerScriptService/Old/ShopService.luau' })`,
      settle: "document.querySelectorAll('.mrow').length === 6", check: "!/Invalid/.test(document.querySelector('.mlist').textContent) && document.querySelectorAll('.mrow.waiting').length === 2" },
    { name: "g1-conflict-820", ...conflict(), size: SMALL, ...C() },
    { name: "g1-conflict-1920", ...conflict(), size: BIG, ...C() },
    { name: "g1-conflict-2560", ...conflict(), size: HUGE, ...C() },
    { name: "g1-conflict-dev", ...conflict(), query: "view=merges&flavor=dev", size: WINDOW,
      ...C("getComputedStyle(document.querySelector('#content .btn.yellow')).backgroundImage.includes('255, 190, 50')") },
    { name: "g1-conflict-pt-820", ...conflict(), query: "view=merges&lang=pt", size: SMALL, ...C() },
    // The editor's menu (Open in ▾) over the conflict: the one overlay this screen opens
    { name: "g1-conflict-menu", query: "view=merges", size: WINDOW, ready: merges,
      then: `${open}; new Promise((r) => { const t = setInterval(() => { const b = document.querySelector('.cf-name .more'); if (b) { clearInterval(t); b.click(); r(); } }, 50); })`,
      settle: "document.querySelector('.menu')", ...C("document.querySelector('.menu').getBoundingClientRect().bottom <= innerHeight") },
    // Both versions the same now, and the script gone from disk
    { name: "g1-conflict-same", ...conflict(`${F}.conflict.saved = ${F}.conflict.current; `), size: WINDOW, ...C("document.querySelector('.cf-note') && document.querySelectorAll('.pane .ln').length > 10") },
    { name: "g1-conflict-gone", ...conflict(`${F}.conflict.current = null; `), size: WINDOW, ...C("document.querySelector('.pane .gap') && document.querySelectorAll('.pane .lost').length > 5") },
    // Each side's button sends its own action, and the view goes back to the list
    { name: "g1-conflict-keep", query: "view=merges", size: WINDOW, ready: merges, then: click("Keep"),
      settle: "!document.querySelector('.diff') && document.querySelectorAll('.mrow').length > 2", check: `${sent("keep")} && !${sent("useDisk")}` },
    { name: "g1-conflict-usedisk", query: "view=merges", size: WINDOW, ready: merges, then: click("Use the disk version"),
      settle: "!document.querySelector('.diff') && document.querySelectorAll('.mrow').length > 2", check: `${sent("useDisk")} && !${sent("keep")}` },
    { name: "g1-analysis-820", query: "view=analysis", size: SMALL, ready: findings, ...A() },
    { name: "g1-analysis-1920", query: "view=analysis", size: BIG, ready: findings, ...A() },
    { name: "g1-analysis-2560", query: "view=analysis", size: HUGE, ready: findings, ...A() },
    { name: "g1-analysis-dev", query: "view=analysis&flavor=dev", size: WINDOW, ready: findings, ...A() },
    { name: "g1-analysis-pt-820", query: "view=analysis&lang=pt", size: SMALL, ready: findings, ...A() },
    { name: "g1-analysis-empty", query: "view=analysis&place=138530444532741", size: WINDOW, ready: "document.querySelectorAll('.alist .empty').length === 2", c1: [1, "", "true"] },
    { name: "g1-analysis-running", query: "view=analysis", size: WINDOW, ready: findings,
      then: analysisIs("{ state: 'running', at: undefined, findings: [] }", "{ state: 'problem', problem: 'Open Cloud answered 403: the key has no universe-places:read for this game', fresh: [] }"),
      settle: "document.querySelector('.ainfo.busy') && document.querySelector('.aproblem')", c1: [1, "", "true"] },
    { name: "g1-analysis-off", query: "view=analysis", size: WINDOW, ready: findings,
      then: analysisIs("{ state: 'off', findings: [] }", "{ state: 'off', fresh: [] }"),
      settle: "document.querySelectorAll('.alist .empty').length === 2 && document.querySelector('.apanel .btn:disabled')", c1: [1, "", "true"] },
    { name: "g1-analysis-error", query: "view=analysis", size: WINDOW, ready: findings,
      then: analysisIs("{ state: 'error', error: 'luau-lsp exited with code 3', findings: [] }", "{}"), settle: "document.querySelector('.ainfo.bad') && !document.querySelector('.alist .empty')", c1: [1, "", "true"] },
    // A finding's line and the second file's name each open their own file in the editor
    { name: "g1-analysis-open", query: "view=analysis", size: WINDOW, ready: findings,
      then: "document.querySelector('.frow button.file').click(); document.querySelectorAll('.fhead')[1].click()",
      settle: "window.__harness.calls.filter((c) => c.command === 'open_path').length === 2",
      check: `${opened("ServerScriptService\\\\Services\\\\TradeService.luau")} && ${opened("StarterPlayer\\\\StarterPlayerScripts\\\\Controllers\\\\HudController.client.luau")}` },
    // Run again, Check now and Dismiss each post their own path for this game
    { name: "g1-analysis-buttons", query: "view=analysis", size: WINDOW, ready: findings,
      then: "for (const text of ['Run again', 'Check now', 'Dismiss']) [...document.querySelectorAll('.apanel .btn')].find((b) => b.textContent === text).click()",
      settle: "window.__harness.calls.filter((c) => c.command === 'hub_post').length >= 3 && document.querySelector('.apanel .btn.hidden')",
      check: "['/api/analysis/run', '/api/production-errors/check', '/api/production-errors/dismiss'].every((p) => window.__harness.calls.some((c) => c.command === 'hub_post' && c.args.path === p && c.args.body.placeId === '122779716334700'))" },
    // A long history (the list scrolls, its rows clear of the bar) and many findings: several in
    // one file, a long rule and message, errors with no script or no line
    { name: "g1-merges-many", query: "view=merges", size: WINDOW, ready: merges,
      then: `${F}.merges['122779716334700'].entries.push(...Array.from({ length: 18 }, (_, i) => ({ t: new Date(Date.now() - (100 + i * 7) * 60000).toISOString(), file: 'ServerScriptService/Services/Feature' + i + 'Service.luau', method: i % 3 ? 'text' : 'ai', ms: i % 3 ? 2 + i : 1800 + i * 90 })))`,
      settle: "document.querySelectorAll('.mrow').length === 23", ...M("s.c1.scrolls") },
    { name: "g1-merges-many-820", query: "view=merges", size: SMALL, ready: merges,
      then: `${F}.merges['122779716334700'].entries.push(...Array.from({ length: 18 }, (_, i) => ({ t: new Date(Date.now() - 2 * 86400000 - i * 60000).toISOString(), file: 'ReplicatedStorage/Shared/Config/Very/Deep/Folder/Feature' + i + 'Config.luau', method: 'text', ms: 4 })))`,
      settle: "document.querySelectorAll('.mrow').length === 23", ...M("s.c1.scrolls") },
    ...["", "-errors"].map((part) => ({ name: `g1-analysis-many${part}`, query: "view=analysis", size: WINDOW, ready: findings,
      then: `${F}.analysis.findings = [
        ...[12, 40, 88, 131].map((line) => ({ file: 'ServerScriptService/Services/TradeService.luau', line, rule: line === 40 ? 'unknown-member-of-required-module' : 'nil-index', message: line === 40 ? 'TradeService.accept calls Inventory.transferAll, but ReplicatedStorage.Shared.Inventory returns no member named transferAll (it has transfer, transferMany and clear); the call errors the first time a trade is accepted' : 'a.Inventory may be nil here' })),
        ...Array.from({ length: 6 }, (_, i) => ({ file: 'StarterPlayer/StarterPlayerScripts/Controllers/Window' + i + 'Controller.client.luau', line: 10 + i, rule: 'wait-for-child', message: 'WaitForChild(\\"Frame' + i + '\\") has no such child' }))];
        ${F}.productionErrors.fresh.push({ hash: '7f3a90c2', source: 'Client', message: 'Script timeout: exhausted allowed execution time', count: 4 }, { at: 'ServerScriptService/Data/ProfileTemplate.luau', hash: '11ab', source: 'Server', message: 'DataStore request was added to queue', count: 1200 });
        new Promise((r) => { const t = setInterval(() => { if (document.querySelectorAll('.fgroup').length >= 9) { clearInterval(t); ${part ? "document.getElementById('atab-errors').click(); " : ""}r(); } }, 50); })`,
      settle: "document.querySelectorAll('.fgroup').length >= 9",
      ...A("[...document.querySelectorAll('.frow .file')].every((n) => n.scrollWidth <= n.clientWidth + 1)") })),
    // Empty or missing fields read as missing: an error string "" keeps the folder, and an error
    // with no source, message, hash or count shows no "undefined"
    { name: "g1-merges-sparse", query: "view=merges", size: WINDOW, ready: merges,
      then: `${F}.merges['122779716334700'].entries.unshift({ t: new Date().toISOString(), file: 'ServerScriptService/Services/QuestService.luau', method: 'text', ms: 2, error: '' })`,
      settle: "document.querySelectorAll('.mrow').length === 6", check: "[...document.querySelectorAll('.mrow .dir')].some((n) => n.textContent === 'ServerScriptService/Services' && !n.classList.contains('why') && n.closest('.mrow').textContent.includes('QuestService'))" },
    { name: "g1-analysis-sparse", query: "view=analysis", size: WINDOW, ready: findings,
      then: `${F}.productionErrors.fresh.push({ source: '', message: '' }, { at: '', hash: '', source: 'Client', message: 'Players.Player1.PlayerGui.Hud:4: oops', count: 'many' }); document.getElementById('atab-errors').click()`,
      settle: "document.querySelectorAll('.apanel')[1].querySelectorAll('.frow').length === 3", check: "!/undefined|#undefi/.test(document.querySelectorAll('.apanel')[1].textContent)" },
  ];
}

// Settings (one long page: the index, the search, each section). Ready once every card is in and
// the rows that arrive later (the AIs found, the Open Cloud file) are there too
const SET_READY = "document.querySelectorAll('.set-group').length === 10 && document.querySelectorAll('#set-connect .field').length > 3 && document.querySelector('#set-cloud .set-path')?.textContent.includes('open-cloud.env')";
/** True once the list stopped scrolling between two reads (a smooth scroll is still moving) and `cond` holds */
const setStill = (cond) => `(() => { const l = document.querySelector('.set-list'); const top = l && l.scrollTop; const same = window.__setTop === top; window.__setTop = top; return same && (${cond}); })()`;
/** The index lit on `id`, and its section at the list's top (or the list at its end, for the short last ones) */
const setAt = (id) => `(() => { const l = document.querySelector('.set-list'); const d = document.getElementById('set-${id}').getBoundingClientRect().top - l.getBoundingClientRect().top;
  return document.querySelector('.set-index .on')?.dataset.sec === '${id}' && document.querySelector('.set-index [aria-current]')?.dataset.sec === '${id}' && (Math.abs(d) < 2 || l.scrollTop + l.clientHeight >= l.scrollHeight - 1); })()`;
const setClick = (id) => `document.querySelector('.set-index [data-sec="${id}"]').click()`;
const setType = (text) => `(() => { const q = document.querySelector('.set-q'); q.value = ${JSON.stringify(text)}; q.dispatchEvent(new Event('input')); })()`;
const setCalled = (fn) => `window.__harness.calls.some(({ command: c, args: a }) => ${fn})`;
/** Settings has no main action: nothing in it wears the brand */
const SET_NO_BRAND = "document.querySelectorAll('#main .btn.yellow, #main .pill.brand').length === 0";
const SET_IDS = ["general", "games", "connect", "ai", "auto", "cloud", "queue", "daemon", "about"];
const notifyRow = "[...document.querySelectorAll('#set-general .field')].find((f) => f.textContent.startsWith('Conflict notifications'))";
SHOTS.push(
  { name: "set-top", query: "view=settings", size: WINDOW, ready: SET_READY, check: `${SET_NO_BRAND} && document.querySelector('.set-index .on')?.dataset.sec === 'general'` },
  { name: "set-pt-top", query: "view=settings&lang=pt", size: WINDOW, ready: SET_READY, check: SET_NO_BRAND },
  // Each section reached from the index, in English and in Portuguese
  ...SET_IDS.flatMap((id) => ["", "pt-"].map((p) => ({
    name: `set-${p}${id}`, query: `view=settings${p ? "&lang=pt" : ""}`, size: WINDOW, ready: SET_READY,
    then: setClick(id), settle: setStill(`document.querySelector('.set-index [data-sec="${id}"]').classList.contains('on')`), check: setAt(id),
  }))),
  // The index is the shell's panel beside the rail (04/12/26), shown at the minimum too
  { name: "set-820", query: "view=settings", size: SMALL, ready: SET_READY, check: `!!document.querySelector('.side .set-index') && getComputedStyle(document.querySelector('.set-index')).display !== 'none' && ${SET_NO_BRAND}` },
  { name: "set-pt-820", query: "view=settings&lang=pt", size: SMALL, ready: SET_READY },
  { name: "set-820-queue", query: "view=settings", size: SMALL, ready: SET_READY,
    then: "(() => { const l = document.querySelector('.set-list'); l.scrollTop += document.getElementById('set-queue').getBoundingClientRect().top - l.getBoundingClientRect().top; })()", settle: setStill("true") },
  { name: "set-pt-820-cloud", query: "view=settings&lang=pt", size: SMALL, ready: SET_READY,
    then: "(() => { const l = document.querySelector('.set-list'); l.scrollTop += document.getElementById('set-cloud').getBoundingClientRect().top - l.getBoundingClientRect().top; })()", settle: setStill("true") },
  { name: "set-1920", query: "view=settings", size: BIG, ready: SET_READY, check: SET_NO_BRAND },
  { name: "set-pt-1920-connect", query: "view=settings&lang=pt", size: BIG, ready: SET_READY, then: setClick("connect"), settle: setStill("true"), check: setAt("connect") },
  { name: "set-dev", query: "view=settings&flavor=dev", size: WINDOW, ready: SET_READY, check: SET_NO_BRAND },
  { name: "set-dev-connect", query: "view=settings&flavor=dev", size: WINDOW, ready: SET_READY, then: setClick("connect"), settle: setStill("true"), check: `${setAt("connect")} && ${SET_NO_BRAND}` },
  // The long note behind a section's info button
  { name: "set-info", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("connect")}; document.querySelector('#set-connect .set-info').click()`, settle: setStill("document.querySelector('#set-connect .set-more:not(.hidden)')"),
    check: "document.querySelector('#set-connect .set-info').getAttribute('aria-expanded') === 'true'" },
  // The search: rows that match in several sections, a whole section by its heading, nothing
  { name: "set-search", query: "view=settings", size: WINDOW, ready: SET_READY, then: setType("studio"), settle: "document.querySelector('.set-group.hidden')",
    check: "[...document.querySelectorAll('.set-group:not(.hidden) .field:not(.set-miss)')].every((f) => /studio/i.test(f.textContent + f.querySelector('input')?.getAttribute('aria-label'))) && document.querySelectorAll('.set-group:not(.hidden)').length > 1 && document.querySelector('.set-empty').classList.contains('hidden')" },
  { name: "set-pt-search", query: "view=settings&lang=pt", size: WINDOW, ready: SET_READY, then: setType("fila"), settle: "document.querySelector('.set-group.hidden')",
    check: "!document.getElementById('set-queue').classList.contains('hidden') && !document.querySelector('#set-queue .set-miss') && document.querySelector('.set-index [data-sec=\"general\"]').classList.contains('set-out')" },
  { name: "set-search-none", query: "view=settings", size: WINDOW, ready: SET_READY, then: setType("zzqx"), settle: "!document.querySelector('.set-empty.hidden')",
    check: "document.querySelectorAll('.set-group:not(.hidden)').length === 0 && document.querySelector('.set-empty strong').textContent.includes('zzqx')" },
  { name: "set-pt-search-none", query: "view=settings&lang=pt", size: WINDOW, ready: SET_READY, then: setType("zzqx"), settle: "!document.querySelector('.set-empty.hidden')" },
  // Driven: the language changes live, a switch and a number reach their command with the value
  { name: "set-lang", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: "[...document.querySelectorAll('#set-general .kit-seg-btn')].find((b) => b.textContent === 'Português').click()",
    settle: `document.querySelector('.set-title h1')?.textContent === 'Configurações' && ${SET_READY}`,
    check: `${setCalled("c === 'set_settings' && a.language === 'pt'")} && document.querySelector('.set-index [data-sec="general"]').textContent === 'Geral' && document.documentElement.lang === 'pt-BR'` },
  { name: "set-notify", query: "view=settings", size: WINDOW, ready: SET_READY, then: `${notifyRow}.querySelector('.tog').click()`, settle: `${notifyRow}?.querySelector('.tog.off')`,
    check: setCalled("c === 'set_settings' && a.notify === false") },
  { name: "set-queue-edit", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: "new Promise((r) => { const i = document.querySelector('#set-queue input[aria-label=\"Lock idle (min)\"]'); i.value = '20'; i.dispatchEvent(new Event('change')); const t = setInterval(() => { const n = document.querySelector('#set-queue input[aria-label=\"Lock idle (min)\"]'); if (n && n !== i && n.value === '20') { clearInterval(t); document.querySelector('.set-index [data-sec=\"queue\"]').click(); r(); } }, 50); })",
    settle: setStill("document.querySelector('.set-index [data-sec=\"queue\"]').classList.contains('on') && document.querySelector('.toast')"),
    check: setCalled("c === 'hub_post' && a.path === '/api/queue/settings' && a.body.settings.lockIdleMin === 20") },
  // A switch far down the page redraws Settings: the page stays where it was
  { name: "set-keep-scroll", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: "new Promise((r) => { document.querySelector('.set-index [data-sec=\"auto\"]').click(); let last = -1; const t = setInterval(() => { const l = document.querySelector('.set-list'); if (l.scrollTop === last && l.scrollTop > 0) { clearInterval(t); window.__keptTop = l.scrollTop; document.querySelector('#set-auto .tog').click(); r(); } last = l.scrollTop; }, 120); })",
    settle: "window.__keptTop !== undefined && document.querySelector('#set-auto .tog.off')",
    check: `Math.abs(document.querySelector('.set-list').scrollTop - window.__keptTop) < 2 && document.querySelector('.set-index .on')?.dataset.sec === 'auto' && ${setCalled("c === 'hub_post' && a.path === '/api/automation' && a.body.global?.review === false")}` },
  // A redraw while searching (here the language) keeps the search and its filter
  { name: "set-search-keep", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setType("studio")}; window.__TAURI__.core.invoke('set_settings', { language: 'pt' })`,
    settle: `document.querySelector('.set-title h1')?.textContent === 'Configurações' && ${SET_READY}`,
    check: "document.querySelector('.set-q').value === 'studio' && document.querySelectorAll('.set-group.hidden').length > 0" },
);

// The AI merge card's other states, and Settings with no game registered
SHOTS.push(
  ...["none", "both", "unknown"].map((which) => ({
    name: `set-ai-${which}`, query: `view=settings&ai=${which}`, size: WINDOW, ready: SET_READY, then: setClick("ai"), settle: setStill("true"),
    check: which === "unknown" ? "!document.querySelector('#set-ai .field') && document.querySelector('#set-ai .note')"
      : which === "both" ? "document.querySelector('#set-ai .kit-seg') && document.querySelector('#set-ai .set-warn')"
      : "document.querySelector('#set-ai .tog.ro') && document.querySelectorAll('#set-ai .note').length === 3",
  })),
  { name: "set-pt-ai-both", query: "view=settings&ai=both&lang=pt", size: WINDOW, ready: SET_READY, then: setClick("ai"), settle: setStill("true") },
  // Remove a game: the first click arms it red (as Folder's and the Queue's), and removes nothing yet
  { name: "set-remove-armed", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; document.querySelectorAll('#set-games .btn.danger')[1].click()`, settle: setStill("document.querySelector('#set-games .btn.danger.armed')"),
    check: "[...document.querySelectorAll('#set-games .btn.danger')].map((b) => b.classList.contains('armed')).join() === 'false,true,false' && !window.__harness.calls.some((c) => c.args?.path === '/api/unregister')" },
  { name: "set-no-games", query: "view=settings&noGames=1", size: WINDOW, ready: SET_READY, then: setClick("games"), settle: setStill("true"), check: "document.querySelector('#set-games .note')" },
);

// Adding a game: the sidebar's + Add folder and a refused Studio land on the form, in view and
// focused, with any search cleared; the redraws after that keep the reader's place
const SET_FORM_SHOWN = "(() => { const l = document.querySelector('.set-list').getBoundingClientRect(); const f = document.querySelector('.set-form').getBoundingClientRect(); return f.top >= l.top - 1 && f.bottom <= l.bottom + 1; })()";
const SET_GO_REFUSED = "window.__harness.go('register', null, '77001234567890')";
const SET_PLACE_FOCUSED = "document.activeElement === document.querySelector('.set-form input')";
SHOTS.push(
  { name: "set-add-folder", query: "", size: WINDOW, ready: WAIT_LOG, then: "document.querySelector('[data-page=projects]').click(); document.querySelector('.side-add').click()",
    settle: `${SET_READY} && ${SET_PLACE_FOCUSED}`,
    check: `${SET_FORM_SHOWN} && document.querySelector('.set-q').value === '' && document.querySelector('.set-index .on')?.dataset.sec === 'games'` },
  { name: "set-register-refused", query: "view=settings&refused=1", size: WINDOW, ready: SET_READY,
    then: `${setType("zzqx")}; ${SET_GO_REFUSED}`,
    settle: `${SET_PLACE_FOCUSED} && document.querySelector('.set-form input').value === '77001234567890'`,
    check: `${SET_FORM_SHOWN} && document.querySelector('.set-q').value === '' && !document.getElementById('set-games').classList.contains('hidden') && document.querySelector('.set-form input[aria-label="Name"]').value === 'Obby Rush'` },
  { name: "set-register-keep", query: "view=settings&refused=1", size: WINDOW, ready: SET_READY,
    then: `new Promise((r) => { ${SET_GO_REFUSED}; const t = setInterval(() => { const p = document.querySelector('.set-form input'); if (p && p.value === '77001234567890' && document.activeElement === p) { clearInterval(t); document.querySelector('.set-index [data-sec="auto"]').click(); let last = -1; const u = setInterval(() => { const l = document.querySelector('.set-list'); if (l.scrollTop === last && l.scrollTop > 0) { clearInterval(u); window.__keptTop = l.scrollTop; document.querySelector('#set-auto .tog').click(); r(); } last = l.scrollTop; }, 120); } }, 50); })`,
    settle: "window.__keptTop !== undefined && document.querySelector('#set-auto .tog.off')",
    check: "Math.abs(document.querySelector('.set-list').scrollTop - window.__keptTop) < 2 && document.querySelector('.set-index .on')?.dataset.sec === 'auto' && document.activeElement !== document.querySelector('.set-form input') && document.querySelector('.set-form input').value === '77001234567890'" },
);

// Registering with a preview (Spec 16/12/26, section 1): a pasted roblox.com link shows the game's
// card (icon, name, creator, universe) and fills Name; each registered game has its icon and an
// Open in Roblox button that asks the app for that place's page
const typePlace = (text) => `(() => { const p = document.querySelector('.set-form input'); p.focus(); p.value = ${JSON.stringify(text)}; p.dispatchEvent(new Event('input')); })()`;
const nameField = "document.querySelector('.set-form input:nth-child(2)')";
const FOUND_CARD = "(() => { const c = document.querySelector('.game-card.found img'); if (c) c.closest('.game-card').scrollIntoView({ block: 'end' }); return !!c; })()";
const ROWS_DRAWN = "document.querySelectorAll('#set-games .place .game-icon img').length === 3 && [...document.querySelectorAll('#set-games .place .btn')].filter((b) => b.textContent === 'Open in Roblox').length === 3";
SHOTS.push(
  { name: "set-game-card", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("https://www.roblox.com/games/55501234567890/Tower-Tycoon?gameSetTypeId=1")}`,
    settle: setStill("document.querySelector('.game-card.found img')"),
    check: `${ROWS_DRAWN} && document.querySelector('.game-card b').textContent === 'Tower Tycoon' && document.querySelector('.game-card').textContent.includes('by Brick Forge Games') && document.querySelector('.game-card').textContent.includes('universe 7055566677') && ${nameField}.value === 'Tower Tycoon' && ${SET_NO_BRAND}` },
  { name: "set-pt-game-card", query: "view=settings&lang=pt", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("roblox.com/pt/games/55501234567890/")}`,
    settle: setStill("document.querySelector('.game-card.found img')"),
    check: `document.querySelector('.game-card').textContent.includes('de Brick Forge Games') && [...document.querySelectorAll('#set-games .place .btn')].filter((b) => b.textContent === 'Abrir no Roblox').length === 3` },
  // A name the user typed is kept; the card still shows the game
  { name: "set-game-card-typed", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${nameField}.value = 'My test'; ${nameField}.dispatchEvent(new Event('input')); ${typePlace("55501234567890")}`,
    settle: setStill("document.querySelector('.game-card.found')"), check: `${nameField}.value === 'My test'` },
  // A private or unpublished game (a new user's first place): its name and creator, marked private
  // (the card sits under the fold at the window's size: scrolled into view)
  { name: "set-game-card-private", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("66601234567890")}`, settle: setStill(FOUND_CARD),
    check: `document.querySelector('.game-card b').textContent === 'My First Game' && document.querySelector('.game-card').textContent.includes('by NewDev · Private game') && ${nameField}.value === 'My First Game'` },
  { name: "set-pt-game-card-private", query: "view=settings&lang=pt", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("66601234567890")}`, settle: setStill(FOUND_CARD),
    check: "document.querySelector('.game-card').textContent.includes('de NewDev · Jogo privado')" },
  { name: "set-game-card-unknown", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("404404")}`, settle: setStill("document.querySelector('.game-card.unknown')"),
    check: `document.querySelector('.game-card').textContent.includes('Roblox has no place 404404') && ${nameField}.value === ''` },
  { name: "set-game-card-offline", query: "view=settings&gameOffline=1", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("55501234567890")}`, settle: setStill("document.querySelector('.game-card.offline')"),
    check: "document.querySelector('.game-card').textContent.includes('Could not reach Roblox')" },
  { name: "set-game-card-bad", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("roblox.com.evil.com/games/123")}`, settle: setStill("document.querySelector('.game-card.bad')"),
    check: "document.querySelector('.game-card').textContent.includes('Paste a place id or a roblox.com/games link')" },
  // The second game's button opens the second game's page, and nothing else is asked
  { name: "set-game-open", query: "view=settings", size: WINDOW, ready: `${SET_READY} && ${ROWS_DRAWN}`,
    then: `${setClick("games")}; [...document.querySelectorAll('#set-games .place .btn')].filter((b) => b.textContent === 'Open in Roblox')[1].click()`,
    settle: setStill(setCalled("c === 'open_game'")),
    check: `window.__harness.calls.filter((c) => c.command === 'open_game').map((c) => c.args.placeId).join() === '138530444532741'` },
  { name: "set-game-card-820", query: "view=settings", size: SMALL, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("https://web.roblox.com/games/55501234567890/Tower-Tycoon/")}`,
    settle: setStill("document.querySelector('.game-card.found img')"), check: ROWS_DRAWN },
);

// A hub left running by the previous install (&oldHubApis=1: no /api/game-info, no linked games,
// /api/registry takes only an id). The card says the hub needs a restart instead of blaming
// Roblox, a pasted link still registers (the app sends its id), the linked games field is one
// line, and once the restarted hub lists both capabilities the field comes back by itself
const OLD_CARD = "(() => { const c = document.querySelector('.game-card:not(.pending):not(.hidden)'); if (c) c.scrollIntoView({ block: 'end' }); return !!c; })()";
const LINK_SHOWN = "(() => { const p = document.querySelectorAll('.apanel')[1]; const ok = !!p && !!p.querySelector('.elink'); if (ok) document.getElementById('atab-errors').click(); return ok; })()";
SHOTS.push(
  { name: "old-hub-card", query: "view=settings&oldHubApis=1", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("https://www.roblox.com/games/55501234567890/Tower-Tycoon")}`, settle: setStill(OLD_CARD),
    check: "document.querySelector('.game-card.restart') && document.querySelector('.game-card').textContent.includes('Restart hub') && !document.querySelector('.game-card').textContent.includes('Roblox') && document.querySelectorAll('#set-games .game-icon img').length === 0" },
  { name: "old-hub-card-pt-820", query: "view=settings&oldHubApis=1&lang=pt", size: SMALL, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("roblox.com/pt/games/55501234567890/")}`, settle: setStill(OLD_CARD),
    check: "document.querySelector('.game-card.restart') && document.querySelector('.game-card').textContent.includes('Reiniciar hub')" },
  { name: "old-hub-register-link", query: "view=settings&oldHubApis=1&picked=E:%5CDev%5CTowerTycoon", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("https://www.roblox.com/games/55501234567890/Tower-Tycoon")}; document.querySelector('.set-form input:nth-child(2)').value = 'Tower Tycoon'; [...document.querySelectorAll('.set-form .btn')].find((b) => b.textContent === 'Choose folder').click(); setTimeout(() => [...document.querySelectorAll('.set-form .btn')].find((b) => b.textContent === 'Register').click(), 300)`,
    settle: setStill(setCalled("c === 'hub_post' && a.path === '/api/registry'")),
    check: "(() => { const c = window.__harness.calls.filter((x) => x.command === 'hub_post' && x.args.path === '/api/registry'); return c.length === 1 && c[0].args.body.placeId === '55501234567890' && window.__harness.hubState().state.places.some((p) => p.placeId === '55501234567890'); })()" },
  { name: "old-hub-linked", query: "view=analysis&oldHubApis=1", size: WINDOW, ready: LINK_SHOWN,
    check: "!document.querySelector('.elink input') && document.querySelector('.elink').textContent.includes('Restart hub')" },
  { name: "old-hub-linked-restarted", query: "view=analysis&oldHubApis=1", size: WINDOW, ready: LINK_SHOWN,
    then: "(() => { const s = window.__harness.hubState(); s.state.capabilities.push('game-info', 'linked-errors'); window.__harness.emit('hub-state', s); })()",
    settle: "(() => { const ok = !!document.querySelector('.elink input'); if (ok) document.getElementById('atab-errors').click(); return ok; })()",
    check: "!document.querySelector('.elink').textContent.includes('Restart hub')" },
);

// A folder another place has (Quack Lab's, in the example data) given to a new place: the question,
// from Settings and from Set up over its dialog, and its answers. Keeping (the button, Esc) posts nothing
// and leaves the form as typed; moving posts the registration with move, and Quack Lab leaves the list
const MOVE_ASK = "document.querySelector('#movePlace .options')";
const moveForm = `${setClick("games")}; ${typePlace("55501234567890")}; ${nameField}.value = 'Tower Test'; [...document.querySelectorAll('.set-form .btn')][0].click(); setTimeout(() => [...document.querySelectorAll('.set-form .btn')].at(-1).click(), 300)`;
const moveThen = (js) => `${moveForm}; await new Promise((r) => setTimeout(r, 900)); ${js}`;
const registryPosts = "window.__harness.calls.filter((c) => c.command === 'hub_post' && c.args.path === '/api/registry')";
const MOVE_FITS = `(() => { const d = document.querySelector('#movePlace .dialog'); const r = d.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && d.scrollHeight <= d.clientHeight + 1 && document.activeElement === document.querySelector('#movePlace .option.keep') && ${registryPosts}.length === 0; })()`;
const MOVE_KEPT = `!document.querySelector('#movePlace') && ${registryPosts}.length === 0 && ${nameField}.value === 'Tower Test' && window.__harness.hubState().state.places.some((p) => p.name === 'Quack Lab')`;
const moveQuery = "view=settings&picked=E:%5CDev%5CQuackLab";
SHOTS.push(
  { name: "move-ask", query: moveQuery, size: WINDOW, ready: SET_READY, then: moveForm, settle: MOVE_ASK, check: MOVE_FITS },
  { name: "move-ask-pt-820", query: `${moveQuery}&lang=pt`, size: SMALL, ready: SET_READY, then: moveForm, settle: MOVE_ASK, check: MOVE_FITS },
  { name: "move-keep", query: moveQuery, size: WINDOW, ready: SET_READY, then: `(async () => { ${moveThen("document.querySelector('#movePlace .option.keep').click(); window.__answered = true")} })()`, settle: "window.__answered", check: MOVE_KEPT },
  { name: "move-esc", query: moveQuery, size: WINDOW, ready: SET_READY, then: `(async () => { ${moveThen("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.__answered = true")} })()`, settle: "window.__answered", check: MOVE_KEPT },
  { name: "move-go", query: moveQuery, size: WINDOW, ready: SET_READY, then: `(async () => { ${moveThen("document.querySelector('#movePlace .option.take').click()")} })()`, settle: `${registryPosts}.length && document.querySelector('.toast.success')`,
    check: `(() => { const c = ${registryPosts}; const p = window.__harness.hubState().state.places; return c.length === 1 && c[0].args.body.move === true && c[0].args.body.placeId === '55501234567890' && !p.some((x) => x.name === 'Quack Lab') && p.some((x) => x.name === 'Tower Test') && document.querySelector('.toast.success').textContent.includes('Connect'); })()` },
  { name: "move-setup", query: "choice=setup&picked=E:%5CDev%5CQuackLab", size: WINDOW, ready: "document.querySelectorAll('#choice .setup-option').length === 1",
    then: "[...document.querySelectorAll('#choice .btn')].find((b) => b.textContent === 'Choose folder').click(); setTimeout(() => document.querySelector('#choice .btn.yellow').click(), 300)", settle: MOVE_ASK,
    check: `${MOVE_FITS} && !!document.querySelector('#choice') && !window.__harness.calls.some((c) => c.command === 'make_folder')` },
);

// The same older hub while an app update waits (&update=1.0.41): the Restart hub bar gives way to
// Install and restart (main.js renderUpdate), and installing restarts the hub (main.rs
// finish_update), so the two lines name that button instead of one the window does not show
const INSTALL_BAR = "!document.getElementById('appUpdate').classList.contains('hidden') && document.getElementById('hubUpdate').classList.contains('hidden')";
SHOTS.push(
  { name: "old-hub-update-card", query: "view=settings&oldHubApis=1&update=1.0.41", size: WINDOW, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("https://www.roblox.com/games/55501234567890/Tower-Tycoon")}`, settle: setStill(OLD_CARD),
    check: `${INSTALL_BAR} && document.querySelector('.game-card.restart').textContent.includes('"Install and restart"') && !document.querySelector('.game-card').textContent.includes('Restart hub')` },
  { name: "old-hub-update-card-pt-820", query: "view=settings&oldHubApis=1&update=1.0.41&lang=pt", size: SMALL, ready: SET_READY,
    then: `${setClick("games")}; ${typePlace("roblox.com/pt/games/55501234567890/")}`, settle: setStill(OLD_CARD),
    check: `${INSTALL_BAR} && document.querySelector('.game-card.restart').textContent.includes('"Instalar e reiniciar"') && !document.querySelector('.game-card').textContent.includes('Reiniciar hub')` },
  { name: "old-hub-update-linked", query: "view=analysis&oldHubApis=1&update=1.0.41", size: WINDOW, ready: LINK_SHOWN,
    check: `${INSTALL_BAR} && document.querySelector('.elink').textContent.includes('"Install and restart"') && !document.querySelector('.elink').textContent.includes('Restart hub')` },
  // The update arrives with the screen open: the line follows the bar on the next state tick, and
  // the screen is not drawn again (a half-typed register form would be lost)
  { name: "old-hub-update-arrives", query: "view=analysis&oldHubApis=1", size: WINDOW, ready: LINK_SHOWN,
    then: "(() => { window.__sameLink = document.querySelector('.elink'); window.__harness.emit('update-ready', { version: '1.0.41' }); window.__harness.emit('hub-state', window.__harness.hubState()); })()",
    settle: `(() => { const ok = ${INSTALL_BAR} && document.querySelector('.elink')?.textContent.includes('"Install and restart"'); if (ok) document.getElementById('atab-errors').click(); return ok; })()`,
    check: "document.querySelector('.elink') === window.__sameLink && !document.querySelector('.elink').textContent.includes('Restart hub')" },
);

// The Analysis screen's three tabs (17/12/26): Findings, Production errors and Runs on its own over
// the view's scroll, one card shown at a time. Each tab at the window's size, the smallest one and
// in Portuguese; the tab row still on screen at the view's end; the counts the rail's number split
// in two (the errors summed over the own and the linked games); the linked games field over the
// per-game tabs and the list; the pick kept across the screen's redraws; the arrow keys
const ATABS_READY = "document.querySelectorAll('.atabs .atab').length === 3 && document.querySelectorAll('.frow').length > 1";
const atabsShown = (name) => `(() => { const tabs = [...document.querySelectorAll('.atabs .atab')]; const on = tabs.filter((b) => b.classList.contains('on'));
  const shown = [...document.querySelectorAll('[role=tabpanel]')].filter((p) => p.getClientRects().length);
  const row = document.querySelector('.atabs').getBoundingClientRect(); const view = document.querySelector('.view.analysis').getBoundingClientRect();
  return document.querySelector('.atabs').getAttribute('role') === 'tablist' && on.length === 1 && on[0].id === 'atab-${name}' && on[0].getAttribute('aria-selected') === 'true' && on[0].tabIndex === 0
    && tabs.filter((b) => b !== on[0]).every((b) => b.getAttribute('aria-selected') === 'false' && b.tabIndex === -1)
    && shown.length === 1 && shown[0].id === 'apanel-${name}' && shown[0].getAttribute('aria-labelledby') === 'atab-${name}'
    && row.bottom <= view.top && row.top >= 0 && document.querySelector('.atabs').scrollWidth <= document.querySelector('.atabs').clientWidth + 1; })()`;
/** A tab's count as shown (0 with none), and the rail's number */
const atabCount = (name) => `(+document.querySelector('#atab-${name} .atab-count:not(.hidden)')?.textContent || 0)`;
const RAIL = "(+document.getElementById('analysisBadge').textContent || 0)";
/** The tab row on screen with the view scrolled to its end: it never scrolls away */
const ATABS_STAY = "(() => { const v = document.querySelector('.view.analysis'); v.scrollTop = 1e6; return document.querySelector('.atabs').getBoundingClientRect().bottom <= v.getBoundingClientRect().top; })()";
const atabClick = (name) => `document.getElementById('atab-${name}').click()`;
const LINK_FIRST = "(() => { const p = document.getElementById('apanel-errors'); const top = (sel) => p.querySelector(sel).getBoundingClientRect().top;"
  + " return top('.panel-top') < top('.elink') && top('.elink') < top('.etabs') && top('.etabs') < top('.alist') && p.querySelector('.elink input').getBoundingClientRect().bottom <= innerHeight; })()";
SHOTS.push(
  ...[["", WINDOW, ""], ["-820", SMALL, ""], ["-pt-820", SMALL, "&lang=pt"]].flatMap(([size, box, lang]) => [
    { name: `atabs-findings${size}`, query: `view=analysis&linked=1${lang}`, size: box, ready: `${ATABS_READY} && document.querySelectorAll('.etabs .etab').length === 2`,
      check: `${atabsShown("findings")} && ${atabCount("findings")} === 2 && ${atabCount("errors")} === 3 && ${atabCount("findings")} + ${atabCount("errors")} === ${RAIL} && !document.querySelector('#atab-auto .atab-count:not(.hidden)')
        && document.getElementById('atab-auto').textContent === '${lang ? "Roda sozinho" : "Runs on its own"}' && document.getElementById('atab-errors').getAttribute('aria-label') === '${lang ? "Erros em produção" : "Production errors"} (3)'` },
    { name: `atabs-errors${size}`, query: `view=analysis&linked=1${lang}`, size: box, ready: `${ATABS_READY} && document.querySelectorAll('.etabs .etab').length === 2`,
      then: atabClick("errors"), settle: atabsShown("errors"), check: `${atabsShown("errors")} && ${LINK_FIRST}` },
    { name: `atabs-auto${size}`, query: `view=analysis${lang}`, size: box, ready: ATABS_READY,
      then: atabClick("auto"), settle: `${atabsShown("auto")} && document.querySelectorAll('#apanel-auto .field').length === 6`,
      check: `${atabsShown("auto")} && ${ATABS_STAY}` },
  ]),
  // An older hub (no linked games): its restart line takes the field's place, at the card's top
  { name: "atabs-errors-old-hub", query: "view=analysis&oldHubApis=1", size: WINDOW, ready: LINK_SHOWN,
    check: `${atabsShown("errors")} && document.querySelector('#apanel-errors .elink [data-restart]') && document.querySelector('#apanel-errors .elink').getBoundingClientRect().top < document.querySelector('#apanel-errors .alist').getBoundingClientRect().top` },
  // No new error and no finding: no count on either tab, and Findings still opens first
  { name: "atabs-no-counts", query: "view=analysis&place=138530444532741", size: WINDOW, ready: "document.querySelectorAll('.alist .empty').length === 2",
    check: `${atabsShown("findings")} && !document.querySelector('.atab-count:not(.hidden)')` },
  // New errors and no finding: still Findings first (no jump), the errors tab carrying its count
  { name: "atabs-errors-only", query: "view=analysis", size: WINDOW, ready: ATABS_READY,
    then: `window.__QUACK_FIXTURES.analysis.findings = []; window.__harness.go('output'); setTimeout(() => window.__harness.go('analysis'), 100)`,
    settle: "document.querySelectorAll('.atabs .atab').length === 3 && !document.querySelector('#atab-findings .atab-count:not(.hidden)') && document.querySelector('#apanel-findings .empty')",
    check: `${atabsShown("findings")} && ${atabCount("errors")} === 1` },
  // The pick survives the redraws the screen already does: the language, and a toggle of its own
  { name: "atabs-kept-language", query: "view=analysis", size: WINDOW, ready: ATABS_READY,
    then: `${atabClick("auto")}; window.__oldRow = document.querySelector('.atabs'); window.__TAURI__.core.invoke('set_settings', { language: 'pt' })`,
    settle: "document.querySelector('.atabs') !== window.__oldRow && document.getElementById('atab-auto')?.textContent === 'Roda sozinho'",
    check: atabsShown("auto") },
  { name: "atabs-kept-toggle", query: "view=analysis", size: WINDOW, ready: `${ATABS_READY} && document.querySelectorAll('#apanel-auto .field').length === 6`,
    then: `${atabClick("auto")}; window.__oldRow = document.querySelector('.atabs'); document.querySelector('#apanel-auto .tog').click()`,
    settle: "document.querySelector('.atabs') !== window.__oldRow && document.querySelectorAll('#apanel-auto .field').length === 6",
    check: `${atabsShown("auto")} && window.__harness.calls.some((c) => c.command === 'hub_post' && c.args.path === '/api/automation')` },
  // Another game and back: the same tab
  { name: "atabs-kept-game", query: "view=analysis", size: WINDOW, ready: ATABS_READY,
    then: `${atabClick("errors")}; window.__harness.go('analysis', '138530444532741')`,
    settle: "document.querySelector('.head h1')?.textContent === 'PA' && document.querySelectorAll('.atabs .atab').length === 3",
    check: atabsShown("errors") },
  // The arrows, Home and End move between the tabs and focus the one picked
  { name: "atabs-keys", query: "view=analysis", size: WINDOW, ready: ATABS_READY,
    then: `(() => { const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); const seen = [];
      document.getElementById('atab-findings').focus();
      for (const k of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'Home', 'End']) { key(k); seen.push(document.activeElement.id + ':' + document.querySelector('.atab.on').id); }
      window.__keys = seen.join(','); })()`,
    settle: "!!window.__keys",
    check: `window.__keys === 'atab-errors:atab-errors,atab-auto:atab-auto,atab-findings:atab-findings,atab-auto:atab-auto,atab-findings:atab-findings,atab-auto:atab-auto' && ${atabsShown("auto")}` },
);

// The model pill says the menu's name for the model ("Opus"), or the default with none known; an
// older hub's single infraWaitSec still draws the queue card
SHOTS.push(
  { name: "set-ai-model", query: "view=settings", size: WINDOW, ready: SET_READY, then: setClick("ai"), settle: setStill("true"),
    check: "document.querySelector('#set-ai button.pill').textContent === 'Opus ▾'" },
  { name: "set-ai-nomodel", query: "view=settings&ai=nomodel", size: WINDOW, ready: SET_READY, then: setClick("ai"), settle: setStill("true"),
    check: "document.querySelector('#set-ai button.pill').textContent === 'Default ▾'" },
  { name: "set-queue-old", query: "view=settings&qsOld=1", size: WINDOW, ready: SET_READY, then: setClick("queue"), settle: setStill("true"),
    check: "document.querySelectorAll('#set-queue .field').length === 13 && document.querySelector('#set-queue input[aria-label=\"Waits between infra tries (s, comma)\"]').value === '15'" },
);

/**
 * The title bar (the main window has no Windows frame, 04/12/26). A point "drags" when Tauri's own
 * drag script would start a drag there (tauri 2.12 src/window/scripts/drag.js, isDragRegion, run
 * on the element under the point and its parents): the bar's empty area and the brand do, a tab,
 * a window button or a dialog does not. Read with elementFromPoint, so whatever covers a point
 * (a dialog's dim) is what answers. Also used by real-window.mjs, on the real window's page.
 */
export const TITLEBAR_PROBE = `(() => {
  const CLICKABLE = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY']);
  const ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option']);
  const clickable = (el) => CLICKABLE.has(el.tagName) || (el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false') || (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') || ROLES.has(el.getAttribute('role'));
  const drags = (target) => {
    for (let el = target; el; el = el.parentElement) {
      const attr = el.getAttribute('data-tauri-drag-region');
      if (clickable(el) && attr === null) return false;
      if (attr === null) continue;
      if (attr === 'false') return false;
      if (attr === 'deep') return true;
      if (attr === '' || attr === 'true') return el === target;
    }
    return false;
  };
  const at = (x, y) => document.elementFromPoint(x, y);
  const mid = (el) => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const buttons = [...document.querySelectorAll('.topbar .window-controls button')];
  const barEl = document.querySelector('.topbar');
  const bar = barEl.getBoundingClientRect();
  const controls = document.querySelector('.topbar .window-controls').getBoundingClientRect();
  const shortcuts = document.querySelector('.topbar .rail').getBoundingClientRect();
  const brand = document.querySelector('.topbar .brand .word');
  const rail = [...document.querySelectorAll('.rail .navlink')];
  const dialog = document.querySelector('.overlay .dialog');
  const d = dialog?.getBoundingClientRect();
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  // Empty bar: between the shortcuts and the buttons, half way down the bar. With a dialog open the
  // page is under its dim and the kit's window layer drags the whole bar but the buttons
  const gap = [(shortcuts.right + controls.left) / 2, bar.top + bar.height / 2];
  // A button's centre lands on a window button at the same place in its set: the bar's own, or
  // with a dialog open the layer's copy laid exactly over it (and it is that one, then)
  const layer = document.querySelector('.window-layer:not(.hidden)');
  const hitAt = (b, i) => { const hit = at(...mid(b))?.closest('.window-controls button'); return !!hit && [...hit.parentElement.children].indexOf(hit) === i && (layer ? layer.contains(hit) : hit === b); };
  const [b0, b1] = buttons.map((b) => b.getBoundingClientRect());
  // With the layer shown: its drag area is the bar's rect, and each copy lies on its original
  const same = (a, b) => ['left', 'top', 'width', 'height'].every((k) => Math.abs(a[k] - b[k]) <= 0.5);
  const copies = layer ? [...layer.querySelectorAll('.window-controls button')] : [];
  // The navigation tabs must fit before the shortcuts and stay clickable.
  const tabs = [...document.querySelectorAll('.topbar .fita-tabs button')];
  return {
    labels: buttons.map((b) => b.getAttribute('aria-label')),
    titles: buttons.map((b) => b.title),
    maxState: buttons[1]?.dataset.state,
    buttonsHit: buttons.map(hitAt),
    buttonsDrag: buttons.map((b) => drags(at(...mid(b)))),
    // The gap between two window buttons drags, as on Windows' own title bar
    controlsGapDrags: drags(at((b0.right + b1.left) / 2, (b0.top + b0.bottom) / 2)),
    layerShown: !!layer,
    layerExact: layer ? same(layer.querySelector('.window-layer-drag').getBoundingClientRect(), bar) && copies.length === 3 && copies.every((c, i) => same(c.getBoundingClientRect(), buttons[i].getBoundingClientRect())) : null,
    // The covered buttons are out of the tab order while their copies show, and only then
    ownInert: !!barEl.querySelector(':scope > .window-controls').inert,
    gapDrags: controls.left - shortcuts.right >= 4 && drags(at(...gap)),
    brandDrags: drags(at(...mid(brand))),
    tabsFit: tabs.length === 3 && tabs.every((t) => t.getBoundingClientRect().right <= shortcuts.left && (layer || !drags(at(...mid(t))))),
    // The rail is the page's: no icon drags the window, and the gear (never disabled) answers its
    // own click (under a dialog's dim, nothing of the page does)
    railDrag: !layer && rail.map((n) => drags(at(...mid(n)))).some(Boolean),
    railHit: at(...mid(rail[rail.length - 1]))?.closest('.navlink') === rail[rail.length - 1],
    railCount: rail.length,
    inView: controls.right <= innerWidth && controls.top >= 0 && controls.bottom <= bar.bottom,
    clearOfTools: controls.left >= shortcuts.right,
    // Every icon of the rail shows whole, the gear at its foot included
    railFits: (() => { const r = document.querySelector('.rail'); return rail.every((n) => { const b = n.getBoundingClientRect(); const o = r.getBoundingClientRect(); return b.top >= o.top && b.bottom <= o.bottom && b.left >= o.left && b.right <= o.right; }); })(),
    iconPx: buttons.map((b) => b.querySelector('svg')?.getBoundingClientRect().width),
    rootPx: parseFloat(getComputedStyle(document.documentElement).fontSize),
    dialog: dialog ? { top: d.top, barBottom: bar.bottom, clearOfButtons: !overlaps(d, controls), bandDrags: drags(at(Math.max(4, d.left / 2), bar.top + bar.height / 2)) && drags(at(innerWidth * 0.4, 4)) } : null,
  };
})()`;
const TITLEBAR_OK = "(p.buttonsHit.every(Boolean) && p.buttonsHit.length === 3 && !p.buttonsDrag.some(Boolean) && p.controlsGapDrags && p.gapDrags && p.brandDrags && p.tabsFit && !p.railDrag && p.railCount === 7"
  + " && (p.dialog ? !p.railHit && p.layerShown && p.layerExact && p.ownInert : p.railHit && !p.layerShown && !p.ownInert) && p.inView && p.clearOfTools && p.railFits)";
const titlebar = (extra = "true") => `(() => { const p = ${TITLEBAR_PROBE}; window.__titlebar = p; return ${TITLEBAR_OK} && (${extra}); })()`;
const winBtn = (i) => `document.querySelectorAll('.topbar .window-controls button')[${i}]`;
const labels = (...l) => `p.labels.join() === '${l.join()}' && p.titles.join() === '${l.join()}'`;
SHOTS.push(
  // The bar at the window's size, the minimum, a big screen; its buttons and drag areas read by point
  { name: "titlebar", query: "", size: WINDOW, ready: WAIT_LOG, check: titlebar(`${labels("Minimize", "Maximize", "Close")} && p.maxState === 'maximize' && p.railHit`) },
  { name: "titlebar-820", query: "", size: SMALL, ready: WAIT_LOG, check: titlebar("p.railHit") },
  // The longest tab names (Portuguese) at the minimum, beside the buttons
  { name: "titlebar-pt-820", query: "lang=pt", size: SMALL, ready: WAIT_LOG, check: titlebar(`${labels("Minimizar", "Maximizar", "Fechar")} && p.railHit`) },
  // In rem, the icons grow with the window: 0.75rem at the root size
  { name: "titlebar-1920", query: "", size: BIG, ready: WAIT_LOG, check: titlebar("p.rootPx > 20 && p.iconPx.every((w) => Math.abs(w - 0.75 * p.rootPx) < 0.5)") },
  { name: "titlebar-pt", query: "lang=pt", size: WINDOW, ready: WAIT_LOG, check: titlebar(labels("Minimizar", "Maximizar", "Fechar")) },
  // A language change relabels the buttons without a reload
  { name: "titlebar-pt-switch", query: "", size: WINDOW, ready: WAIT_LOG, then: "window.__TAURI__.core.invoke('set_settings', { language: 'pt' })",
    settle: `${winBtn(2)}.title === 'Fechar'`, check: titlebar(labels("Minimizar", "Maximizar", "Fechar")) },
  // Dev, a window button focused: the landed kit's focus ring is the text colour, in both flavors
  // (Quackify b47177e: the brand on light themes was 1.6:1); the page's brand is the shared amber
  // (Astra 6.3, 19/12/26) and the Dev tag shows beside the name
  { name: "titlebar-dev", query: "flavor=dev", size: WINDOW, ready: `${WAIT_LOG} && document.documentElement.classList.contains('dev')`, then: `${winBtn(1)}.focus()`,
    settle: `document.activeElement === ${winBtn(1)}`, check: titlebar(`getComputedStyle(${winBtn(1)}).outlineColor === 'rgb(245, 245, 247)' && getComputedStyle(document.documentElement).getPropertyValue('--brand-400').trim() === '#ffbe32' && getComputedStyle(document.querySelector('.topbar .brand'), '::after').content === '"Dev"'`) },
  // Hovered: lit neutral; close: red, white icon
  { name: "titlebar-hover", query: "", size: WINDOW, ready: WAIT_LOG, hover: ".topbar .window-controls button:nth-child(1)",
    check: titlebar(`${winBtn(0)}.matches(':hover') && getComputedStyle(${winBtn(0)}).backgroundColor !== getComputedStyle(${winBtn(1)}).backgroundColor`) },
  { name: "titlebar-close-hover", query: "", size: WINDOW, ready: WAIT_LOG, hover: ".topbar .window-controls .close",
    check: titlebar(`getComputedStyle(${winBtn(2)}).backgroundColor === 'rgb(229, 72, 77)' && getComputedStyle(${winBtn(2)}).color === 'rgb(255, 255, 255)'`) },
  // Maximise through the button's own click: the window says it is maximised on its resize, and
  // the button turns into Restore; a second click restores it
  { name: "titlebar-maximized", query: "", size: WINDOW, ready: WAIT_LOG, then: `${winBtn(1)}.click()`, settle: `${winBtn(1)}.dataset.state === 'restore'`,
    check: titlebar(`${labels("Minimize", "Restore", "Close")} && window.__harness.winState.maximized && window.__harness.windowCalls.join() === 'toggleMaximize'`) },
  { name: "titlebar-maximized-pt", query: "lang=pt", size: WINDOW, ready: WAIT_LOG, then: `${winBtn(1)}.click()`, settle: `${winBtn(1)}.dataset.state === 'restore'`,
    check: titlebar(labels("Minimizar", "Restaurar", "Fechar")) },
  { name: "titlebar-restored", query: "", size: WINDOW, ready: WAIT_LOG,
    then: `${winBtn(1)}.click(); new Promise((r) => { const t = setInterval(() => { if (${winBtn(1)}.dataset.state === 'restore') { clearInterval(t); ${winBtn(1)}.click(); r(); } }, 30); })`,
    settle: `window.__harness.windowCalls.length === 2 && ${winBtn(1)}.dataset.state === 'maximize'`,
    check: titlebar(`${labels("Minimize", "Maximize", "Close")} && !window.__harness.winState.maximized`) },
  // Two maximise reads answered out of order: a slow one (asked before the click, the window not
  // maximised) lands after the click's own; the icon keeps the newest answer, Restore
  { name: "titlebar-max-out-of-order", query: "", size: WINDOW, ready: WAIT_LOG,
    then: `window.__harness.winState.slowNextRead = 400; window.__harness.winResize(); setTimeout(() => ${winBtn(1)}.click(), 60); window.__oooAt = Date.now()`,
    settle: "Date.now() - window.__oooAt > 900",
    check: titlebar(`${labels("Minimize", "Restore", "Close")} && p.maxState === 'restore' && window.__harness.winState.maximized`) },
  // Minimise and close call the window's own (close is the frame's: main.rs hides it to the tray)
  { name: "titlebar-min-close", query: "", size: WINDOW, ready: WAIT_LOG, then: `${winBtn(0)}.click(); ${winBtn(2)}.click()`,
    settle: "window.__harness.windowCalls.join() === 'minimize,close'", check: "!window.__harness.calls.some((c) => ['quit', 'hide_window'].includes(c.command))" },
  // Every state of the window draws the bar: no hub, no games
  { name: "titlebar-offline", query: "offline=1", size: WINDOW, ready: "document.querySelector('.offline')", check: titlebar() },
  { name: "titlebar-no-games", query: "noGames=1", size: WINDOW, ready: "document.querySelector('.connect .btn')", check: titlebar() },
  // A dialog's dim covers the bar: the buttons stay above it and clickable, the band above the
  // dialog drags the window, the tabs under the dim cannot be reached, and the dialog keeps out of
  // the band and clear of the buttons. At the minimum with a long write too
  ...[
    ["approval", "approval=1", "document.querySelector('#approval textarea')", WINDOW],
    ["approval-long-820", "approval=1&approvalLong=1", "document.querySelector('#approval textarea')", SMALL],
    ["choice", "choice=folder", "document.querySelector('#choice .parties')", WINDOW],
    ["setup-820", "choice=setup&setupExisting=1", "document.querySelectorAll('#choice .setup-option').length === 4", SMALL],
  ].map(([name, query, ready, size]) => ({ name: `titlebar-dialog-${name}`, query, size, ready,
    check: titlebar("!p.railHit && p.dialog && p.dialog.top >= p.dialog.barBottom - 0.5 && p.dialog.clearOfButtons && p.dialog.bandDrags") })),
  { name: "titlebar-dialog-ai", query: "view=settings", size: WINDOW, ready: "document.querySelectorAll('.card').length > 5",
    then: "[...document.querySelectorAll('button')].find((b) => b.textContent === 'Connect to AI').click()", settle: "document.querySelectorAll('#aiConnect .ai-option').length > 2",
    check: titlebar("!p.railHit && p.dialog && p.dialog.top >= p.dialog.barBottom - 0.5 && p.dialog.clearOfButtons && p.dialog.bandDrags") },
  // The buttons work with a dialog open: close through the click of the button that is under the
  // close button's centre (the layer's copy), and the dialog stays open
  { name: "titlebar-dialog-close", query: "approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')",
    then: `(() => { const r = ${winBtn(2)}.getBoundingClientRect(); const b = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).closest('button'); window.__closeFromLayer = !!b.closest('.window-layer'); b.click(); })()`,
    settle: "window.__harness.windowCalls.join() === 'close'", check: "window.__closeFromLayer && document.querySelector('#approval')" },
  // The layer's copies speak the page's language too
  { name: "titlebar-dialog-pt", query: "approval=1&lang=pt", size: WINDOW, ready: "document.querySelector('#approval textarea')",
    check: titlebar("p.dialog && [...document.querySelectorAll('.window-layer .window-controls button')].map((b) => b.getAttribute('aria-label')).join() === 'Minimizar,Maximizar,Fechar'") },
  // The dialog answered: the layer goes with it, and the bar is the bar again
  { name: "titlebar-dialog-gone", query: "approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')",
    then: "document.querySelector('#approval .btn.yellow').click()", settle: "!document.querySelector('#approval')", check: titlebar("!p.dialog") },
  // Each window button is reached once by Tab, with a dialog open (the covered originals are
  // inert, their copies take the turn) and without one
  ...[["", "", WAIT_LOG], ["-dialog", "approval=1", "document.querySelector('#approval textarea')"], ["-dialog-820", "choice=setup&setupExisting=1", "document.querySelectorAll('#choice .setup-option').length === 4"]].map(([name, query, ready]) => ({
    name: `titlebar-tab${name}`, query, size: name.endsWith("820") ? SMALL : WINDOW, ready, tab: true,
    check: `(() => { const wc = window.__tabSeen.filter((e) => e?.closest?.('.window-controls')); const l = wc.map((e) => e.getAttribute('aria-label')); return l.join() === 'Minimize,Maximize,Close' && wc.every((e) => ${name ? "!!e.closest('.window-layer')" : "!e.closest('.window-layer')"}); })()` })),
);

// The shell in the new layout (04/12/26): the rail, the games panel, the big title, the numbers
// and the log, read for overflow and clipped text at every size, and each state of the window
const SHELL_PROBE = `(() => {
  const fits = (n) => n.scrollWidth <= n.clientWidth + 1;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const log = document.getElementById('log');
  const main = document.querySelector('.main');
  return {
    page: document.documentElement.scrollWidth <= innerWidth && document.body.scrollWidth <= innerWidth,
    side: [...document.querySelectorAll('.side .game b, .side .label, .side-title, .side-add, .set-index button')].filter((n) => n.getClientRects().length).every(fits),
    head: [...document.querySelectorAll('.head h1, .head-screen, .num .kit-stat-label, .num .kit-stat-value, .meta .pill, .crumb b')].filter((n) => n.getClientRects().length).every(fits),
    main: fits(main) && [...main.querySelectorAll('.top, .nums, .head')].every(fits),
    // Each notice shown (an update, the old hub, the rule for AI): inside the window, its whole
    // text as its tooltip, and its text cut or not (two lines from 660 px high, one below)
    notices: [...document.querySelectorAll('.notices > .update:not(.hidden)')].map((n) => {
      const g = n.querySelector('.grow');
      const lines = Math.round(g.getBoundingClientRect().height / parseFloat(getComputedStyle(g).lineHeight));
      return { id: n.id, inside: fits(n) && n.getBoundingClientRect().right <= innerWidth, titled: !!g.textContent && g.title === g.textContent,
        lines, clipped: g.scrollHeight > g.clientHeight + 1 || g.scrollWidth > g.clientWidth + 1 };
    }),
    tall: innerHeight >= 660,
    logPx: log ? log.clientHeight : null,
    logTall: !log || log.clientHeight >= 7 * rem,
    rail: document.querySelectorAll('.topbar .rail .navlink').length === 7 && document.querySelectorAll('.fita-tabs button').length === 3,
    view: main.dataset.view,
  };
})()`;
/**
 * The shell read whole. `notices`, when given, is how many notices the shot shows: the check fails
 * when it finds another count (an empty list passes nothing). Every notice shown must sit inside
 * the window with its text as its tooltip; in a window 660 px high or more it must also say its
 * whole text in its two lines (below that it is one line, cut, with the tooltip)
 */
const shell = (extra = "true", notices) => `(() => { const s = ${SHELL_PROBE}; window.__shell = s;
  const n = s.notices.every((x) => x.inside && x.titled && (s.tall ? !x.clipped && x.lines <= 2 : x.lines === 1)) && (${notices === undefined ? "true" : `s.notices.length === ${notices}`});
  return s.page && s.side && s.head && s.main && n && s.logTall && s.rail && (${extra}); })()`;
/** A count on a rail icon: shown, its number, and on the icon's top right corner */
const badgeOn = (id, n) => `(() => { const b = document.getElementById('${id}'); const i = b.closest('.navlink').getBoundingClientRect(); const r = b.getBoundingClientRect(); return !b.classList.contains('hidden') && b.textContent === '${n}' && r.right > i.right - r.width && r.top < i.top + r.height && r.left < i.right && r.bottom > i.top; })()`;
const crumbIs = (...parts) => `[...document.querySelectorAll('.crumb > :not(.sep)')].map((n) => n.textContent).join('/') === '${parts.join("/")}'`;
// Merges, Conflict and Analysis in the new layout (task C1, 04/12/26), read in every shot that
// carries `c1: [cards, screen, extra]`: the screen out of the #content frame, its blocks the kit's
// cards straight on the stage (as many as `cards`, none inside another, each with the kit's own
// background, corner and shadow, none past the page's edge), no pill row added, the brand on the
// screen's one main action only, and each screen's own reading. Every count is reported, and a
// reading that expected things fails on finding none
const C1_PROBE = `(() => {
  const content = document.getElementById('content');
  const box = (n) => n.getBoundingClientRect();
  const look = (n) => { const c = getComputedStyle(n); return [c.backgroundColor, c.borderTopLeftRadius, c.boxShadow].join(' / '); };
  const ref = document.body.appendChild(document.createElement('div'));
  ref.className = 'kit-card';
  const kit = look(ref);
  ref.remove();
  // The cards shown: Analysis keeps its three in the page and shows one, under its tab row
  const cards = [...content.querySelectorAll('.kit-card')].filter((n) => n.getClientRects().length);
  const edge = box(content).right;
  const brand = [...content.querySelectorAll('.btn.yellow, .pill.brand')];
  const list = content.querySelector('.mpanel .list');
  const panel = content.querySelector('.mpanel');
  const rows = [...content.querySelectorAll('.mrow')];
  const sides = [...content.querySelectorAll('.cf-side')].map(box);
  const panes = [...content.querySelectorAll('.pane')];
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const lists = [...content.querySelectorAll('.alist')].map((l) => new Set([...l.querySelectorAll('.frow .msg')].map((m) => Math.round(box(m).left))));
  return {
    framed: content.classList.contains('kit-card'),
    cards: cards.length,
    nested: cards.filter((n) => n.parentElement.closest('.kit-card')).length,
    kitLook: cards.length > 0 && cards.every((n) => look(n) === kit),
    looks: [...new Set(cards.map(look))],
    inside: cards.every((n) => box(n).left >= 0 && box(n).right <= Math.min(innerWidth, edge) + 0.5),
    // Each block on the stage (a card, or Conflict's row of two) spans the stage, as the number
    // cards above it do: its left on the stage's, its right on the stage's or on a scrollbar's
    flush: (() => { const blocks = [...cards.filter((n) => !n.closest('.diff')), ...content.querySelectorAll('.diff')];
      const view = content.querySelector('.view'); const bar = view ? view.offsetWidth - view.clientWidth : 0; const c = box(content);
      return blocks.length > 0 && blocks.every((n) => Math.abs(box(n).left - c.left) <= 1 && Math.abs(box(n).right - (c.right - bar)) <= 1); })(),
    seg: content.querySelectorAll('.kit-seg, .kit-pill').length,
    brand: brand.length,
    // Merges: its card ends with its rows (fits) or reaches the page's foot and scrolls inside
    // (scrolls); the open conflict's row is the first and wears its own mark
    fits: !list || (list.scrollHeight <= list.clientHeight + 1 && box(panel).bottom < box(content).bottom - 1),
    scrolls: !!list && list.scrollHeight > list.clientHeight + 1 && Math.abs(box(panel).bottom - box(content).bottom) < 1.5,
    rows: rows.length,
    waitingFirst: rows.length > 0 && rows[0].classList.contains('waiting') && getComputedStyle(rows[0]).boxShadow.includes('inset') && getComputedStyle(rows[0]).backgroundColor !== getComputedStyle(rows[1] ?? rows[0]).backgroundColor,
    // Conflict: two cards side by side, level; their panes level, as tall as each other, each its
    // own scroll; the brand only on the right side's choice; the game's Open in steps aside
    sides: sides.length === 2 && sides[0].right <= sides[1].left && Math.abs(sides[0].top - sides[1].top) < 1 && Math.abs(sides[0].bottom - sides[1].bottom) < 1,
    panes: panes.length,
    panesLevel: panes.length === 2 && Math.abs(box(panes[0]).top - box(panes[1]).top) < 1 && Math.abs(box(panes[0]).height - box(panes[1]).height) < 1 && box(panes[0]).height >= 6 * rem && panes.every((p) => getComputedStyle(p).overflow === 'auto'),
    brandRight: brand.length === 1 && !!brand[0].closest('.cf-side') && brand[0].closest('.cf-side') === content.querySelectorAll('.cf-side')[1],
    openHidden: getComputedStyle(document.getElementById('openCode')).display === 'none',
    // Analysis: in each list, every message starts on one line (the groups share the columns)
    msgCells: content.querySelectorAll('.alist .frow .msg').length,
    columns: lists.every((l) => l.size <= 1),
  };
})()`;
const C1_SCREEN = {
  merges: "s.c1.brand === 0 && s.c1.rows > 1 && s.c1.waitingFirst",
  conflict: "s.c1.sides && s.c1.panes === 2 && s.c1.panesLevel && s.c1.brandRight && s.c1.openHidden",
  analysis: "s.c1.brand === 0 && s.c1.msgCells > 1 && s.c1.columns",
};
// Read with the shell's probe (its readings are what a failure prints), held to the parts these
// screens own: the page never scrolls sideways and the page column fits. The title, the games
// panel and the rail are the shell's, held by its own b-* shots (at 820 px in Portuguese the
// shell cuts the game's name beside "Junções" by 2 px on the base commit too: C1-report.md)
for (const shot of SHOTS.filter((s) => s.c1)) {
  const [cards, screen, extra] = shot.c1;
  shot.check = `(() => { const s = ${SHELL_PROBE}; window.__shell = s; s.c1 = ${C1_PROBE};
    return s.page && s.main && !s.c1.framed && s.c1.cards === ${cards} && s.c1.nested === 0 && s.c1.kitLook && s.c1.inside && s.c1.flush && s.c1.seg === 0 && (${C1_SCREEN[screen] ?? "true"}) && (${extra}); })()${shot.check ? ` && (${shot.check})` : ""}`;
}

SHOTS.push(
  // Output, the screen Bruno approves first: Official and Dev at the window's size, the minimum,
  // a big and a huge screen, Portuguese, and a counter on two icons
  { name: "b-output", query: "view=output&update=1.0.41", size: WINDOW, ready: WAIT_LOG,
    check: `${shell(`${crumbIs("Anime Astral Copy", "Output")} && document.querySelector('.head-screen').textContent === 'Output' && document.querySelector('.rail .on').dataset.view === 'output'`, 1)} && ${titlebar()}` },
  { name: "b-output-dev", query: "view=output&flavor=dev&update=1.0.41", size: WINDOW, ready: `${WAIT_LOG} && document.documentElement.classList.contains('dev')`,
    check: `${shell("true", 1)} && getComputedStyle(document.querySelector('#openCode .btn.yellow')).color === 'rgb(255, 196, 80)'` },
  { name: "b-output-820", query: "view=output&update=1.0.41", size: SMALL, ready: WAIT_LOG, check: `${shell("true", 1)} && ${titlebar()}` },
  { name: "b-output-pt-820", query: "view=output&lang=pt&update=1.0.41&rule=1", size: SMALL, ready: WAIT_LOG, check: `${shell("true", 2)} && ${titlebar()}` },
  { name: "b-output-1920", query: "view=output&update=1.0.41", size: BIG, ready: WAIT_LOG, check: shell("true", 1) },
  { name: "b-output-2560", query: "view=output&update=1.0.41", size: HUGE, ready: WAIT_LOG, check: shell("true", 1) },
  { name: "b-output-pt", query: "view=output&lang=pt", size: WINDOW, ready: WAIT_LOG,
    check: shell(`${crumbIs("Anime Astral Copy", "Output")} && document.querySelector('.rail [data-view="merges"]').title === 'Junções' && document.querySelector('.side-title').textContent === 'Jogos'`, 0) },
  // The notices in Portuguese, the longest texts: two at the window's size (two lines each, the
  // whole sentence), and the old hub's notice with the rule's at the window's size
  { name: "b-notices-pt", query: "lang=pt&update=1.0.41&rule=1", size: WINDOW, ready: WAIT_LOG, check: shell("true", 2) },
  { name: "b-notices-hub", query: "rule=1&hubOld=1", size: WINDOW, ready: WAIT_LOG, check: shell("true", 2) },
  { name: "b-counters", query: "", size: WINDOW, ready: WAIT_LOG,
    check: `${badgeOn("mergeBadge", 1)} && ${badgeOn("analysisBadge", 3)} && document.querySelector('.rail [data-view="merges"]').getAttribute('aria-label') === 'Merges (1)'` },
  // Every rail icon opens its screen, the gear opens Settings, and the big title and the path follow
  { name: "b-rail-walk", query: "", size: WINDOW, ready: WAIT_LOG,
    then: "window.__walk = []; (async () => { for (const v of ['playtest', 'merges', 'analysis', 'queue', 'folder', 'settings', 'output']) { document.querySelector(`.rail [data-view=\"${v}\"]`).click(); await new Promise((r) => setTimeout(r, 250)); window.__walk.push([v, document.querySelector('.rail .on')?.dataset.view, document.querySelector('.main').dataset.view, document.querySelector('.crumb > :last-child')?.textContent]); } })()",
    settle: "window.__walk.length === 7",
    check: "window.__walk.every(([v, on, view]) => on === v && view === v) && window.__walk.map((w) => w[3]).join() === 'Playtest,Merges,Analysis,Queue,Folder,Settings,Output'" },
  // The card that leads to Merges opens it from its corner button
  { name: "b-corner", query: "", size: WINDOW, ready: WAIT_LOG, then: "document.querySelectorAll('.num .kit-corner-btn')[0].click()", settle: "document.querySelector('.main').dataset.view === 'merges'",
    check: "document.querySelectorAll('.num .kit-corner-btn').length === 0 || document.querySelector('.rail .on').dataset.view === 'merges'" },
  // The window's states, each in the same shell
  { name: "b-state-connected", query: "", size: WINDOW, ready: WAIT_LOG, check: shell("document.querySelector('.head-status .pill.live')") },
  { name: "b-state-not-connected", query: "place=98112345678901", size: WINDOW, ready: "document.querySelector('.head h1')?.textContent === 'Quack Lab'", check: shell("!document.querySelector('.head-status .pill.live')") },
  { name: "b-state-offline", query: "offline=1", size: WINDOW, ready: "document.querySelector('.offline')", check: `${shell("s.view === 'offline'")} && ${titlebar()} && document.querySelectorAll('.rail .navlink:disabled').length === 6` },
  { name: "b-state-no-games", query: "noGames=1", size: WINDOW, ready: "document.querySelector('.connect .btn')", check: `${shell("s.view === 'none'")} && ${titlebar()}` },
  { name: "b-state-setup", query: "choice=setup", size: WINDOW, ready: "document.querySelector('#choice .setup-option')", check: titlebar("p.dialog") },
  { name: "b-state-choice", query: "choice=folder", size: WINDOW, ready: "document.querySelector('#choice .parties')", check: titlebar("p.dialog") },
  { name: "b-state-dialog", query: "approval=1", size: WINDOW, ready: "document.querySelector('#approval textarea')", check: titlebar("p.dialog && p.layerExact") },
  { name: "b-state-dialog-820", query: "approval=1&approvalLong=1", size: SMALL, ready: "document.querySelector('#approval textarea')", check: titlebar("p.dialog && p.layerExact") },
  // Settings from the gear: its index is the panel beside the rail, the page the whole width
  { name: "b-settings", query: "view=settings", size: WINDOW, ready: SET_READY,
    check: "document.querySelector('.side .set-index') && !document.querySelector('.side-title') && document.querySelector('.rail .gear.on') && document.querySelector('.set-list').getBoundingClientRect().width > document.querySelector('.set-view').getBoundingClientRect().width * 0.9" },
  // At the minimum the index scrolls inside the panel, from its top (the panel has no title since
  // task C3): scrolled to its end here, the panel itself never scrolls
  { name: "b-settings-820", query: "view=settings&lang=pt", size: SMALL, ready: SET_READY,
    then: "(() => { const i = document.querySelector('.side .set-index'); i.style.scrollBehavior = 'auto'; i.scrollTop = 1e6; })()", settle: "document.querySelector('.side .set-index').scrollTop >= 0",
    check: shell("(() => { const side = document.querySelector('.side'); const i = document.querySelector('.side .set-index'); const r = i.getBoundingClientRect(); const o = side.getBoundingClientRect(); return getComputedStyle(i).overflowY === 'auto' && side.scrollHeight <= side.clientHeight + 1 && side.scrollTop === 0 && !document.querySelector('.side-title') && r.top >= o.top && r.top - o.top < 1.25 * parseFloat(getComputedStyle(document.documentElement).fontSize) && r.bottom <= o.bottom + 1 && document.querySelector('.set-title h1').getClientRects().length === 1; })()", 0) },
  // A window too short for the index (820 x 360 is under the window's minimum, a stand-in for a
  // longer index): the index scrolls on its own and its last section is reachable
  { name: "b-settings-index-scroll", query: "view=settings&lang=pt", size: { width: 820, height: 360 }, ready: SET_READY,
    then: "(() => { const i = document.querySelector('.side .set-index'); i.style.scrollBehavior = 'auto'; i.scrollTop = 1e6; })()", settle: "document.querySelector('.side .set-index').scrollTop > 0",
    check: "(() => { const side = document.querySelector('.side'); const i = document.querySelector('.side .set-index'); const last = [...i.querySelectorAll('button')].pop().getBoundingClientRect(); const r = i.getBoundingClientRect(); return i.scrollHeight > i.clientHeight && side.scrollTop === 0 && last.bottom <= r.bottom + 1 && !document.querySelector('.side-title') && r.top >= side.getBoundingClientRect().top; })()" },
);

// Settings in the new layout (task C3, 04/12/26). SET_PROBE reads the page as laid out: the ten
// sections as loose kit cards (the radius, surface, hairline and shadow of a bare .kit-card), no
// panel or #content frame around them, the title the size of a game's page title (a .head made
// for the read and removed), the search on the title's row ending at the cards' edge, the panel
// with no title and the index at its top, and each kit segmented control shown: its pill on the
// lit button (or hidden with none lit), every button reachable by Tab, and no old .seg left
const SET_PROBE = `(() => {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const look = (n) => { const c = getComputedStyle(n); return [c.borderTopLeftRadius, c.backgroundColor, c.boxShadow, c.borderTopColor, c.borderTopWidth].join('|'); };
  const ref = document.createElement('div'); ref.className = 'kit-card'; document.body.append(ref); const want = look(ref); ref.remove();
  const main = document.getElementById('main');
  const cards = [...main.querySelectorAll('.set-list > .set-group')];
  const head = document.createElement('div'); head.className = 'head'; head.innerHTML = '<div class="head-title"><h1 class="display kit-title">x</h1></div>';
  main.append(head); const outputTitle = getComputedStyle(head.querySelector('h1')).fontSize; head.remove();
  const h1 = document.querySelector('.set-title h1'); const q = document.querySelector('.set-title .search-field');
  const a = h1.getBoundingClientRect(); const b = q.getBoundingClientRect();
  const first = cards.find((c) => c.getClientRects().length);
  const segs = [...main.querySelectorAll('.kit-seg')].filter((g) => g.getClientRects().length).map((g) => {
    const btns = [...g.querySelectorAll(':scope > .kit-seg-btn')]; const on = btns.find((x) => x.classList.contains('on')); const p = g.querySelector(':scope > .kit-seg-pill');
    const keys = btns.length >= 2 && btns.every((x) => x.tagName === 'BUTTON' && x.tabIndex >= 0 && !x.disabled);
    if (!on) return { btns: btns.length, on: null, ok: !!p && p.hidden && keys };
    const r = on.getBoundingClientRect(); const pr = p.getBoundingClientRect();
    return { btns: btns.length, on: on.textContent, ok: !p.hidden && Math.abs(r.left - pr.left) < 1.5 && Math.abs(r.width - pr.width) < 1.5 && Math.abs(r.top - pr.top) < 1.5 && keys };
  });
  const i = document.querySelector('.side .set-index'); const side = document.querySelector('.side');
  // Nothing spills sideways: the list (it scrolls, so the shell's fits(main) cannot see it), each
  // card, each row's children inside the row, and each row's label text a quarter rem clear of the
  // control after it (its words, measured with a Range, not its box: a squeezed box hides that)
  const l = main.querySelector('.set-list');
  const rows = [...main.querySelectorAll('.set-group .field, .set-group .place')].filter((r) => r.getClientRects().length);
  const clear = (g) => { const next = [...r2(g)].find((k) => k.getClientRects().length); if (!next) return true;
    const range = document.createRange(); range.selectNodeContents(g); return range.getBoundingClientRect().right <= next.getBoundingClientRect().left - 0.25 * rem; };
  const r2 = (g) => { const after = []; for (let n = g.nextElementSibling; n; n = n.nextElementSibling) after.push(n); return after; };
  const spill = rows.filter((r) => { const rr = r.getBoundingClientRect(); const g = r.querySelector(':scope > .grow');
    return [...r.children].some((k) => k.getBoundingClientRect().right > rr.right + 1) || (g && !clear(g)); }).map((r) => r.textContent.trim().slice(0, 30));
  const wide = !l || l.scrollWidth > l.clientWidth + 1 || cards.some((c) => c.getClientRects().length && c.scrollWidth > c.clientWidth + 1);
  return { rows: rows.length, spill, wide, cards: cards.length, kit: cards.length > 0 && cards.every((c) => look(c) === want), want, panel: main.classList.contains('kit-panel'), framed: !!main.querySelector('#content'),
    oldSeg: main.querySelectorAll('.seg').length, segs, titleSize: getComputedStyle(h1).fontSize, outputTitle, titleRow: b.top < a.bottom && b.bottom > a.top && h1.getClientRects().length === 1,
    edge: first ? Math.abs(b.right - first.getBoundingClientRect().right) : null, sideTitle: !!document.querySelector('.side-title'),
    indexTop: !!i && i.getBoundingClientRect().top - side.getBoundingClientRect().top < 1.25 * rem };
})()`;
/** The shell read whole (`notices` of them shown), and Settings' page as SET_PROBE reads it, with `segs` kit controls shown */
const setOk = (segs, extra = "true", notices = 0) => shell(`(() => { const t = ${SET_PROBE}; s.set = t;
  return t.cards === 10 && t.rows > 0 && !t.spill.length && !t.wide && t.kit && !t.panel && !t.framed && t.oldSeg === 0 && t.segs.length === ${segs} && t.segs.every((x) => x.ok) && t.titleSize === t.outputTitle && t.titleRow
    && t.edge !== null && t.edge < 1.5 && !t.sideTitle && t.indexTop && (${extra}); })()`, notices);
const cloudKind = (label) => `[...document.querySelectorAll('#set-cloud .kit-seg-btn')].find((b) => b.textContent === '${label}').click()`;
SHOTS.push(
  // The page at the window's size in both flavors, the minimum in both languages, a big and a huge screen
  { name: "c3-settings", query: "view=settings", size: WINDOW, ready: SET_READY, check: `${setOk(3, "t.segs.map((x) => x.on).join() === 'English,User,Every failure'")} && ${SET_NO_BRAND} && ${titlebar()}` },
  { name: "c3-settings-dev", query: "view=settings&flavor=dev", size: WINDOW, ready: `${SET_READY} && document.documentElement.classList.contains('dev')`, check: `${setOk(3)} && ${SET_NO_BRAND}` },
  { name: "c3-settings-820", query: "view=settings", size: SMALL, ready: SET_READY, check: `${setOk(3)} && ${titlebar()}` },
  { name: "c3-settings-pt-820", query: "view=settings&lang=pt", size: SMALL, ready: SET_READY, check: setOk(3, "t.segs.map((x) => x.on).join() === 'Português,Usuário,Toda falha'") },
  { name: "c3-settings-1920", query: "view=settings", size: BIG, ready: SET_READY, check: setOk(3) },
  { name: "c3-settings-2560", query: "view=settings", size: HUGE, ready: SET_READY, check: setOk(3) },
  // Under an app update's notice: the cards keep their edge under the notice panel
  { name: "c3-settings-notice", query: "view=settings&update=1.0.41", size: WINDOW, ready: SET_READY, check: setOk(3, "true", 1) },
  // The end of the page (About) at the minimum in Portuguese
  { name: "c3-settings-pt-820-end", query: "view=settings&lang=pt", size: SMALL, ready: SET_READY, then: "document.querySelector('.set-list').scrollTop = 1e6",
    settle: setStill("document.querySelector('.set-list').scrollTop > 0"), check: setOk(3) },
  // Open Cloud's owner kind: the pill moves to Group with no redraw, and Save sends the group
  { name: "c3-cloud-group", query: "view=settings", size: WINDOW, ready: SET_READY, then: `${setClick("cloud")}; ${cloudKind("Group")}`,
    settle: setStill(`(${SET_PROBE}).segs.some((x) => x.on === 'Group' && x.ok)`), check: setOk(3, "t.segs.map((x) => x.on).join() === 'English,Group,Every failure'") },
  { name: "c3-cloud-group-save", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: `${setClick("cloud")}; ${cloudKind("Group")}; document.querySelector('#set-cloud .set-id').value = '4321'; document.querySelector('#set-cloud .set-foot .btn.light').click()`,
    settle: setStill(setCalled("c === 'cloud_settings' && a.groupId === '4321' && a.userId === null")), check: setOk(3) },
  // The AI card with both AIs and none picked: a fourth control, its pill hidden until a pick
  { name: "c3-ai-both", query: "view=settings&ai=both", size: WINDOW, ready: SET_READY, then: setClick("ai"), settle: setStill("true"),
    check: setOk(4, "t.segs.filter((x) => x.on === null).length === 1 && document.querySelectorAll('#set-ai .kit-seg-btn').length === 2") },
  { name: "c3-ai-both-pick", query: "view=settings&ai=both", size: WINDOW, ready: SET_READY,
    then: `${setClick("ai")}; [...document.querySelectorAll('#set-ai .kit-seg-btn')].find((b) => b.textContent === 'Codex').click()`,
    settle: setStill(setCalled("c === 'hub_post' && a.path === '/api/ai' && a.body.provider === 'codex'")), check: setOk(4) },
  // A long list of games (nine), each with its Remove
  { name: "c3-many-games", query: "view=settings&manyPlaces=1", size: WINDOW, ready: SET_READY, then: setClick("games"), settle: setStill("true"),
    check: setOk(3, "document.querySelectorAll('#set-games .place').length === 9 && document.querySelectorAll('#set-games .place .btn.danger').length === 9") },
  { name: "c3-many-games-pt-820", query: "view=settings&manyPlaces=1&lang=pt", size: SMALL, ready: SET_READY, then: setClick("games"), settle: setStill("true"),
    check: setOk(3, "document.querySelectorAll('#set-games .place').length === 9") },
  // The hub answers neither the Queue's settings nor the automation: each card says so, the rest stays
  { name: "c3-errors", query: "view=settings&setErrors=1", size: WINDOW, ready: SET_READY, then: setClick("auto"), settle: setStill("true"),
    check: setOk(2, "document.querySelector('#set-queue .note.bad') && document.querySelector('#set-auto .note.bad') && !document.querySelector('#set-queue .field')") },
  // Still reading: Open Cloud and the AI folders not answered yet
  { name: "c3-loading", query: "view=settings&setSlow=1", size: WINDOW, ready: "document.querySelectorAll('.set-group').length === 10", then: setClick("connect"), settle: setStill("true"),
    check: setOk(3, "document.querySelector('#set-cloud .set-path').textContent === 'Reading...' && document.querySelectorAll('#set-connect .set-rows .field').length === 0") },
  // The search at the minimum: one section left, then none (the empty card)
  { name: "c3-search-pt-820", query: "view=settings&lang=pt", size: SMALL, ready: SET_READY, then: setType("fila"), settle: "document.querySelector('.set-group.hidden')", check: setOk(1) },
  { name: "c3-search-none-820", query: "view=settings", size: SMALL, ready: SET_READY, then: setType("zzqx"), settle: "!document.querySelector('.set-empty.hidden')",
    check: shell("(() => { const e = document.querySelector('.set-empty'); const l = document.querySelector('.set-list'); return e.classList.contains('kit-card') && e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().right <= l.getBoundingClientRect().right + 1; })()", 0) },
  // Connect to AI's dialog over the page (the dialog itself is task C4's)
  { name: "c3-dialog-connect", query: "view=settings", size: WINDOW, ready: SET_READY,
    then: "[...document.querySelectorAll('#set-connect button')].find((b) => b.textContent === 'Connect to AI').click()", settle: "document.querySelectorAll('#aiConnect .ai-option').length > 2",
    check: `document.getElementById('aiConnect').parentElement === document.body && document.getElementById('aiConnect').classList.contains('overlay') && ${titlebar("p.dialog")}` },
  { name: "c3-dialog-connect-pt-820", query: "view=settings&lang=pt", size: SMALL, ready: SET_READY,
    then: "[...document.querySelectorAll('#set-connect button')].find((b) => b.textContent === 'Conectar à IA').click()", settle: "document.querySelectorAll('#aiConnect .ai-option').length > 2",
    check: titlebar("p.dialog") },
);


export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Starts Edge into `browser` (edge, profile, port as they come), so a failed start is still cleaned up */
async function launchEdge(browser) {
  if (!EDGE) throw new Error("Microsoft Edge was not found");
  browser.profile = fs.mkdtempSync(path.join(os.tmpdir(), "quack-ui-harness-"));
  let spawnError = null;
  browser.edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars=false", `--user-data-dir=${browser.profile}`, "--remote-debugging-port=0", "about:blank"], { stdio: "ignore" });
  // A process that cannot start emits "error": unhandled, it would end node before the cleanup
  browser.edge.on("error", (error) => {
    spawnError = error;
  });
  const portFile = path.join(browser.profile, "DevToolsActivePort");
  // The file can exist before Edge has written the port: wait for a number on its first line
  const readPort = () => {
    try {
      const first = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();
      return /^\d+$/.test(first) ? first : null;
    } catch {
      return null;
    }
  };
  // While an Edge update waits for a restart (two versions in its Application folder, seen
  // 04/12/26), the process started here hands the launch to a new one and exits with 0: the port
  // then comes from that one, which the cleanup ends by its profile (edgesOf)
  for (let i = 0; i < 150 && !spawnError && (browser.edge.exitCode === null || browser.edge.exitCode === 0) && !readPort(); i++) await sleep(100);
  if (spawnError) throw new Error(`Edge did not start: ${spawnError.message}`);
  browser.port = readPort();
  if (!browser.port) throw new Error(`Edge did not open its debugging port in 15 s (exit code ${browser.edge.exitCode})`);
}

/** Every Edge process (the browser and its helpers) started with this run's own Edge profile */
function edgesOf(profile) {
  // Only an Edge process whose --user-data-dir is exactly this run's temporary profile (quoted or
  // not): the owner's own Edge never names it. Every one of them, the browser and its children
  // (renderer, GPU, crashpad), since the cleanup ends each by its own PID and no tree: the
  // crashpad handler outlived its browser in seven runs on 04/12/26
  const script = "$re = '--user-data-dir=\"?' + [regex]::Escape($env:QUACK_EDGE_PROFILE) + '(\"|\\s|$)'; Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine -match $re } | ForEach-Object { $_.ProcessId }";
  const out = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 30_000, env: { ...process.env, QUACK_EDGE_PROFILE: profile } }).stdout ?? "";
  return out.split(/\r?\n/).map((l) => Number(l.trim())).filter((pid) => pid > 0);
}

/** A request to Edge's own HTTP endpoint, with the same timeout as a CDP command */
const edgeJson = async (port, what) => (await fetch(`http://127.0.0.1:${port}/json/${what}`, { signal: AbortSignal.timeout(20_000) })).json();

const CDP_TIMEOUT_MS = 20_000;

/**
 * One CDP connection: send(method, params) and every event to `onEvent`. A command that gets no
 * answer in 20 s, a socket error or a closed socket rejects, so a capture never hangs.
 */
export function cdp(wsUrl, onEvent) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const waiting = new Map();
  const failAll = (error) => {
    for (const { reject, timer } of waiting.values()) {
      clearTimeout(timer);
      reject(error);
    }
    waiting.clear();
  };
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject, timer } = waiting.get(msg.id);
      clearTimeout(timer);
      waiting.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method) onEvent?.(msg);
  });
  ws.addEventListener("close", () => failAll(new Error("the CDP connection closed")));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no CDP connection to ${wsUrl}`)), CDP_TIMEOUT_MS);
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`the CDP connection to ${wsUrl} failed`));
    });
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve({
        send: (method, params = {}) => new Promise((res, rej) => {
          if (ws.readyState !== WebSocket.OPEN) return rej(new Error(`CDP closed before ${method}`));
          const n = ++id;
          const timer = setTimeout(() => {
            waiting.delete(n);
            rej(new Error(`CDP ${method} got no answer in ${CDP_TIMEOUT_MS / 1000} s`));
          }, CDP_TIMEOUT_MS);
          waiting.set(n, { resolve: res, reject: rej, timer });
          ws.send(JSON.stringify({ id: n, method, params }));
        }),
        close: () => ws.close(),
      });
    });
  });
}

export async function waitFor(page, expression, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    // Mid-navigation the page's context can be gone: that read is a "not yet", not an error
    const answer = await page.send("Runtime.evaluate", { expression: `Boolean(${expression})`, returnByValue: true }).catch(() => null);
    if (answer?.result?.value) return true;
    await sleep(80);
  }
  return false;
}

export async function capture({ ui, out, only, prefix = "" }) {
  const unknown = (only ?? []).filter((name) => !SHOTS.some((s) => s.name === name));
  if (unknown.length) throw new Error(`no shot named ${unknown.join(", ")} (known: ${SHOTS.map((s) => s.name).join(", ")})`);
  fs.mkdirSync(out, { recursive: true });
  const server = await serve({ ui });
  const browser = {};
  const report = [];
  try {
    await launchEdge(browser);
    const { port } = browser;
    const list = await edgeJson(port, "list");
    const target = list.find((t) => t.type === "page");
    let events = [];
    const page = await cdp(target.webSocketDebuggerUrl, (msg) => events.push(msg));
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Log.enable");
    // A first load, thrown away: the first shot of a run read its log scrolled 1 px off the
    // second run's (fonts and caches still cold), which broke before/after comparisons
    await page.send("Emulation.setDeviceMetricsOverride", { ...WINDOW, deviceScaleFactor: 1, mobile: false });
    await page.send("Page.navigate", { url: `${server.url}/?` });
    // A warm-up that never loads leaves the first shot cold: stop rather than compare it
    if (!(await waitFor(page, `${WAIT_LOG} && document.fonts.status === "loaded"`))) throw new Error("the warm-up page never loaded its log and fonts in 8 s");
    await sleep(400);
    for (const shot of SHOTS.filter((s) => !only || only.includes(s.name))) {
      events = [];
      await page.send("Emulation.setDeviceMetricsOverride", { width: shot.size.width, height: shot.size.height, deviceScaleFactor: 1, mobile: false });
      await page.send("Emulation.setDefaultBackgroundColorOverride", shot.background ? { color: shot.background } : {});
      // Page.navigate answers before the new page loads: the old one is marked, and the waits
      // read only a page without the mark (a fresh window), never the previous shot's
      await page.send("Runtime.evaluate", { expression: "window.__harnessStale = true" });
      await page.send("Page.navigate", { url: `${server.url}/${shot.page ?? ""}?${shot.query}` });
      // A shot that opens a screen (&view=, &place=) first waits for the stub to have sent the
      // app's navigate (stub.js: after its listener and its first hub-state), then its own ready
      // gets the whole wait: a page still on Output is then the screen's fault, not the start's
      const opens = /(^|&)(view|place)=/.test(shot.query ?? "");
      const navigated = !opens || (await waitFor(page, "!window.__harnessStale && window.__harness?.navigated === true", 20_000));
      const ready = navigated && (await waitFor(page, `!window.__harnessStale && (${shot.ready})`));
      // A page that never got ready says where its start stood: the screen shown and the stub's
      // timeline (stub.js: each listen and event, in ms)
      const unready = ready ? "" : (await page.send("Runtime.evaluate", { expression: "JSON.stringify({ view: document.querySelector('.main')?.dataset.view ?? null, timeline: window.__harness?.timeline ?? null })", returnByValue: true }).catch(() => null))?.result?.value ?? "";
      let settled = true;
      let threw = null;
      if (shot.then) {
        // A throw in here raises no exceptionThrown event: it comes in the answer
        const { exceptionDetails } = await page.send("Runtime.evaluate", { expression: shot.then });
        if (exceptionDetails) threw = exceptionDetails.exception?.description ?? exceptionDetails.text;
        settled = await waitFor(page, shot.settle ?? "true");
      }
      // A pointer over an element (the headless page's own input, no real mouse): its :hover
      if (shot.hover) {
        const { result: at } = await page.send("Runtime.evaluate", { expression: `(() => { const r = document.querySelector(${JSON.stringify(shot.hover)})?.getBoundingClientRect(); return r ? [r.left + r.width / 2, r.top + r.height / 2] : null; })()`, returnByValue: true });
        if (at.value) await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.value[0], y: at.value[1] });
        else settled = false;
        await sleep(250);
      }
      // Tab pressed through the page (the headless page's own keyboard, no real key) from nothing
      // focused, until the focus comes back to where it started: window.__tabSeen holds the cycle
      if (shot.tab) {
        await page.send("Runtime.evaluate", { expression: "window.__tabSeen = []; document.activeElement?.blur?.()" });
        let cycled = false;
        for (let i = 0; i < 150 && !cycled; i++) {
          for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
          const { result } = await page.send("Runtime.evaluate", { expression: "(() => { const a = document.activeElement; const s = window.__tabSeen; if (s.length && a === s[0]) return true; s.push(a); return false; })()", returnByValue: true });
          cycled = result.value === true;
        }
        if (!cycled) settled = false;
      }
      // Fonts in, the pulse ring still (a frozen frame of it reads as a stray circle), then a beat
      await page.send("Runtime.evaluate", { expression: "document.fonts.ready.then(() => { const s = document.createElement('style'); s.textContent = '.dot.live::after { animation: none !important; opacity: 0 !important; }'; document.head.append(s); })", awaitPromise: true });
      await sleep(400);
      const { data } = await page.send("Page.captureScreenshot", { format: "png" });
      const file = path.join(out, `${prefix}${shot.name}.png`);
      fs.writeFileSync(file, Buffer.from(data, "base64"));
      const { result } = await page.send("Runtime.evaluate", { expression: "JSON.stringify(window.__harness?.problems ?? ['no harness'])", returnByValue: true });
      const timeline = (await page.send("Runtime.evaluate", { expression: "window.__harness?.timeline ?? []", returnByValue: true })).result.value;
      const checked = shot.check ? (await page.send("Runtime.evaluate", { expression: `Boolean(${shot.check})`, returnByValue: true })).result.value : true;
      // The pointer leaves, so the next shot hovers nothing
      if (shot.hover) await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
      const problems = [
        ...(ready ? [] : [navigated ? `never ready: ${shot.ready} (page: ${unready})` : `never navigated: the stub never sent the screen in 20 s (page: ${unready})`]),
        ...(threw ? [`action failed: ${threw}`] : []),
        ...(settled ? [] : [`never settled after "${shot.then}": ${shot.settle}`]),
        // A title bar check reads one probe: its readings say what failed, not the probe's code
        ...(checked ? [] : [shot.check.includes(TITLEBAR_PROBE) || shot.check.includes(SHELL_PROBE) ? `check failed: ${(await page.send("Runtime.evaluate", { expression: "JSON.stringify({ shell: window.__shell ?? null, titlebar: window.__titlebar ?? null })", returnByValue: true })).result.value}` : `check failed: ${shot.check}`]),
        ...JSON.parse(result.value),
        ...events.filter((e) => e.method === "Runtime.exceptionThrown").map((e) => `exception: ${e.params.exceptionDetails.exception?.description ?? e.params.exceptionDetails.text}`),
        ...events.filter((e) => e.method === "Runtime.consoleAPICalled" && e.params.type === "error").map((e) => `console.error: ${e.params.args.map((a) => a.value ?? a.description).join(" ")}`),
        ...events.filter((e) => e.method === "Log.entryAdded" && e.params.entry.level === "error").map((e) => `log: ${e.params.entry.text} ${e.params.entry.url ?? ""}`),
      ];
      report.push({ shot: shot.name, file, problems, timeline });
    }
    page.close();
    const version = await edgeJson(port, "version");
    const control = await cdp(version.webSocketDebuggerUrl);
    await control.send("Browser.close").catch(() => {});
    control.close();
  } finally {
    await server.close();
    // Only the Edge this run started, by its own process handle
    const { edge, profile } = browser;
    if (edge) {
      for (let i = 0; i < 50 && edge.exitCode === null; i++) await sleep(100);
      if (edge.exitCode === null && edge.pid !== undefined) {
        // Killed, then waited for: a process still holding its profile's files blocks the removal
        const exited = new Promise((resolve) => edge.once("exit", resolve));
        edge.kill();
        await Promise.race([exited, sleep(5000)]);
      }
    }
    // An Edge this run's launch handed off to (above) is not `edge`, and a child can outlive its
    // browser: each found by its own profile and ended by its own PID, never as a tree (/T would
    // reach whatever the PID's tree holds by then)
    if (profile) {
      for (let i = 0; i < 20 && edgesOf(profile).length; i++) {
        for (const pid of edgesOf(profile)) spawnSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true });
        await sleep(250);
      }
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith("capture.mjs")) {
  const out = arg("--out");
  if (!out) throw new Error("--out <dir> is required");
  const report = await capture({ ui: arg("--ui"), out, only: arg("--only")?.split(","), prefix: arg("--prefix") ?? "" });
  let bad = 0;
  for (const { shot, file, problems } of report) {
    console.log(`${problems.length ? "PROBLEM" : "ok     "} ${shot.padEnd(16)} ${file}`);
    for (const p of problems) console.log(`          ${p}`);
    bad += problems.length;
  }
  process.exitCode = bad ? 1 : 0;
}
