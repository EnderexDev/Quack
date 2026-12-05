# @parcel/watcher for Windows x64, with upstream PR 277

`win32-x64/watcher.node` is [@parcel/watcher](https://github.com/parcel-bundler/watcher) 2.6.0
(MIT, see `LICENSE`) built from its published source with `pr277.diff` applied. It is the
daemon's backstop file watcher (`src/fs/backstopWatcher.ts`): the daemon loads it from here, and
`scripts/bundle-hub.mjs` copies the same file into the app.

## Why Quack carries its own build

The published 2.6.0 can end the process when a watch is removed. Its `unsubscribe` frees the
native subscription on a libuv thread while the watcher thread may still be reading events from
it; the `CancelIo` in the destructor cancels nothing, since it only reaches reads issued by the
calling thread. With files being saved into the folder at that moment the process dies with an
access violation (exit code 3221225477, 0xC0000005).

- Upstream: [issue 262](https://github.com/parcel-bundler/watcher/issues/262), open.
  [PR 277](https://github.com/parcel-bundler/watcher/pull/277) proposes the fix (the read keeps
  the subscription alive until it completes, and the stop runs on the watcher's own thread). It
  was open and not merged on 2026-12-05; `pr277.diff` is its source change at head `d09df16`,
  without its test (the npm source has no `test/` folder).
- 2.6.0 is the latest release, so there is no fixed version to depend on yet.

Measured on 2026-12-05, this file against the published binary:

| | published 2.6.0 | this build |
|---|---|---|
| 300 saves right before each unsubscribe, 300 turns, 4 runs | died in 4 of 4, before turn 150 | 4 of 4 complete |
| Real daemons stopped during saves, unsubscribing on the way out, 80 each | 4 died | 0 died |
| `npm test`, every file in parallel | `daemon.test.js` died in about half the runs | 5 of 5 runs clean |
| A save through this watch, on a 1720-script tree (median of 30) | 61.8 ms | 62.1 ms |
| 30 000 creates, then 30 000 deletes, same tree | all reported, no overflow | all reported, no overflow |
| @parcel/watcher's own Windows tests (71, without PR 277's) | 61 pass, 10 fail | the same 61 and 10 |
| PR 277's test, watches removed during saves | the process dies | passes |

The 10 upstream tests that fail do so on both binaries on the machine that ran them: 9 create
symlinks, which that account may not, and one expects a create and gets an update.

## Files

| File | What it is |
|---|---|
| `win32-x64/watcher.node` | The binary. sha256 `4cb59291d88cf100cbba4a90e25592f56cbfecb9dd53a26bde7d7d6bc7b725f4`, pinned by `src/tests/backstop.test.ts` |
| `pr277.diff` | The change to `src/windows/WindowsBackend.cc`, as proposed upstream |
| `build.mjs` | Downloads the 2.6.0 source (checked against its npm integrity), applies the patch, builds |
| `LICENSE` | @parcel/watcher's MIT license, which goes with every copy of the binary |

## Building it again

```
node vendor/parcel-watcher/build.mjs
```

On Windows x64, with the Visual Studio C++ build tools, Python 3 and git. The committed binary was
built with Node 24.12.0 headers, node-gyp 13.1.0, node-addon-api 7.1.1 and MSVC 17.14 (Build Tools
2022). It is a Node-API addon: it was loaded and run under Node 22.15.0 and 24.12.0.

A rebuild is a different file even from the same source (MSVC stamps each build), and the daemon's
build id covers this file's hash, so a new file replaces every running daemon on the next update.
Rebuild only for a reason, test the new file (the suite, and the stress of removing a watch during
saves), then put its sha256 in `src/tests/backstop.test.ts` and above. Never build it in CI.

## Removing it

When @parcel/watcher releases the fix:

1. Delete this folder and `src/tests/backstop.test.ts` (and its entry in `package.json`'s `test`).
2. `npm install --save-optional --save-exact @parcel/watcher-win32-x64@<the fixed version>`.

Nothing else changes: with this folder gone, `shippedBinary()` resolves that package again, and
`bundle-hub.mjs` copies whatever `shippedBinary()` returns.
