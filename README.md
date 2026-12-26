# LitPath

*A [Dawnlit](https://github.com/dawnlit-ai) project.*

Automate your email by drawing it. Drag nodes onto a canvas and connect them, and each new email in Outlook or Gmail
follows the path you drew. Claude, or another model you choose, does the reading and deciding. Every run is recorded, so
you can see why an email went where it did.

![licence](https://img.shields.io/badge/licence-AGPL--3.0-blue) ![by](https://img.shields.io/badge/by-Dawnlit-0f9d58) ![stack](https://img.shields.io/badge/Electron-informational) ![stack](https://img.shields.io/badge/React-19-informational) ![stack](https://img.shields.io/badge/TypeScript-7-informational)

## How it works

A **flow** starts at a mailbox and takes each email down one path:

```
Mailbox  ──▶  Categorizer  ──┬─ "Invoice"  ─▶  Processor  ─┬─ Done          ─▶  Terminal
                             │                             ├─ Needs review  ─▶  Terminal
                             │                             └─ Error         ─▶  Terminal
                             ├─ "Support"  ─▶  Processor  ──▶  …
                             └─ Unmatched  ─▶  Terminal
```

| Node                | What it does                                                               |
|---------------------|----------------------------------------------------------------------------|
| **Mailbox Trigger** | Starts a run for each new email in the folders you tick                    |
| **Categorizer**     | A model picks one branch, by descriptions you write                        |
| **Switch**          | Rules pick the branch, with no model                                       |
| **Extractor**       | A model pulls the details you want out of the email                        |
| **Processor**       | A model does a job with the email, following your [skills](docs/skills.md) |
| **Tool**            | Calls one tool of an MCP server, with no model                             |
| **Create email**    | Drafts a reply, or a new email, from a template                            |
| **Send**            | Sends the drafts made earlier in the run                                   |
| **Move email**      | Files the email in a folder                                                |
| **Sub-flow**        | Runs another flow as one step                                              |
| **Terminal**        | Ends the run, and records how it ended                                     |

**Nothing is sent unless you say so.** Drafts wait in the mailbox for a person. Only a Send node can send, only once you
switch its sending on, and never in a test run.

## Download

Get the newest version from **[dawnlit.com/download](https://dawnlit.com/download)**. The same files are on the
[releases page](https://github.com/dawnlit-ai/litpath/releases): take the one ending in `Portable.zip` for `win-x64`,
`win-arm64`, `osx-arm64` (Apple silicon) or `osx-x64` (Intel Mac), or in `.AppImage` for `linux-x64` or `linux-arm64`.
There is no installer.

- **Windows.** Unzip it somewhere you can write to, not Program Files, and open `LitPath.exe`. The build isn't signed,
  so the first time, Windows says it *protected your PC*: choose **More info → Run anyway**.
- **Mac.** Unzip it, move `LitPath.app` into Applications and open it. The first time, macOS says it can't check it for
  malicious software: open **System Settings → Privacy & Security** and click **Open Anyway**.
- **Linux**, with Gmail only. Make the file executable (`chmod +x`) and open it. On Ubuntu 24.04 and newer it takes
  [one more step](docs/linux.md#ubuntu-2404-and-newer).

LitPath updates itself. **Settings → Updates** switches between **Stable** releases and **Nightly** builds.

## What you need

- **A mailbox.** Either Outlook on this computer (on a Mac, *legacy* Outlook), with nothing to register, or Gmail, which
  needs a [Google Cloud client](docs/mailboxes.md#gmail) of your own. On Linux it has to be Gmail.
- **An AI agent**, for the nodes that use a model. [Claude Code](https://code.claude.com/docs/en/setup), installed and
  signed in, is all you need. Codex, Antigravity and Jev work too: see [Models and agents](docs/models.md).

## First run

1. Choose a **workspace**, the folder your flows, skills and schemas are kept in. **New workspace** makes one.
2. Click **New flow**, drag a **Mailbox Trigger** onto the canvas, and choose a mailbox.
3. Add a **Categorizer**, connect the trigger to it, and describe two or three kinds of email you get.
4. Add a **Processor** for each kind, tick a skill, and connect it.
5. Click **Test run…** and pick an email you know, to see the path it takes.
6. When that looks right, click **Start watching**. Only email that arrives from then on starts a run.

Closing the window leaves LitPath [running in the background](docs/runs.md#running-in-the-background), in the system
tray (the menu bar on a Mac), though on Linux only once you switch that on. Quitting it stops every flow, and you start
each one again yourself the next time.

Your workspace is yours to keep where you like. Settings, runs and logs are in `%APPDATA%\LitPath\workspace`,
`~/Library/Application Support/LitPath/workspace` on a Mac, or `~/.config/LitPath/workspace` on Linux. Updating or
deleting the app leaves both alone.

## Documentation

- [Mailboxes](docs/mailboxes.md): Outlook, Gmail, and moving from one to the other
- [Flows](docs/flows.md): every node in detail, and the data they pass on
- [Models and agents](docs/models.md): which models can run a node, and what runs cost
- [Skills and tools](docs/skills.md): what a model is told, and what it may use
- [Runs and the console](docs/runs.md): what a run records
- [LitPath on Linux](docs/linux.md): what differs there, and opening it on Ubuntu
- [Letting an agent drive it](docs/agent-control.md): LitPath's own MCP server
- [Development](docs/development.md): running from source
- [Releasing](docs/releasing.md): nightly and stable builds, and signing

## Licence

Copyright © 2026 Dawnlit. LitPath is free software under the **GNU Affero General Public License**, version 3 or (at
your option) any later version, and comes with no warranty. If you run a modified version as a service, you have to
offer its users the modified source. See [LICENSE](LICENSE).

That covers the code in this repository. Of what a release is built with, Anthropic's Claude Agent SDK is proprietary,
under [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance), and `@dawnlit/outlook-bridge` and
`@dawnlit/agent-harness` are Apache-2.0. Claude Code isn't included.
