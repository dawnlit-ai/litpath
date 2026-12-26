# Development

## Run from source

Needs **Node 24+** — the version Electron itself runs, so it is also what `@types/node` is pinned to. `.npmrc` sets
`engine-strict`, which makes an older Node refuse the installation rather than fail somewhere later.

```bash
npm install
npm start
```

> **npm 12 blocks dependency lifecycle scripts by default.** The ones this project
> allows or refuses are declared in `allowScripts` in `package.json`; run
> `npm install-scripts ls` to review what is still blocked. The project's own
> `postinstall` downloads the Electron binary. `@dawnlit/outlook-bridge` and
> `@dawnlit/agent-harness` link in from the sibling `../outlook-bridge` and
> `../agent-harness` checkouts with their `prepare` builds refused, so after
> changing either, run `npm run build` there.

A copy run from source does not update itself.

Only one LitPath runs on a data folder at a time, and a copy run from source shares `%APPDATA%\LitPath` (on a Mac,
`~/Library/Application Support/LitPath`; on Linux, `~/.config/LitPath`) with a downloaded one. While that one is
running — in the system tray, say — `npm start` brings its windows back and exits, saying so. Quit it from its tray icon
first, or start this copy on a folder of its own:

```bash
npx electron-forge start -- --user-data-dir=<a folder>
```

## Build a release zip

To build the zip a release carries, for the machine you are on:

```bash
dotnet tool install -g vpk --version 1.2.161
npm run dist
```

`dist` packages the app and hands it to [Velopack](https://velopack.io), which writes the portable zip, and the packages
installed copies update themselves from, into `out/releases`. On Linux it writes an AppImage in place of the zip, and
needs `squashfs-tools` and `zstd` to. `vpk` needs the .NET SDK, and stays at the version of the `velopack` package in
`package.json`. A version with `-nightly` in it is packed for the nightly channel. On a Mac, set `LITPATH_SIGN_IDENTITY`
to a code-signing certificate's name, or a copy downloaded anywhere else is refused as damaged.

To build for the other architecture — Windows on Arm from an Intel or AMD PC, say — package for it and pack that:

```bash
npx electron-forge package --arch=arm64
node scripts/dist.mts --arch arm64
```

To try an update before publishing it, start a copy unzipped from an earlier build with
`--update-feed=<path to out/releases>`, and it checks there instead of GitHub.

## Check the whole chain works

```bash
npm run selftest
```

Takes the newest email in your first Outlook account and pushes it through a throwaway trigger → categorizer → terminal
flow, printing the path it took. It reads and classifies; it never writes to the mailbox. One Claude call, a couple of
cents. A healthy run ends:

```
path        : trigger → cat → end-ok
edges taken : e1, e2
#2 Sort [ok] → cat:business
    Business · 97% — A personally written follow-up from a company CEO chasing
    status on a paid production order… clearly operational business correspondence.
SELFTEST OK
```

The app's own MCP server has a check of its own, which costs nothing and touches neither Outlook nor Claude:

```bash
npm run mcpcheck
```

It starts the server against throwaway app data and workspaces in the temp directory, drives it with a real MCP
client — make a workspace, build a flow, wire it, import a flow file, write, import and delete skills, queue and cancel
a run, continue one, run a sub-flow, switch workspaces, export one, read the console — and prints a line per check.

Flows over Gmail have one too, which costs nothing and reaches neither Google nor Outlook:

```bash
npm run gmailcheck
```

It puts a small Gmail, kept in memory, in place of Google, and runs the real watcher and engine over it: signing in, a flow
that replies, sends and files, a trigger moved over from Outlook, and a sign-in that ends.

## Architecture

```
src/
├─ shared/      flow graph, run/trace records, IPC contract   (both processes)
├─ main/
│  ├─ engine/   graph walk + the poller that turns mail into runs
│  ├─ agents/   runs a step on Claude (Agent SDK), agy, Codex or Jev, then on its fallbacks; takes nothing from the app but its host
│  ├─ tools/    the email-scoped MCP tools a run is handed, the workspace servers' tool lists, and a Tool's call
│  ├─ mcp/      the app's own MCP server — LitPath as tools an agent can call
│  ├─ outlook/  seam over @dawnlit/outlook-bridge, for Outlook and Gmail alike
│  ├─ store/    the open workspace, its flows, skills and schemas, settings, run traces (files on disk)
│  ├─ tray.ts   the system tray icon, which keeps LitPath running with no window open
│  └─ ipc.ts    one handler per channel in shared/ipc.ts
├─ preload/     contextBridge — the renderer gets `window.api` and nothing else
└─ renderer/    React Flow canvas, inspector, trace viewer
```

Four decisions worth knowing:

**The `Flow` object is the only copy of the graph.** React Flow's node array is derived on every render, and every
canvas interaction is translated straight back into a `Flow` edit. There is no second graph to drift.

**Ports are derived from config, not stored.** Editing a categorizer's categories, or a switch's routes, moves its
ports with it, and the engine treats an edge leaving a port that no longer exists as a dead end it reports, rather
than a silent stall.

**Flows run in parallel, and every Outlook call is queued.** Up to *Runs at once* runs are under way together — three by
default, from Settings — and never two of one flow, whose mail is handled in the order it arrived. What does not
parallelise is Outlook. It answers one call at a time — on Windows its COM automation is single-threaded — so a second
script asking for the client while one is mid-call blocks until the first finishes, and if that one is slow the second
burns its whole timeout waiting. So the poller, the inspector's folder lookup and a skill's `read_email` all funnel
through one queue in `main/outlook/bridge.ts`: overlapping runs overlap while they are thinking, and take turns the
moment they touch the mailbox. Gmail answers several calls at once, so its mailboxes are left out of the queue.

**The workspace's skills are handed over as a local plugin.** A run works in the workspace's folder with no Claude Code
setting sources, so a workspace that is also a Claude Code project does not lend its steps its own settings and
skills. Each run copies the library into a temporary plugin and deletes it afterwards — which keeps an edit made
mid-run out of the run, and is where the `workspace:` prefix comes from.
