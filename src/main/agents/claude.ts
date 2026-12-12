import { resolve } from 'node:path';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import {
    agentEnv,
    type AgentHarness,
    type AgentModel,
    CLAUDE_NOT_INSTALLED,
    claudeStreamReader,
    clock,
    holdUsage,
    sdkExecutable,
    usageHeldUntil,
    usageLimit,
    waitForUsage,
} from '@dawnlit/agent-harness';
import type { ModelOption } from '@shared/ipc';
import { now, truncate } from '@shared/trace';
import { errorMessage } from '@shared/util';
import { blockEvent, liveBlock } from './agentTrace';
import { folderHook, writeRules } from './folderPolicy';
import type { AgentBackend, AgentHost, AgentMcpServer, AgentRunRequest, AgentRunResult } from './types';

/**
 * Claude through the Claude Agent SDK, and so the one mapping from the SDK's
 * messages, as the agent harness reads them, onto a pass's trace events. Where
 * Claude Code is installed, and its models, sign-in and usage, are asked through
 * the harness too.
 */

/** A model the Claude login offers, as the model lists show it. */
function claudeOption(model: AgentModel): ModelOption {
    return {
        value: model.id,
        resolvedModel: model.resolvedModel,
        // Marked like agy's, as the two share one list.
        displayName: `${model.label} · claude`,
        description: model.description ?? '',
        effortLevels: model.efforts,
    };
}

/**
 * Built-in tools a step can call again without doing anything twice: they only
 * read. Any tool but these and the request's repeatable ones may have drafted,
 * filed or written a record, so a step cut short after one is not repeated.
 */
const REPEATABLE_TOOLS = ['ToolSearch', 'Skill', 'Read', 'Glob', 'Grep'];

interface Attempt {
    structured?: unknown;
    error?: string;
    /** A tool outside REPEATABLE_TOOLS ran. */
    acted: boolean;
}

/**
 * The run's MCP servers as the SDK takes them. It has no folder of a command's
 * own to start it in — Claude Code starts each in the run's — so a server whose
 * definition names another is refused rather than started where its relative
 * paths lead elsewhere.
 */
function claudeServers(servers: Record<string, AgentMcpServer>, cwd: string): NonNullable<Options['mcpServers']> {
    const out: NonNullable<Options['mcpServers']> = {};
    for (const [name, server] of Object.entries(servers)) {
        if (server.type === 'sdk' || server.type === 'http' || server.type === 'sse') {
            out[name] = server;
        } else {
            if (server.cwd && resolve(server.cwd) !== resolve(cwd)) {
                throw new Error(
                    `MCP server "${name}" has to start in ${server.cwd}, and Claude starts every server in ${cwd}. ` +
                    'Take its cwd out of its definition, or pick an agy model for this node.',
                );
            }
            out[name] = {
                type: 'stdio',
                command: server.command,
                ...(server.args ? {args: server.args} : {}),
                ...(server.env ? {env: server.env} : {}),
            };
        }
    }
    return out;
}

async function runClaude(harness: AgentHarness, host: AgentHost, request: AgentRunRequest): Promise<AgentRunResult> {
    const exe = harness.locate('claude');
    // Unavailable rather than failed: a fallback on another agent can still take the step.
    if (!exe) {
        return {...settle(request, {error: CLAUDE_NOT_INSTALLED, acted: false}), unavailable: CLAUDE_NOT_INSTALLED};
    }

    // Lazy: the SDK pulls in a large dependency graph, and a flow with no AI node
    // should not pay for it.
    const {query} = await import('@anthropic-ai/claude-agent-sdk');

    const repeatable = new Set([...REPEATABLE_TOOLS, ...(request.repeatableTools ?? [])]);

    let executable: string;
    let mcpServers: NonNullable<Options['mcpServers']>;
    try {
        // The SDK starts the binary itself, so npm's claude.cmd is followed to what it starts.
        executable = sdkExecutable(exe);
        mcpServers = claudeServers(request.mcpServers ?? {}, request.cwd);
    } catch (e) {
        return settle(request, {error: errorMessage(e), acted: false});
    }

    const options: Options = {
        model: request.model,
        cwd: request.cwd,
        allowedTools: request.allowedTools,
        // Only the servers this app passes in. Otherwise the run would inherit the
        // machine's Claude Code config and behave differently on another desktop.
        strictMcpConfig: true,
        mcpServers,
        // On the command line, which any Claude Code the user installed reads. From
        // Agent SDK 0.3.336 the default is stdin, which needs Claude Code 2.1.326 or
        // newer. The servers' env and headers are then on the command line too.
        mcpServersDelivery: 'argv',
        // Without a parent Claude Code session's variables, which would tell the CLI it
        // runs inside that session, and with the tool folders on the PATH, where Claude
        // Code finds each server's command and the server inherits it.
        env: agentEnv(),
        // A background run has no prompting surface, so anything not pre-approved
        // is denied rather than left hanging.
        permissionMode: 'dontAsk',
        // None: a workspace's own Claude Code settings and skills are not a step's.
        settingSources: [],
        persistSession: false,
        includePartialMessages: request.onLive !== undefined,
        pathToClaudeCodeExecutable: executable,
        stderr: (data) => {
            const line = data.trim();
            if (line) request.onEvent({at: now(), type: 'error', label: 'claude stderr', detail: line});
        },
    };

    if (request.skillPlugins?.length) {
        options.plugins = request.skillPlugins.map((path) => ({type: 'local', path, skipMcpDiscovery: true}));
    }
    const directories = [
        ...new Set([...(request.additionalDirectories ?? []), ...(request.folders?.read ?? []), ...(request.folders?.write ?? [])]),
    ];
    if (directories.length > 0) options.additionalDirectories = directories;
    if (request.folders) {
        // The hook refuses whatever reaches outside the folders; the rules let an
        // edit into a write folder, which the hook alone cannot under `dontAsk`.
        options.hooks = {PreToolUse: [{hooks: [folderHook(request.folders, request.skillPlugins ?? [])]}]};
        options.allowedTools = [...request.allowedTools, ...writeRules(request.folders)];
    }
    if (request.tools) options.tools = request.tools;
    if (request.disallowedTools?.length) options.disallowedTools = request.disallowedTools;
    // The SDK's type names only the levels it knew when it was built; the node's
    // came from the CLI's own list for the model.
    if (request.effort) options.effort = request.effort as Options['effort'];
    if (request.skills && request.skills.length > 0) options.skills = request.skills;
    if (request.jsonSchema) options.outputFormat = {type: 'json_schema', schema: request.jsonSchema};
    if (request.signal) {
        const controller = new AbortController();
        // A cancel can land while the SDK loads or the run's servers are set up,
        // before there is a listener to hear it.
        if (request.signal.aborted) controller.abort();
        else request.signal.addEventListener('abort', () => controller.abort(), {once: true});
        options.abortController = controller;
    }

    request.onEvent({
        at: now(),
        type: 'prompt',
        label: `Prompt to ${request.model}`,
        detail: truncate(request.prompt, 20_000),
    });

    const attempt = async (): Promise<Attempt> => {
        const reader = claudeStreamReader();
        const live = liveBlock(request.onLive);
        let structured: unknown;
        let error: string | undefined;
        let acted = false;
        try {
            for await (const message of query({prompt: request.prompt, options})) {
                for (const event of reader.read(message)) {
                    switch (event.type) {
                        case 'init':
                            request.onEvent({
                                at: now(),
                                type: 'note',
                                label: `Session ready — ${event.tools?.length ?? 0} tools, ${event.skills?.length ?? 0} skills`,
                                detail: [
                                    `model: ${event.model}`,
                                    `cwd: ${event.cwd}`,
                                    `skills: ${event.skills?.join(', ') || '(none)'}`,
                                    `mcp: ${event.mcpServers?.map((s) => `${s.name}=${s.status}`).join(', ') || '(none)'}`,
                                ].join('\n'),
                            });
                            break;
                        case 'delta':
                            live.grow(event);
                            break;
                        case 'text':
                        case 'thinking': {
                            // Whole now, so it is traced rather than shown growing.
                            live.clear();
                            const traced = blockEvent(event);
                            if (traced) request.onEvent(traced);
                            break;
                        }
                        case 'tool-call':
                            live.clear();
                            if (!repeatable.has(event.call.name)) acted = true;
                            request.onEvent({
                                at: now(),
                                type: 'tool-call',
                                label: event.call.name,
                                detail: truncate(JSON.stringify(event.call.input, null, 2)),
                            });
                            break;
                        case 'tool-result':
                            request.onEvent({
                                at: now(),
                                type: 'tool-result',
                                label: `${event.call.name} → ${event.isError ? 'error' : 'ok'}`,
                                detail: truncate(event.output),
                            });
                            break;
                        case 'result':
                            if (event.result.status === 'success') structured = event.result.structured;
                            else error = `Claude ended with "${event.result.status}"`;
                            break;
                    }
                }
            }
        } catch (e) {
            // query() throws after yielding a non-success result, so the events captured
            // above stay — this only fills in the message.
            error = errorMessage(e);
        }
        // A block cut off mid-way never arrives whole.
        live.clear();
        return {structured, error, acted};
    };

    for (; ;) {
        const held = usageHeldUntil();
        if (held && request.waitOutLimit === false) {
            const unavailable = `Claude is at its usage limit until ${clock(held)}`;
            return {...settle(request, {error: unavailable, acted: false}), unavailable};
        }
        if (held) {
            request.onEvent({
                at: now(),
                type: 'note',
                label: `Waiting for Claude's usage limit to reset at ${clock(held)}`
            });
        }
        try {
            await waitForUsage(request.signal);
        } catch {
            return settle(request, {
                error: 'Cancelled while waiting for Claude’s usage limit to reset.',
                acted: false
            });
        }

        const result = await attempt();
        const limit = result.error ? usageLimit(result.error) : null;
        if (!limit) return settle(request, result);
        if (holdUsage(limit)) {
            host.warn(`Claude's usage limit was hit, so every run waits until ${clock(limit.until)}`, result.error);
        }
        // Asking again would repeat what those tools did.
        if (result.acted) {
            return settle(request, {
                ...result,
                error: `${result.error} — it came mid-step, after tools that change things had run, so the step is not repeated: run this email again once the limit resets.`,
            });
        }
        if (request.waitOutLimit === false) {
            return {
                ...settle(request, result),
                unavailable: `Claude hit its usage limit, which lifts at ${clock(limit.until)}`
            };
        }
        request.onEvent({at: now(), type: 'error', label: result.error ?? 'usage limit'});
    }
}

function settle(request: AgentRunRequest, {structured, error}: Attempt): AgentRunResult {
    // No structured output means the question went unanswered, whatever text came
    // back with it.
    if (!error && request.jsonSchema && structured === undefined) {
        error = 'Claude returned no structured output for the requested schema.';
    }

    if (error) request.onEvent({at: now(), type: 'error', label: error});

    return {ok: !error, structured, error};
}

/** Claude takes any model another backend does not claim: its aliases carry no prefix. */
export function claudeBackend(host: AgentHost, harness: AgentHarness): AgentBackend {
    return {
        id: 'claude',
        owns: () => true,
        // None while Claude Code is not installed, so the other agents' models still list.
        listModels: async () => (harness.locate('claude') ? (await harness.models('claude')).map(claudeOption) : []),
        // The limit belongs to the login, so it holds every model alike.
        heldUntil: usageHeldUntil,
        status: () => harness.status('claude'),
        run: (request) => runClaude(harness, host, request),
    };
}
