# Models and agents

LitPath runs your nodes on agents you install yourself: Claude Code, the Antigravity CLI (`agy`), the Codex CLI
(`codex`), or any of them together. None is required — LitPath opens and you can build flows without them — but a
Categorizer, Extractor or Processor runs on one, so installing at least one is recommended. A Categorizer can also run on [Jev](#jev), TypeSafe AI's model, with
an API key. **Settings → Agents** shows each one's version, whether it is signed in, and how much of its plan's 5-hour
and weekly limits it has used.

It also lists the agents in order. The model lists offer each agent's models in that order, and a new node starts on the
first one's it can run on — move Antigravity above Claude and new nodes start on one of agy's models. Switch an agent
off and its models leave the lists, it is no longer checked, and a step on one of its models goes straight to its next
model; one agent always stays on.

## Fallback models

A Categorizer, Extractor or Processor runs on one **Model**, at the effort level set beside it. What it goes on to when
that model cannot take the step is set once for every step, under **Fallback models** in **Settings → Agents**: agy's
Sonnet, say, then agy's Gemini Pro, then Claude's own Sonnet, each at its own level. Drag a model up or down the list to
change its turn, or switch one off to pass it over without losing it. Jev's models are not offered there: Jev answers a
Categorizer's question and nothing else. The list starts empty, so until you fill it in a step waits for its own model,
as before.

A node's **Fall back to the models in Settings → Agents** box is ticked unless you untick it. Untick it for a step a
weaker model should not take: it then waits for its own model's limit to lift, whatever Settings lists. The inspector
says under the box what the step would go on to now, in turn. A model the step has already tried is not tried again from
the list, at another level either: it is the same quota.

A step moves on only when the model before is at its usage limit, or its agent is switched off, not installed or cannot
be reached — and never once the step has changed something: a Processor that wrote a file, ran a command or called a
server tool before its quota ran out is not run again. A model known to be at its limit is passed over until the reset
its agent named, and the run's trace says each time a step moved on and why. The last model waits for its limit to
reset rather than failing, as a step with no fallbacks does.

A node made before Settings had fallback models may list several models of its own. It keeps them, shown under *Its own
fallbacks*, and tries them in turn before Settings' list. Remove one to leave it to Settings: a node's own fallbacks can
no longer be added.

## Claude Code

Install [Claude Code](https://code.claude.com/docs/en/setup) and sign in, with a Claude account or an Anthropic API
key. LitPath does not include it: it drives Claude through the Claude Agent SDK, which runs the `claude` installed on
your computer — found where Claude Code's installers put it or on the PATH, or at the path set under
**Settings → Agents** — and reuses its login.

The inspector's model lists come from that login, marked *· claude*, so a new model appears without a new build of
the app. So do the effort levels, which differ from model to model. While Claude is listed first, new nodes start on
`opus`, the alias for the newest Opus.

Until Claude Code is installed, Settings → Agents says so, Claude's models are missing from the lists, new nodes start
on the first model another agent offers instead, and a step on a Claude model goes to its fallback if it has one.

## agy

The Antigravity CLI runs a node on Gemini, and on the Claude and GPT models beside it, which spend agy's own Google
quota rather than your Claude plan. agy keeps one quota for its Gemini models and another for its Claude and GPT ones,
so Gemini still answers once agy's Claude models are used up.

Install it and sign in. It is found where it installs itself, in `~/.local/bin`, or at the path set under
**Settings → Agents**. Its models join the model lists marked *· agy*, each with the effort levels agy lists it at;
agy gives them no default level, so a node on one always names its level.

agy's Orchestrators are listed once, as *Orchestrator · agy*, which takes no level: one model plans and another carries
the plan out, the two you set in agy's own `/model`. agy lists one Orchestrator per planner it offers, but whichever
is started plans with the one `/model` sets, so a node saved on any of them runs the same way.

Each run gets a workspace of its own holding the node's skills and servers, with a hook that refuses every tool the
node was not given — agy's shell, browser and web search included. The hook can refuse but not grant: headless, agy
calls an MCP tool only when its own settings allow it, so **each tool a node uses needs a rule** under
`permissions.allow` in `~/.gemini/antigravity-cli/settings.json`:

```
mcp(litpath_<server>/<tool>)
```

A run that is refused one says which rules to add. agy reads the folders a Processor ticks, but writes in none, so a
Processor that runs commands, writes in a folder, or still reads and writes files anywhere cannot run on agy.

Gemini 4 sometimes writes a key with a space or a stop in it with quotes kept inside the name — `"B/L NO."` or
`'B/L NO.'` for `B/L NO.` — in an object whose keys a schema leaves open. LitPath takes those quotes off in the node's result, and in
every MCP tool call: it runs the node's servers itself and serves each to agy through a proxy that unquotes the keys
before the tool reads them. The trace notes each time it did.

## Codex

The Codex CLI runs a node on OpenAI's models — those your Codex account lists — which spend your Codex plan's limits
rather than your Claude plan. Codex's limit belongs to the whole account, so once it is reached every Codex model is
passed over until it lifts. A step on the last model of its list fails then rather than waiting for it, since the
limit may not lift for days.

Install it and sign in with `codex login`. It is found where its installer puts it, on the PATH, or at the path set
under **Settings → Agents**. Its models join the model lists marked *· codex*, each with the reasoning levels Codex
lists for it.

Each run starts in a folder of its own, holding the node's skills where Codex reads them, and with none of your own
Codex config: the MCP servers, plugins, hooks and rules you keep in `~/.codex` stay yours. LitPath runs the node's
servers itself and serves each to Codex through a proxy on loopback, offering only the tools the node ticks, so no
permission rule is needed. Codex's ChatGPT connectors, plugins, browser and computer use, memories and subagents are
switched off for the run, and so is web search.

Codex reads files only through its shell, so its shell is what a node's folders hold: Codex's own sandbox lets it read
in the folders the node ticks, write in those it may write in, and reach nothing else, with no network. Tick
**Run commands** and its shell reads anywhere and reaches the network, as Claude's does, though it still writes only in
the node's folders, the run's scratch folder and the temp folder.

A step's result is held to its schema by Codex's structured output, which is stricter than a schema may be: every
field present, no key left open. LitPath rewords the schema for it — an optional field may be null, an open object is
asked for as JSON text — and reads the answer back into the schema's own shape, so a schema needs no change for Codex.

Codex does not report a tool it calls from inside its own tools, nor a command its sandbox refuses, so the trace may
leave one out. A call to one of the node's servers is still noted, as LitPath's proxy sees it, and still counts as the
step having changed something.

## Jev

[Jev](https://typesafe.ai) is TypeSafe AI's model. It writes no text: asked a question with named answers, it gives
each answer a probability. That is exactly a Categorizer's question, so a Categorizer can run on it — and no other
node can, or is offered its models. It is much cheaper and faster than an agent for the one call a Categorizer makes,
and it spends none of the CLI agents' limits, which leaves them to the Processors.

It is off until you switch it on under **Settings → Agents**, since each email a Categorizer sorts on it is sent to
TypeSafe AI. Give it an API key there — kept encrypted on this computer and never shown again — or set
`TYPESAFE_AI_API_KEY` in LitPath's environment. Its models join a Categorizer's list marked *· jev*: `jev-latest`,
which moves to each new release, and `jev-preview`. TypeSafe lists no versions, so a version seen answering —
`jev-1.14.0`, say — joins the list once it has, for a node to be pinned to.

A Categorizer on Jev routes the email by its most likely category, as on any model, but gives no reason: its summary
names the runner-up instead (*Sales · 77%, then Support · 18%*). The trace shows the question sent, the whole answer,
and the tokens it took. A refused key, an outage that outlasts two retries, or a rate limit hands the step to its next
model; on the last one, a rate limit is waited out.

## Costs

Every Categorizer pass is one model call; every Processor pass is an agent loop that runs until the agent is done.
The app neither caps nor records what either spends — that is left to your plan or API account, and to whatever usage
view it gives you. Classification runs about a cent on Opus; a processing run depends entirely on the skill. Jev bills
the key by input token, and its trace says how many each pass took: a few hundred for a short email.
