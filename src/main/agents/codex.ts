import { lstatSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
    agentEnv,
    type AgentHarness,
    type AgentModel,
    type AgentResult,
    type AgentToolCall,
    clock,
    CODEX_NOT_INSTALLED,
    codexConfig,
    codexStreamReader,
    codexUsageLimit,
    codexWindowsSandbox,
    type Exited,
    pathSpellings,
    runCommand,
} from '@dawnlit/agent-harness';
import { CODEX_MODEL_PREFIX, isCodexModel } from '@shared/flow';
import type { ModelOption } from '@shared/ipc';
import { now, truncate } from '@shared/trace';
import { errorMessage, isObject } from '@shared/util';
import { blockEvent } from './agentTrace';
import { proxyServers } from './mcpProxy';
import { copySkills, skillPluginNames, skillRef } from './skillCopies';
import { strictSchema } from './strictSchema';
import type { AgentBackend, AgentRunRequest, AgentRunResult } from './types';

/**
 * The models the Codex CLI (`codex`) offers — OpenAI's, on the user's own Codex
 * sign-in and plan — for a node whose model is stored as `codex:<id>`. Each run
 * starts in a folder of its own, which holds the workspace's skills where Codex
 * finds them, and none of the user's own Codex config: their MCP servers,
 * plugins, hooks and rules are not a step's. The run's MCP servers are run by
 * this app and served to Codex on loopback, each held to the tools the step was
 * given, and Codex's own ways past them — ChatGPT's connectors, plugins, the
 * browser — are switched off.
 *
 * Codex reads files only through its shell, so the shell is what a step's
 * folders hold: a permissions profile lets it read in the step's folders and
 * write in its write folders alone, offline. A step that may run commands gets a
 * shell that reads anywhere and reaches the network, as Claude's does, though
 * it still writes only in its folders, its scratch folder and the temp folder.
 */

/** The permissions profile each run is given. */
const PROFILE = 'litpath';

/**
 * Codex's features a step has no use for, each a way past the tools the node
 * gives it: ChatGPT's connectors (apps), plugins, the browser and the desktop,
 * images made or read off the disk, memories of the user's other sessions,
 * hooks, suggestions to install more, and subagents.
 */
const FEATURES_OFF = [
    'apps',
    'plugins',
    'remote_plugin',
    'tool_suggest',
    'browser_use',
    'browser_use_external',
    'computer_use',
    'image_generation',
    'view_image',
    'memories',
    'hooks',
    'multi_agent',
    'multi_agent_v2',
];

/** Codex's shell, off for a step with nothing to read or run. */
const SHELL_FEATURES = ['shell_tool', 'unified_exec'];

/** The tools Claude names that reach files or run commands: what Codex's shell stands in for. */
const SHELL_TOOLS = ['Read', 'Glob', 'Grep', 'Bash', 'Skill', 'Write', 'Edit'];

/** A tool call is waited for this long: a tool writing to OneDrive or reading a large workbook can take minutes. */
const TOOL_TIMEOUT_SEC = 600;

/** The features each Codex lists, by its binary as it stands: a Codex updated in place lists its own. */
const listedFeatures = new Map<string, Set<string>>();

/**
 * The features the Codex at `exe` lists, which `--disable` takes: it refuses
 * any other name, and a feature comes and goes between versions. Empty when
 * it cannot say, which leaves them all as Codex has them.
 */
async function featuresOf(exe: string): Promise<Set<string>> {
    let key = exe;
    try {
        const real = realpathSync(exe);
        key = `${real}:${statSync(real).mtimeMs}`;
    } catch {
        // The path as given.
    }
    const known = listedFeatures.get(key);
    if (known) return known;
    const names = new Set<string>();
    const exited = await runCommand(exe, ['features', 'list'], {
        env: agentEnv(),
        onLine: (line) => {
            const name = /^([a-z0-9_]+)\s/.exec(line.trim())?.[1];
            if (name) names.add(name);
        },
    }).catch((): null => null);
    if (exited?.code !== 0) return new Set();
    listedFeatures.set(key, names);
    return names;
}

/**
 * The folders Codex is run from, which its sandbox has to let it read to start
 * its own helper: where it is found, each link on the way to it (its installer's
 * `current`), from the folder the link is in, and the install it leads to. A
 * link at the top of the disk, such as a Mac's `/var`, is the system's own.
 */
function codexFolders(exe: string): string[] {
    const folders = new Set([dirname(exe)]);
    for (let at = resolve(exe); dirname(dirname(at)) !== dirname(at); at = dirname(at)) {
        try {
            if (lstatSync(at).isSymbolicLink()) folders.add(dirname(at));
        } catch {
            break;
        }
    }
    try {
        folders.add(dirname(dirname(realpathSync(exe))));
    } catch {
        // Only where it was found.
    }
    return [...folders];
}

type Access = 'read' | 'write';

/**
 * The profile's filesystem table, written as TOML: each folder by every spelling
 * it has, as Codex may name it by any. A folder given both is written to.
 */
function filesystem(entries: [string, Access][]): string {
    const table = new Map<string, Access>();
    for (const [path, access] of entries) {
        for (const spelled of path.startsWith(':') ? [path] : pathSpellings(path)) {
            if (table.get(spelled) !== 'write') table.set(spelled, access);
        }
    }
    return `{${[...table].map(([path, access]) => `${JSON.stringify(path)}=${JSON.stringify(access)}`).join(', ')}}`;
}

/** A TOML key for a server's name: bare where it can be, quoted otherwise. */
const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key));

/**
 * The tools of each server the step may call: every one (null) for
 * `mcp__<server>`, else those named `mcp__<server>__<tool>`. A server it may
 * call none of is not in it.
 */
function mcpGrants(allowedTools: string[], servers: string[]): Map<string, string[] | null> {
    const grants = new Map<string, string[] | null>();
    for (const entry of allowedTools) {
        const server = servers.find((s) => entry === `mcp__${s}` || entry.startsWith(`mcp__${s}__`));
        if (!server) continue;
        const tools = grants.get(server);
        if (entry === `mcp__${server}`) grants.set(server, null);
        else if (tools !== null) grants.set(server, [...(tools ?? []), entry.slice(`mcp__${server}__`.length)]);
    }
    return grants;
}

/** A model Codex offers, as the model lists show it: stored as `codex:<id>`. */
function codexOption(model: AgentModel): ModelOption {
    return {
        value: `${CODEX_MODEL_PREFIX}${model.id}`,
        displayName: `${model.label} · codex`,
        description: [
            model.description ?? '',
            `${model.label} through the Codex CLI, on its own OpenAI sign-in and plan.`,
            "Codex reads files through its shell, which is held to the node's folders and kept offline unless the node may run commands.",
        ].filter(Boolean).join(' '),
        effortLevels: model.efforts,
    };
}

/** How the step's Claude wording maps onto Codex, after its prompt. */
function environmentNotes(o: {
    servers: string[];
    skills: string[];
    follow: string[];
    pluginNames: string[];
    shell: 'none' | 'folders' | 'anywhere';
    read: string[];
    write: string[];
    web: boolean;
}): string[] {
    const one = o.follow.length === 1;
    const listed = (names: string[]): string => names.map((s) => `\`${s}\``).join(', ');
    const spelled = o.pluginNames.map((p) => `\`${p}:<name>\``).join(' or ');
    const folders = (paths: string[]): string => paths.join(', ');
    return [
        '',
        '--- This environment ---',
        ...(o.servers.length > 0
            ? [
                'A tool named `mcp__<server>__<tool>` above or in a skill is the tool <tool> of the MCP server <server>, ' +
                'whatever name your tools list gives it. Only the MCP tools this step names are yours.',
            ]
            : []),
        ...(o.skills.length > 0
            ? [
                `The workspace's skills are at .agents/skills/<name>/SKILL.md: ${listed(o.skills)}` +
                `${spelled ? `, each also written ${spelled}` : ''}. ` +
                (o.follow.length > 0
                    ? `Before anything else, read the skill${one ? '' : 's'} this step is given — ${listed(o.follow)} — and follow ${one ? 'it' : 'them'}; ` +
                    'read another where the task or a skill calls for it. '
                    : 'Read one where its name fits the task. ') +
                'Where a skill says to load another with the Skill tool, read its SKILL.md; where it says Read, Glob or Grep, read or search with your shell.',
            ]
            : []),
        ...(o.shell === 'none'
            ? ['You cannot run commands or read files here.']
            : o.shell === 'folders'
                ? [
                    `Your shell is for reading and searching files, and reaches ${o.read.length > 0 ? `these folders: ${folders(o.read)}` : 'no folder but the skills'}` +
                    `${o.write.length > 0 ? `; it may also write in ${folders(o.write)}` : ''}. Run nothing else with it: it has no network.`,
                ]
                : o.write.length > 0
                    ? [`Write files only in ${folders(o.write)}.`]
                    : []),
        ...(o.shell !== 'anywhere' && o.write.length === 0 ? ['You cannot write files here but through these MCP tools.'] : []),
        ...(o.web ? [] : ['You cannot search or browse the web here.']),
    ];
}

/** A tool call as the trace names it: an MCP call by the Claude spelling the rest of the app uses. */
function describeTool(call: AgentToolCall): { label: string; input: unknown } {
    if (call.mcp) return {label: `mcp__${call.mcp.server}__${call.mcp.tool}`, input: call.mcp.args};
    return {label: call.name, input: call.input};
}

/** What Codex said went wrong, the message alone where it gave an API error's JSON. */
function said(error: string): string {
    try {
        const parsed: unknown = JSON.parse(error);
        if (isObject(parsed) && isObject(parsed.error) && typeof parsed.error.message === 'string') return parsed.error.message;
    } catch {
        // Not JSON: as it was said.
    }
    return error;
}

/** The last few lines Codex wrote to stderr. */
const tail = (stderr: string): string => stderr.trim().split('\n').slice(-3).join('\n');

async function runCodex(harness: AgentHarness, request: AgentRunRequest): Promise<AgentRunResult> {
    const model = request.model.slice(CODEX_MODEL_PREFIX.length);
    const shown = request.effort ? `${model} at ${request.effort}` : model;
    const fail = (error: string): AgentRunResult => {
        request.onEvent({at: now(), type: 'error', label: error});
        return {ok: false, error};
    };

    const found = harness.locate('codex');
    // Unavailable rather than failed: a fallback on another agent can still take the step.
    if (!found) {
        return {
            ...fail(`${CODEX_NOT_INSTALLED} Set where it is under Settings → Agents.`),
            unavailable: 'Codex is not installed'
        };
    }
    const exe: string = found;

    const workspace = await mkdtemp(join(tmpdir(), 'litpath-codex-'));
    let servers: Awaited<ReturnType<typeof proxyServers>> | undefined;
    try {
        const allowed = request.allowedTools;
        const anywhere = allowed.includes('Bash');
        const web = allowed.includes('WebSearch') || allowed.includes('WebFetch');
        // A judgement on text already in the prompt reaches nothing.
        const noTools = request.tools !== undefined && !request.tools.some((t) => SHELL_TOOLS.includes(t));
        const own = [...new Set([request.cwd, ...(request.additionalDirectories ?? [])])];
        const read = noTools ? [] : request.folders ? [...new Set(request.folders.read)] : own;
        const writesFiles = allowed.includes('Write') || allowed.includes('Edit');
        const write = noTools ? [] : request.folders ? [...new Set(request.folders.write)] : writesFiles ? own : [];

        /** A tool that may have changed something ran. */
        let acted = false;
        const repeatable = new Set(request.repeatableTools ?? []);
        /**
         * Each MCP call the proxy passed on, and each Codex reported: it reports none
         * it makes from inside its own `exec` tool, so the proxy is what says one ran.
         */
        const proxied: string[] = [];
        const reported: string[] = [];
        const grants = mcpGrants(allowed, Object.keys(request.mcpServers ?? {}));
        const granted = Object.fromEntries(Object.entries(request.mcpServers ?? {}).filter(([name]) => grants.has(name)));
        servers = await proxyServers(
            granted,
            request.cwd,
            'Codex',
            (server, tool, keys) =>
                request.onEvent({
                    at: now(),
                    type: 'note',
                    label: `Took the quotes off ${keys.length} key(s) ${shown} wrote inside them, in what it gave mcp__${server}__${tool}`,
                    detail: keys.join('\n'),
                }),
            (server, tool) => {
                const label = `mcp__${server}__${tool}`;
                proxied.push(label);
                if (!repeatable.has(label)) acted = true;
            },
        );
        const serverNames = Object.keys(servers.urls);
        const skills = noTools ? [] : await copySkills(request, workspace);
        const follow = (request.followSkills ?? []).map((ref) => skillRef(ref).name).filter((name) => skills.includes(name));
        const shell = anywhere ? 'anywhere' : read.length + write.length + skills.length > 0 ? 'folders' : 'none';
        const writable = anywhere ? [...new Set([...write, ...(request.additionalDirectories ?? []), tmpdir()])] : write;

        const access: [string, Access][] = [
            [':minimal', 'read'],
            ...codexFolders(exe).map((f): [string, Access] => [f, 'read']),
            [workspace, 'read'],
            ...(anywhere ? [[':root', 'read'] as [string, Access]] : read.map((f): [string, Access] => [f, 'read'])),
            ...writable.map((f): [string, Access] => [f, 'write']),
        ];
        const features = await featuresOf(exe);
        const off = [...FEATURES_OFF, ...(shell === 'none' ? SHELL_FEATURES : [])].filter((f) => features.has(f));

        const args = [
            'exec',
            '--json',
            '--ephemeral',
            '--skip-git-repo-check',
            // None of the user's config.toml, nor the rules that let a command past the sandbox.
            '--ignore-user-config',
            '--ignore-rules',
            '-m',
            model,
            ...codexConfig({
                // Headless: nothing can be approved, so what the profile does not allow is refused.
                approval_policy: 'never',
                web_search: web ? 'live' : 'disabled',
                default_permissions: PROFILE,
                [`permissions.${PROFILE}.network.enabled`]: anywhere,
                ...(request.effort ? {model_reasoning_effort: request.effort} : {}),
                ...(process.platform === 'win32' ? {'windows.sandbox': codexWindowsSandbox() ?? 'unelevated'} : {}),
            }),
            '-c',
            `permissions.${PROFILE}.filesystem=${filesystem(access)}`,
            ...[...grants].flatMap(([name, tools]) => {
                const at = `mcp_servers.${tomlKey(name)}`;
                return [
                    ...codexConfig({
                        [`${at}.url`]: servers?.urls[name] ?? '',
                        [`${at}.default_tools_approval_mode`]: 'approve',
                        [`${at}.tool_timeout_sec`]: TOOL_TIMEOUT_SEC,
                    }),
                    ...(tools ? ['-c', `${at}.enabled_tools=${JSON.stringify(tools)}`] : []),
                ];
            }),
            ...off.flatMap((f) => ['--disable', f]),
        ];
        const strict = request.jsonSchema ? strictSchema(request.jsonSchema) : null;
        if (strict) {
            const schemaFile = join(workspace, 'schema.json');
            await writeFile(schemaFile, JSON.stringify(strict.schema));
            args.push('--output-schema', schemaFile);
        }
        args.push('-');

        const prompt = [
            request.prompt,
            ...(noTools && serverNames.length === 0
                ? []
                : environmentNotes({
                    servers: serverNames,
                    skills,
                    follow,
                    pluginNames: skillPluginNames(request),
                    shell,
                    read,
                    write: writable,
                    web
                })),
        ].join('\n');
        request.onEvent({
            at: now(),
            type: 'prompt',
            label: `Prompt to ${shown} (codex)`,
            detail: truncate(prompt, 20_000)
        });

        const reader = codexStreamReader();
        let result: AgentResult | undefined;
        const onLine = (line: string): void => {
            for (const event of reader.read(line)) {
                switch (event.type) {
                    case 'init':
                        request.onEvent({
                            at: now(),
                            type: 'note',
                            label: `Session ready — Codex ${model}, ${skills.length} skill(s), ${serverNames.length} MCP server(s)`,
                            detail: [
                                `workspace: ${workspace}`,
                                `shell: ${shell === 'anywhere' ? 'reads anywhere, online' : shell === 'folders' ? 'held to the folders, offline' : 'none'}`,
                                `reads: ${anywhere ? '(anywhere)' : read.join(', ') || '(none)'}`,
                                `writes: ${writable.join(', ') || '(none)'}`,
                                `skills: ${skills.join(', ') || '(none)'}`,
                                `mcp: ${serverNames.join(', ') || '(none)'}`,
                            ].join('\n'),
                        });
                        break;
                    case 'text':
                    case 'thinking': {
                        const traced = blockEvent(event);
                        if (traced) request.onEvent(traced);
                        break;
                    }
                    case 'tool-call': {
                        const tool = describeTool(event.call);
                        if (event.call.mcp) reported.push(tool.label);
                        else if (event.call.name === 'apply_patch' || (event.call.name === 'shell' && writable.length > 0)) acted = true;
                        request.onEvent({
                            at: now(),
                            type: 'tool-call',
                            label: tool.label,
                            detail: truncate(JSON.stringify(tool.input, null, 2)),
                        });
                        break;
                    }
                    case 'tool-result': {
                        const tool = describeTool(event.call);
                        request.onEvent({
                            at: now(),
                            type: 'tool-result',
                            label: `${tool.label} → ${event.isError ? 'error' : 'ok'}`,
                            detail: truncate(event.output),
                        });
                        break;
                    }
                    case 'result':
                        result = event.result;
                        break;
                }
            }
        };

        let exited: Exited;
        try {
            exited = await runCommand(exe, args, {
                cwd: workspace,
                input: prompt,
                signal: request.signal,
                env: agentEnv(),
                onLine
            });
        } catch (e) {
            const error = e as NodeJS.ErrnoException;
            if (error.code === 'ENOENT') {
                return {
                    ...fail(`Codex is not installed, or not at ${exe}. Set where it is under Settings → Agents.`),
                    unavailable: `Codex is not installed, or not at ${exe}`,
                };
            }
            return fail(errorMessage(e));
        }

        const unreported = proxied.filter((label) => {
            const at = reported.indexOf(label);
            if (at < 0) return true;
            reported.splice(at, 1);
            return false;
        });
        if (unreported.length > 0) {
            request.onEvent({
                at: now(),
                type: 'note',
                label: `Codex also called ${unreported.length} MCP tool(s) it did not report, from inside its own tools`,
                detail: unreported.join('\n'),
            });
        }

        /** Why another model should take the step, when Codex could not and nothing that changes things ran. */
        const unavailableFor = async (error: string): Promise<string | null> => {
            if (acted) return null;
            if (/\bnot (?:logged|signed) in\b|\bcodex login\b/i.test(error)) return 'Codex is not signed in';
            const limit = codexUsageLimit(error);
            if (!limit) return null;
            // What the account's limits say now, so a step after this one passes Codex over.
            await harness.usage('codex', {signal: request.signal}).catch(() => []);
            const until = Math.max(limit.until ?? 0, harness.heldUntil('codex', model));
            return until ? `Codex's usage limit is reached until ${clock(until)}` : "Codex's usage limit is reached";
        };
        const failed = async (error: string): Promise<AgentRunResult> => {
            const older = /unknown configuration field|unexpected argument|unknown feature flag/i.test(error)
                ? ' LitPath needs a newer Codex: update it, or pick another model for this node.'
                : '';
            const unavailable = await unavailableFor(error);
            const result = fail(`${error}${older}`);
            return unavailable ? {...result, unavailable} : result;
        };

        if (!result) {
            const error = said(reader.error) || tail(exited.stderr) || `exit ${exited.code}`;
            return failed(`Codex ended before its turn did: ${error}`);
        }
        const usage = result.usage ?? {};
        request.onEvent({
            at: now(),
            type: 'note',
            label: `Codex ${shown} finished in ${result.durationMs === undefined ? '?' : (result.durationMs / 1000).toFixed(1)}s`,
            detail: `input tokens: ${usage.input_tokens ?? '?'} (cached: ${usage.cached_input_tokens ?? '?'}), output: ${usage.output_tokens ?? '?'}, reasoning: ${usage.reasoning_output_tokens ?? '?'}`,
        });
        if (!result.ok) return failed(`Codex ended with an error: ${said(result.error ?? '') || tail(exited.stderr)}`);
        if (!strict) return {ok: true};

        let answer: unknown;
        try {
            answer = JSON.parse(result.response);
        } catch {
            return fail('Codex returned no structured output for the requested schema.');
        }
        return {ok: true, structured: strict.restore(answer)};
    } catch (e) {
        return fail(errorMessage(e));
    } finally {
        await servers?.close();
        await rm(workspace, {recursive: true, force: true});
    }
}

/** The models Codex offers, for a model stored as `codex:<id>`. */
export function codexBackend(harness: AgentHarness): AgentBackend {
    return {
        id: 'codex',
        owns: isCodexModel,
        // None while Codex is not installed or not signed in, never a failure.
        listModels: () => harness.models('codex').then((models) => models.map(codexOption), () => []),
        // The limit belongs to the account, so it holds every model alike.
        heldUntil: (model) => harness.heldUntil('codex', model.slice(CODEX_MODEL_PREFIX.length)),
        status: () => harness.status('codex'),
        run: (request) => runCodex(harness, request),
    };
}
