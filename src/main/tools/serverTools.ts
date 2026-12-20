import { app } from 'electron';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { type CallToolResult, CallToolResultSchema, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { withToolPath } from '@dawnlit/agent-harness';
import type { McpServerTool } from '@shared/settings';
import { errorMessage } from '@shared/util';
import { requireServer, type UsableServer } from '../store/mcpStore';

/**
 * The tools one of the workspace's servers offers, asked of the server itself,
 * so a Processor can be handed the few it needs rather than all of them, and
 * the one call a Tool node makes. A server is started only once it has been allowed.
 */

/** How long a listing is reused. Starting a server costs seconds; its tools rarely change. */
const TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 30_000;
/** How long a call is waited for: as long as an agent's own, since a tool may write to OneDrive or read a large workbook. */
const CALL_TIMEOUT_MS = 10 * 60_000;

const listed = new Map<string, { at: number; tools: Promise<McpServerTool[]> }>();

function transportFor(launch: UsableServer['launch']): Transport {
    if (launch.type === 'http' || launch.type === 'sse') {
        const url = new URL(launch.url);
        const requestInit = launch.headers ? {headers: launch.headers} : undefined;
        return launch.type === 'http'
            ? new StreamableHTTPClientTransport(url, {requestInit})
            : new SSEClientTransport(url, {requestInit});
    }
    return new StdioClientTransport({
        command: launch.command,
        args: launch.args ?? [],
        // Laid over the transport's own environment, which carries this app's PATH.
        env: withToolPath(launch.env ?? {}),
        cwd: launch.cwd,
        stderr: 'ignore',
    });
}

/** Every tool the server lists, a page at a time where it pages them. */
async function everyTool(client: Client): Promise<McpServerTool[]> {
    const all: McpServerTool[] = [];
    let cursor: string | undefined;
    do {
        const page = await client.listTools(cursor === undefined ? undefined : {cursor});
        all.push(...page.tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            inputSchema: t.inputSchema
        })));
        cursor = page.nextCursor;
    } while (cursor);
    return all.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Starts or reaches the server, lists its tools, and hands both to `use`; the
 * server is let go of when that is done. Only starting and listing are held to
 * `TIMEOUT_MS`. `signal` gives up on them at once.
 */
async function withServer<T>(
    launch: UsableServer['launch'],
    use: (client: Client, tools: McpServerTool[]) => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    const client = new Client({name: 'litpath', version: app.getVersion()});
    try {
        return await use(client, await opened(client, launch, signal));
    } finally {
        await client.close().catch(() => undefined);
    }
}

async function opened(client: Client, launch: UsableServer['launch'], signal?: AbortSignal): Promise<McpServerTool[]> {
    let timer: NodeJS.Timeout | undefined;
    let giveUp = (): void => undefined;
    const stopped = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`it did not answer within ${TIMEOUT_MS / 1000} seconds`)), TIMEOUT_MS);
        giveUp = () => reject(new Error('cancelled'));
        if (signal?.aborted) giveUp();
        else signal?.addEventListener('abort', giveUp, {once: true});
    });
    // Nothing may be waiting on it yet when it rejects.
    stopped.catch(() => undefined);
    try {
        await Promise.race([client.connect(transportFor(launch)), stopped]);
        return await Promise.race([everyTool(client), stopped]);
    } catch (e) {
        if (launch.type === 'stdio' && (e as NodeJS.ErrnoException)?.code === 'ENOENT') {
            if (process.platform !== 'win32' && /^cmd(?:\.exe)?$/i.test(launch.command.trim())) {
                throw new Error(
                    `"${launch.command}" is a Windows command interpreter; use the program name directly (such as npx or node) on this system`,
                );
            }
            throw new Error(`could not find "${launch.command}" on PATH`);
        }
        throw e;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
    }
}

const ask = (launch: UsableServer['launch']): Promise<McpServerTool[]> =>
    withServer(launch, (_, tools) => Promise.resolve(tools));

/** The arguments a tool cannot be called without. */
const requiredOf = (tool: McpServerTool): string[] =>
    Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required.filter((name) => typeof name === 'string') : [];

/**
 * Whether a call that threw was refused by the server, which then did nothing.
 * Any other way it ends, the server may have done what was asked and only the
 * answer been lost.
 */
const wasRefused = (e: unknown): boolean =>
    e instanceof McpError && e.code !== ErrorCode.RequestTimeout && e.code !== ErrorCode.ConnectionClosed;

/**
 * Calls one tool of one of the workspace's servers, once: never again by itself,
 * since a write whose answer was lost may still have been made. `onCall` hears
 * of it just before it is sent. Throws, as a sentence, when the server cannot
 * be reached, lacks the tool, or gives no answer; a tool that answers with an
 * error is a result like any other.
 */
export async function callServerTool(
    server: string,
    name: string,
    args: Record<string, unknown>,
    {signal, onCall}: { signal: AbortSignal; onCall(): void },
): Promise<CallToolResult> {
    const {launch} = await requireServer(server);
    let sent = false;
    try {
        return await withServer(launch, async (client, tools) => {
            const tool = tools.find((t) => t.name === name);
            if (!tool) throw new Error(`it offers no tool called ${name}`);
            const missing = requiredOf(tool).filter((arg) => !(arg in args));
            if (missing.length > 0) {
                throw new Error(`${name} cannot be called without ${missing.join(', ')}, which the run filled with nothing`);
            }
            onCall();
            sent = true;
            // Not `callTool`, which throws over a result that breaks the tool's own
            // output schema, as if the call had not been made: the node checks it itself.
            return await client.request({method: 'tools/call', params: {name, arguments: args}}, CallToolResultSchema, {
                signal,
                timeout: CALL_TIMEOUT_MS,
                resetTimeoutOnProgress: true,
            });
        }, signal);
    } catch (e) {
        if (!sent) throw new Error(`${server} was not called: ${errorMessage(e)}.`);
        if (wasRefused(e)) throw new Error(`${server} refused the call to ${name}: ${errorMessage(e)}`);
        throw new Error(
            `${name} gave no answer: ${errorMessage(e)}. What it does may still have been done, so check before running this email again.`,
        );
    }
}

export async function listServerTools(server: string): Promise<McpServerTool[]> {
    const {launch} = await requireServer(server);
    // Keyed by how the server is started, so editing its file, or a value set for it, asks again.
    const key = JSON.stringify(launch);
    const hit = listed.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.tools;
    const entry = {at: Date.now(), tools: ask(launch)};
    listed.set(key, entry);
    // A failure is not kept: the next look should try the server again.
    entry.tools.catch(() => {
        if (listed.get(key) === entry) listed.delete(key);
    });
    return entry.tools;
}
