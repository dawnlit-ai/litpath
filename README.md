# LitPath

*A [Dawnlit](https://github.com/dawnlit-ai) project.*

A patchbay is a board where you run a cable from one jack to another and the signal follows the wire you can see. This
is that, for email: drag nodes onto a canvas, connect them port to port, and watch a real email travel the path you
drew. Outlook or Gmail supplies the mail, Claude does the thinking, and every pass is written down so you can work out afterward
why an email went where it did.

![licence](https://img.shields.io/badge/licence-AGPL--3.0-blue) ![by](https://img.shields.io/badge/by-Dawnlit-0f9d58) ![stack](https://img.shields.io/badge/Electron-informational) ![stack](https://img.shields.io/badge/React-19-informational) ![stack](https://img.shields.io/badge/TypeScript-7-informational)

## What it does

A **flow** is a graph with a trigger, or several, and any number of branches:

```
Mailbox       ──▶ Categorize ──┬─ "Invoice"      ─▶ Process (skill) ─┬─ Done         ─▶ Terminal
                               │                                     ├─ Needs review ─▶ Terminal (needs-review)
                               │                                     └─ Error        ─▶ Terminal
                               ├─ "Support"      ─▶ Process (skill) ──▶ …
                               └─ Unmatched      ─▶ Terminal (needs-review)
```

- **Mailbox Trigger** — polls the folders you tick, through the real Outlook client or Gmail, and starts one run per new
  email.
- **Categorizer** — an if/else you write in prose. Claude picks exactly one branch, and says why. Jev, TypeSafe AI's
  model, can pick it instead, for a fraction of the cost but with no reason given.
- **Switch** — an if/else written as rules on what earlier steps found. No model runs, and the same data always takes
  the same branch.
- **Extractor** — pulls fields out of the email into a workspace schema you pick, for later steps to read.
- **Processor** — runs Claude with the workspace's [skills](docs/skills.md), the ones you tick first, holding tools
  scoped to this one email.
- **Tool** — calls one tool of an MCP server with what earlier steps found, and passes on its answer. No model runs, and
  nothing is reworded on the way.
- **Create email** — drafts a reply, or a new email, from a template email in the mailbox, filled in from what
  earlier steps found, a Switch before it picking whether, and which. No model runs, and nothing is drafted twice.
- **Send** — sends the drafts a Create email made earlier in the same run, picked by the draft slots it ticks. Its
  sending is off by default, and a test run never sends.
- **Move email** — files the email into a folder in its mailbox, creating the folder if it does not exist, with no
  model.
- **Sub-flow** — runs another flow as part of this run, so a chain of steps can be kept, edited and tested on its own
  and used from several places. That flow starts at an **Input** and ends at **Returns**, each a port on the Sub-flow
  node. See [Sub-flows](docs/flows.md#sub-flows).
- **Terminal** — ends a path and records a disposition.

Each node hands the email out of exactly **one** output port, so a run is a readable path rather than a cloud of
concurrent activity. Every run records the prompt each node sent, every tool call and result, and every change to the
mailbox; select one and the canvas lights up the path that email took.

**Nothing sends mail on its own.** A Create email leaves an unsent draft in the mailbox for a person. Only a
Send node can send, only the drafts a Create email made in that same run, only once you switch its sending on, and
never on a test run.

## Download

**[dawnlit.com/download](https://dawnlit.com/download)** has the newest stable release and the newest nightly. Each
[release](https://github.com/dawnlit-ai/litpath/releases) here carries the same zips, one for each platform. There is
no installer.

| Platform               | Zip                                      |
|------------------------|------------------------------------------|
| Windows                | `LitPath-win-x64-litpath-Portable.zip`   |
| Windows on Arm         | `LitPath-win-arm64-litpath-Portable.zip` |
| Mac with Apple silicon | `LitPath-osx-arm64-litpath-Portable.zip` |
| Intel Mac              | `LitPath-osx-x64-litpath-Portable.zip`   |

**Windows.** Unzip it somewhere you can write to — not Program Files — and open `LitPath.exe`. The build is not
signed, so the first time, SmartScreen says Windows *protected your PC*: **More info → Run anyway**. Removing LitPath
is deleting the folder.

**Mac.** Unzip it, move `LitPath.app` into Applications and open it. It is not signed by a certificate Apple vouches
for, so the first time, macOS says it cannot check it for malicious software: open **System Settings → Privacy &
Security** and click **Open Anyway** beside LitPath.

Flows, and the skills and schemas they share, live in a **workspace** — a folder of yours, holding `flows/`,
`skills/` and `schemas/`. Settings, runs and logs live in the app's data folder, `%APPDATA%\LitPath\workspace` on
Windows and `~/Library/Application Support/LitPath/workspace` on a Mac. Updating or deleting the app leaves both where
they are.

A downloaded copy updates itself in the background; **Settings → Updates** says what it found and has **Restart to
update**. Choose the channel there too: **Stable** for published releases, or **Nightly** for a build of each day's
changes to the `dev` branch.

## Requirements

- **Windows or macOS, with a desktop Outlook client or a Gmail mailbox.** LitPath drives the real Outlook client over
  COM/AppleScript, not Microsoft Graph — no app registration, no cloud permissions. macOS needs *legacy* Outlook. Gmail
  needs no Outlook, but a Google Cloud client of your own: see [Mailboxes](docs/mailboxes.md#gmail).

## Recommended

An agent to run your nodes on — one of these, or more. None is required: LitPath opens and you can build flows
without them, but a Categorizer, Extractor or Processor runs on one. LitPath includes none of them.

- **[Claude Code](https://code.claude.com/docs/en/setup), installed and signed in**, with a Claude account or an
  Anthropic API key. LitPath runs the `claude` on your computer and reuses its login.
- **The Antigravity CLI (`agy`)**, to run nodes on Gemini and the other models it offers. It needs a permission rule
  per tool — see [Models and agents](docs/models.md#agy).
- **The [Codex CLI](https://developers.openai.com/codex/cli) (`codex`), installed and signed in**, to run nodes on
  OpenAI's models — see [Models and agents](docs/models.md#codex).

Categorizers can also run on **Jev**, TypeSafe AI's model, with a TypeSafe API key — see
[Models and agents](docs/models.md#jev).

## First run

1. The welcome window asks for a workspace. **New workspace** makes a folder for your flows and the skills and schemas
   they share; **Open folder…** uses one you already have, such as a git repository. Then **New flow** gives you a
   canvas. Drag a **Mailbox Trigger** onto it and choose a mailbox.
2. Drag a **Categorizer** onto the canvas and describe two or three kinds of email you actually get. Drag from the
   trigger's *On email* port to its input.
3. Drag a **Processor** per branch, tick a skill, and connect it.
4. Pick a real email you already understand and drag it out of Outlook's message list onto the trigger. It runs
   through the flow straight away, and the runs panel opens to follow it. On a Mac, select the email in Outlook and
   right-click the trigger → *Run the email selected in Outlook* instead. (**Test run…** picks one from a list.)
5. When the path looks right, **Start watching**. Mail already in the folder is left alone — only new mail starts a
   run.

LitPath is made to keep running out of the way. Closing its last window leaves it in the system tray — the menu bar on
a Mac — still watching and finishing its runs. The dot on its icon says what it is doing: green while flows are
watched, amber while a run is under way. On Windows a minimised window goes there too. Click the icon to open LitPath
again; its menu quits it. **Settings → System tray** (**Menu bar** on a Mac) switches either off.
Quitting stops every flow, and starting LitPath again does not switch them back on: open each and **Start watching**
again.

## Documentation

- [Mailboxes](docs/mailboxes.md) — Outlook, Gmail, and moving a mailbox from one to the other
- [Flows](docs/flows.md) — the nodes in detail, the slots data travels in, and workspaces
- [Models and agents](docs/models.md) — fallback models, Claude Code, agy, Codex, Jev, and what runs cost
- [Skills and tools](docs/skills.md) — the workspace's skill library, MCP servers, and the tools a run is handed
- [Runs and the console](docs/runs.md) — what a run records, and what the app logs outside any run
- [Letting an agent drive it](docs/agent-control.md) — LitPath's own MCP server
- [Development](docs/development.md) — running from source, self-checks, architecture
- [Releasing](docs/releasing.md) — the nightly and stable workflows, and signing

## Licence

Copyright © 2026 Dawnlit. LitPath is free software under the **GNU Affero General Public License**, version 3 or
(at your option) any later version, and comes with no warranty. See [LICENSE](LICENSE). The AGPL's network clause is
the point of choosing it: anyone who runs a modified version of this app as a service has to offer its users the
modified source.

The licence covers this repository's own code, not what it talks to. `@anthropic-ai/claude-agent-sdk` is proprietary
("© Anthropic PBC. All rights reserved", subject to Anthropic's
[legal agreements](https://code.claude.com/docs/en/legal-and-compliance)), and `@dawnlit/outlook-bridge` and
`@dawnlit/agent-harness` are Apache-2.0. None is held in this repository: whoever builds the app installs the SDK from
npm, and builds the other two from [checkouts beside this one](docs/development.md#run-from-source). A release build
carries the SDK's own code, but not Claude Code, which anyone who wants it installs from Anthropic.
