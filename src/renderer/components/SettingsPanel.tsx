import type { JSX, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import {
    type AboutInfo,
    AGENT_IDS,
    AGENT_KEY_VARIABLES,
    AGENT_NAMES,
    type AgentControlSettings,
    type AgentControlStatus,
    type AgentId,
    type AgentKeySource,
    CONCURRENT_RUNS_RANGE,
    type DisplayArea,
    findFolder,
    FOLDER_ACCESS,
    type FolderAccess,
    type FolderSetting,
    type Settings,
    suggestedWindowSizes,
    trayPlace,
    UPDATE_CHANNELS,
    type UpdateChannel,
    type UpdateStatus,
    usableWindowSize,
    WINDOW_KINDS,
    WINDOW_SIZE_MAX,
    WINDOW_SIZES,
    type WindowKind,
    type WindowSize,
} from '@shared/settings';
import type { AgentStatus, UsageWindow } from '@shared/ipc';
import { errorMessage } from '@shared/util';
import { ahead, time } from '../format';
import { useGoogle } from '../google';
import { TEXT_SIZES, useTextSize } from '../textSize';
import { FallbackList, MonitorModelPicker } from './ModelPickers';
import { Pane } from './Pane';
import { SecretPrompt } from './SecretDialog';

interface Props {
    settings: Settings;
    about: AboutInfo | null;
    /** What the agent-control server is actually doing, as opposed to what is asked of it. */
    agentControl: AgentControlStatus | null;
    /** What the updater is doing, as opposed to which channel is asked of it. */
    updates: UpdateStatus | null;

    onSave(settings: Settings): void;

    onRegenerateToken(): void;

    onCheckUpdates(): void;

    onRestartToUpdate(): void;
}

/** The settings window's content: a rail of pages and the current page, each saved as it is edited. */

type Page = 'agents' | 'mailboxes' | 'runs' | 'folders' | 'agent' | 'appearance' | 'tray' | 'updates' | 'developer';

const ON_MAC = window.navigator.userAgent.includes('Mac');
const ON_LINUX = window.navigator.userAgent.includes('Linux');

/** Where LitPath's icon sits on this computer: the system tray, or a Mac's menu bar. */
const TRAY = trayPlace(ON_MAC);

const PAGES: { id: Page; label: string }[] = [
    {id: 'agents', label: 'Agents'},
    {id: 'mailboxes', label: 'Mailboxes'},
    {id: 'runs', label: 'Runs'},
    {id: 'folders', label: 'Folders'},
    {id: 'agent', label: 'Agent control'},
    {id: 'appearance', label: 'Appearance'},
    {id: 'tray', label: ON_MAC ? 'Menu bar' : 'System tray'},
    {id: 'updates', label: 'Updates'},
    {id: 'developer', label: 'Developer'},
];

/** The keys that open the developer tools, as this computer's keyboard names them. */
const DEV_TOOLS_KEYS = ON_MAC ? 'F12 or ⌘⌥I' : 'F12 or Ctrl+Shift+I';

/** What a window may not cover on this computer's screens. */
const SCREEN_CHROME = ON_MAC ? 'the menu bar and Dock' : 'the taskbar';

const ACCESS_LABELS: Record<FolderAccess, string> = {read: 'Read only', write: 'Read and write'};

/**
 * Each kind of window as Settings → Appearance names it, what it is for, and how
 * to name those open of it at the start of a sentence.
 */
const WINDOW_LABELS: Record<WindowKind, { label: string; subject: string; description: string }> = {
    canvas: {label: 'Canvas', subject: 'Canvases', description: 'Where a flow is drawn, tested and watched.'},
    welcome: {
        label: 'Start page',
        subject: 'The start page',
        description: 'The list of flows, shown when LitPath starts.'
    },
    settings: {label: 'Settings', subject: 'This window', description: 'This window.'},
};

/** The window sizes as they are saved: one that cannot be opened at, as one is while it is retyped, stays as saved. */
const usableSizes = (
    sizes: Record<WindowKind, WindowSize>,
    saved: Record<WindowKind, WindowSize>,
): Record<WindowKind, WindowSize> =>
    Object.fromEntries(
        WINDOW_KINDS.map((kind) => [kind, usableWindowSize(kind, sizes[kind]) ? sizes[kind] : saved[kind]]),
    ) as Record<WindowKind, WindowSize>;

/** The folders as they are saved: each name trimmed. */
const trimmedFolders = (folders: FolderSetting[]): FolderSetting[] => folders.map((f) => ({...f, name: f.name.trim()}));

/** Why the folder at `i` cannot be saved as it is named, if it cannot: no name, or one an earlier folder has. */
function folderNameProblem(folders: FolderSetting[], i: number): string | null {
    const name = folders[i]!.name.trim();
    if (!name) return 'Give it a name: a node ticks it by that. Until then the folders stay as they were saved.';
    if (findFolder(folders.slice(0, i), name)) {
        return 'Another folder already has this name. Until it has its own, the folders stay as they were saved.';
    }
    return null;
}

/** A name for a folder just picked: its own, or that with a number after it, so no other folder has it. */
function newFolderName(folders: FolderSetting[], path: string): string {
    const wanted = path.split(/[\\/]/).filter(Boolean).at(-1)?.replace(/:$/, '') || 'Folder';
    let name = wanted;
    for (let n = 2; findFolder(folders, name); n++) name = `${wanted} ${n}`;
    return name;
}

/**
 * What the pages edit, each saved as it changes. The token is left out: main
 * keeps its own on save, so a stale copy here is not a change.
 */
const edits = (s: Settings): unknown => [
    s.claudeExecutablePath,
    s.agyExecutablePath,
    s.codexExecutablePath,
    s.agents,
    s.outlookEnabled,
    s.pollingEnabled,
    s.maxConcurrentRuns,
    s.agentControl.enabled,
    s.agentControl.port,
    s.updateChannel,
    s.folders,
    s.fallbacks,
    s.devToolsEnabled,
    s.monitorModel,
    s.windowSizes,
    s.canvasMaximized,
    s.runInTray,
    s.minimizeToTray,
];

/**
 * The fields typed into, saved once typing pauses rather than at each key. An
 * agent's path is not one: it is saved with its Save button, at once.
 */
const typed = (s: Settings): unknown => [
    s.agentControl.port,
    s.folders.map((f) => f.name),
    s.windowSizes,
];

/** How long typing has to pause before what was typed is saved; a switch, a move or a choice is saved at once. */
const TYPING_PAUSE_MS = 600;

/** A port the server can take: not one of the system's, below 1024. */
const usablePort = (port: number): boolean => Number.isInteger(port) && port >= 1024 && port <= 65535;

const CHANNEL_LABELS: Record<UpdateChannel, string> = {stable: 'Stable', nightly: 'Nightly'};

/** The updater's state in a sentence. */
function updateLine(status: UpdateStatus): string {
    switch (status.state) {
        case 'unavailable':
            return status.detail ?? 'This copy cannot update itself.';
        case 'idle':
            return 'Not checked yet: the first check runs shortly after LitPath starts.';
        case 'checking':
            return 'Checking…';
        case 'downloading':
            return `Downloading ${status.available} — ${status.progress ?? 0}%`;
        case 'ready':
            return `${status.available} is downloaded. Restart to use it, or it goes in the next time LitPath starts.`;
        case 'current':
            return 'Up to date.';
        case 'failed':
            return `Could not check${status.detail ? `: ${status.detail}` : '.'}`;
    }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const RUN_COUNTS = Array.from(
    {length: CONCURRENT_RUNS_RANGE.max - CONCURRENT_RUNS_RANGE.min + 1},
    (_, i) => CONCURRENT_RUNS_RANGE.min + i,
);

/** How long "Copied" stays up before the button's words go back. */
const ACK_MS = 1800;

/** What to paste into a terminal to point Claude Code or Antigravity at this install. */
function claudeConnectCommand(status: AgentControlStatus): string {
    return `claude mcp add --transport http litpath ${status.url} --header "Authorization: Bearer ${status.token}"`;
}

function agyConnectCommand(status: AgentControlStatus): string {
    return `agy mcp add --header "Authorization: Bearer ${status.token}" litpath ${status.url}`;
}

/** An on/off setting. A button rather than a checkbox, so it reads as a switch to a screen reader too. */
function Switch({
                    on,
                    label,
                    disabled,
                    title,
                    onChange,
                }: {
    on: boolean;
    label: string;
    disabled?: boolean;
    title?: string;
    onChange(on: boolean): void;
}): JSX.Element {
    return <button className="switch" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
                   title={title} onClick={() => onChange(!on)}/>;
}

/**
 * One setting: its name and what it does on the left, the control on the right
 * when it is small, or across the row beneath when it needs the width.
 */
function Row({
                 label,
                 description,
                 control,
                 below,
             }: {
    label: ReactNode;
    description?: ReactNode;
    control?: ReactNode;
    below?: ReactNode;
}): JSX.Element {
    return (
        <div className="set-row">
            <div>
                <div className="set-label">{label}</div>
                {description && <div className="set-desc">{description}</div>}
            </div>
            {control && <div className="set-control">{control}</div>}
            {below && <div className="set-below">{below}</div>}
        </div>
    );
}

/** A plan's limits as bars: how much of each is used, and when it resets. */
function Usage({usage}: { usage: UsageWindow[] }): JSX.Element | null {
    if (usage.length === 0) return null;
    return (
        <div className="usage">
            {usage.map((u) => (
                <div key={u.label} className="usage-row">
                    <span className="usage-label">{u.label}</span>
                    <span
                        className="usage-bar"
                        role="meter"
                        aria-label={`${u.label} used`}
                        aria-valuenow={u.percentUsed}
                        aria-valuemin={0}
                        aria-valuemax={100}
                    >
                        <span
                            className={`usage-fill${u.percentUsed >= 90 ? ' high' : u.percentUsed >= 70 ? ' mid' : ''}`}
                            style={{width: `${Math.min(100, u.percentUsed)}%`}}
                        />
                    </span>
                    <span className="usage-pct">{u.percentUsed}% used</span>
                    <span className="usage-reset">{u.resetsAt ? `resets ${ahead(u.resetsAt)}` : ''}</span>
                </div>
            ))}
        </div>
    );
}

/** The marker each agent's models carry in the model lists. */
const AGENT_MARKERS: Record<AgentId, string> = {claude: '· claude', agy: '· agy', codex: '· codex', jev: '· jev'};

/** What an agent's models are for, where that is narrower than every step. */
const AGENT_SCOPES: Partial<Record<AgentId, string>> = {
    jev: ' Only Categorizers are offered them, and each email a Categorizer sorts on one is sent to TypeSafe AI.',
};

/** The executable setting of one agent that is a CLI on this computer. */
interface AgentExecutable {
    key: 'claudeExecutablePath' | 'agyExecutablePath' | 'codexExecutablePath';
    label: string;
    /** What it is called where the help names it: "Claude Code". */
    program: string;
    /** Said after the rest of the help. */
    more?: string;
}

/** The executable setting of each agent that is a CLI on this computer. */
const AGENT_EXECUTABLES: Partial<Record<AgentId, AgentExecutable>> = {
    claude: {key: 'claudeExecutablePath', label: 'Claude executable', program: 'Claude Code'},
    agy: {
        key: 'agyExecutablePath',
        label: 'Antigravity executable',
        program: 'the Antigravity CLI',
        more: ' Its models join the model lists once it is found and signed in.',
    },
    codex: {
        key: 'codexExecutablePath',
        label: 'Codex executable',
        program: 'the Codex CLI',
        more: ' Its models join the model lists once it is found and signed in.',
    },
};

/**
 * What to say about the path: set here, found, being looked for, or nowhere.
 * `found` is undefined while it is looked for, and null when it is nowhere.
 */
function executableHelp({program, more = ''}: AgentExecutable, set: boolean, found: string | null | undefined): string {
    if (set) return `Set here. Save it empty to go back to finding ${program} on this computer.${more}`;
    if (found) return `Found on this computer. Edit it only if LitPath should use another copy of ${program}.${more}`;
    if (found === null) return `Not found where ${program} installs itself, nor on the PATH. Edit it to say where it is.${more}`;
    return `Looking for ${program} on this computer…`;
}

/**
 * Where an agent's CLI is: the path set here, else the one found on this
 * computer, read-only until Edit. A path saved empty, or as the one found, is
 * not kept, so the CLI goes on being found wherever it moves. Detect goes back
 * to the one found; Test checks the path shown, or one typed before it is saved.
 */
function ExecutableRow({
                           agent,
                           executable,
                           value,
                           onSave,
                           onCheck,
                           status,
                           checking,
                           off,
                       }: {
    agent: AgentId;
    executable: AgentExecutable;
    /** The path set in Settings; empty while it is found. */
    value: string;

    onSave(path: string): void;

    /** Check the agent again, at the path saved. */
    onCheck(): void;

    status: AgentStatus | undefined;
    checking: boolean;
    off: boolean;
}): JSX.Element {
    const [found, setFound] = useState<string | null | undefined>(undefined);
    /** What is typed while editing; null while the path is only shown. */
    const [editing, setEditing] = useState<string | null>(null);
    /** What testing a typed path found, kept with the path it was for. */
    const [tested, setTested] = useState<{ path: string; status: AgentStatus } | null>(null);
    const [testing, setTesting] = useState(false);
    /** Why Detect or Test could not do what was asked. */
    const [note, setNote] = useState<string | null>(null);
    const input = useRef<HTMLInputElement>(null);

    // Looked for again with each check of the agent: it may have been installed, or moved, since.
    useEffect(() => {
        let current = true;
        void window.api.agents.detect(agent).then((path) => {
            if (current) setFound(path);
        });
        return () => {
            current = false;
        };
    }, [agent, value, status]);

    const shown = value || found || '';
    const stopEditing = (): void => {
        setEditing(null);
        setTested(null);
    };
    const edit = (): void => {
        setNote(null);
        setEditing(shown);
        input.current?.focus();
    };
    const save = (): void => {
        const path = (editing ?? '').trim();
        onSave(path === found ? '' : path);
        stopEditing();
    };

    /** Looks again where the CLI installs itself and on the PATH, and goes back to what it finds. */
    const detect = async (): Promise<void> => {
        setNote(null);
        const path = await window.api.agents.detect(agent);
        setFound(path);
        if (!path) setNote(`Not found where ${executable.program} installs itself, nor on the PATH.`);
        else if (editing !== null) setEditing(path);
        // Saved empty, so it goes on being found; the save checks it again.
        else if (value) onSave('');
        else onCheck();
    };

    /** Checks the path shown, or the one typed, before it is saved. */
    const test = async (): Promise<void> => {
        setNote(null);
        if (editing === null) {
            onCheck();
            return;
        }
        const path = editing;
        setTesting(true);
        try {
            setTested({path, status: await window.api.agents.test(agent, path)});
        } catch (e) {
            setNote(errorMessage(e));
        } finally {
            setTesting(false);
        }
    };

    // While a typed path is tested, what that found; otherwise the agent as saved.
    const trying = editing !== null && (testing || tested?.path === editing);
    const shownStatus = trying ? (tested?.path === editing ? tested.status : undefined) : status;

    return (
        <Row
            label="Executable"
            description={executableHelp(executable, value !== '', found)}
            below={
                <>
                    <div className="exe-field">
                        <input
                            ref={input}
                            className="mono"
                            aria-label={executable.label}
                            value={editing ?? shown}
                            readOnly={editing === null}
                            placeholder={
                                editing !== null
                                    ? 'Empty: found automatically'
                                    : found === undefined
                                        ? 'Looking…'
                                        : 'Not found'
                            }
                            onChange={(e) => setEditing(e.target.value)}
                            onKeyDown={(e) => {
                                if (editing === null) return;
                                if (e.key === 'Enter') save();
                                else if (e.key === 'Escape') stopEditing();
                            }}
                        />
                        <button
                            title={`Look again where ${executable.program} installs itself, and on the PATH`}
                            onClick={() => void detect()}
                        >
                            Detect
                        </button>
                        <button
                            title={editing === null ? 'Check it again' : 'Check the path typed, before saving it'}
                            disabled={editing === null ? checking : testing}
                            onClick={() => void test()}
                        >
                            {testing ? 'Testing…' : 'Test'}
                        </button>
                        {editing === null ? (
                            <button onClick={edit}>Edit</button>
                        ) : (
                            <button className="primary" onClick={save}>
                                Save
                            </button>
                        )}
                    </div>
                    {note && (
                        <div className="agent-state bad">
                            <span className="dot"/>
                            <div>{note}</div>
                        </div>
                    )}
                    <AgentState
                        status={shownStatus}
                        checking={trying ? testing : checking}
                        off={off && !trying}
                        showExecutable={false}
                    />
                </>
            }
        />
    );
}

/** One agent's state under its executable: found, which version, signed in. */
function AgentState({
                        status,
                        checking,
                        off,
                        showExecutable = true,
                    }: {
    status: AgentStatus | undefined;
    checking: boolean;
    /** Switched off as saved, so it is not checked. */
    off: boolean;
    /** Where it was found, which a field above may show already. */
    showExecutable?: boolean;
}): JSX.Element {
    if (!status) {
        return (
            <div className="agent-state">
                {checking ? 'Checking…' : off ? 'Not checked while it is switched off.' : 'Not checked.'}
            </div>
        );
    }
    return (
        <div className={`agent-state ${status.ready ? 'ok' : 'bad'}`}>
            <span className="dot"/>
            <div>
                <strong>{status.version ? `${status.name} ${status.version}` : status.name}</strong>
                {' — '}
                {status.detail}
                {checking && <span className="agent-checking"> · checking again…</span>}
                {showExecutable && status.executable && <span className="set-from">{status.executable}</span>}
                <Usage usage={status.usage}/>
            </div>
        </div>
    );
}

/**
 * The key of an agent reached with one rather than a CLI: where it comes from,
 * set or taken away here, and the agent's state under it. Kept encrypted, and
 * never shown again.
 */
function ApiKeyRow({
                       agent,
                       status,
                       checking,
                       off,
                       onChanged,
                   }: {
    agent: AgentId;
    status: AgentStatus | undefined;
    checking: boolean;
    off: boolean;

    /** The key changed, so the agent is worth checking again. */
    onChanged(): void;
}): JSX.Element {
    const variable = AGENT_KEY_VARIABLES[agent] ?? '';
    const [source, setSource] = useState<AgentKeySource>(null);
    const [asking, setAsking] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        void window.api.agents.keySource(agent).then(setSource);
    }, [agent]);

    const save = async (key: string | null): Promise<void> => {
        setError(null);
        try {
            setSource(await window.api.agents.setKey(agent, key));
            onChanged();
        } catch (e) {
            setError(errorMessage(e));
        }
    };

    return (
        <>
            <Row
                label="API key"
                description={
                    source === 'litpath'
                        ? 'Set here, kept encrypted on this computer and never shown again.'
                        : source === 'environment'
                            ? `Taken from ${variable} in LitPath's environment. One set here comes first.`
                            : `None yet. Set one here, or set ${variable} in LitPath's environment.`
                }
                control={
                    <>
                        <button onClick={() => setAsking(true)}>{source === 'litpath' ? 'Change…' : 'Set…'}</button>
                        {source === 'litpath' && (
                            <button className="danger" onClick={() => void save(null)}>
                                Remove
                            </button>
                        )}
                    </>
                }
                below={
                    <>
                        {error && (
                            <div className="agent-state bad">
                                <span className="dot"/>
                                <div>{error}</div>
                            </div>
                        )}
                        <AgentState status={status} checking={checking} off={off}/>
                    </>
                }
            />
            {asking && (
                <SecretPrompt
                    title={`${source === 'litpath' ? 'Change' : 'Set'} the API key for ${AGENT_NAMES[agent]}`}
                    label="API key"
                    hint={
                        <>
                            Kept encrypted on this computer and sent to the agent with each question. It comes
                            before{' '}
                            {variable} in LitPath's environment, and LitPath does not show it again.
                        </>
                    }
                    onCancel={() => setAsking(false)}
                    onSave={(key) => {
                        setAsking(false);
                        void save(key);
                    }}
                />
            )}
        </>
    );
}

function PageHead({title, children}: { title: string; children: ReactNode }): JSX.Element {
    return (
        <header className="set-head">
            <h1>{title}</h1>
            <p>{children}</p>
        </header>
    );
}

/**
 * Which mailboxes flows can reach: Outlook's on this computer, and those signed in to
 * with Google. What Google gives is main's to keep; this is told only who is signed in.
 */
function MailboxesPage({outlook, onOutlook}: { outlook: boolean; onOutlook(on: boolean): void }): JSX.Element {
    const {clientId, mailboxes} = useGoogle();
    const [signingIn, setSigningIn] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const attempt = async (change: () => Promise<unknown>): Promise<void> => {
        setError(null);
        try {
            await change();
        } catch (e) {
            setError(errorMessage(e));
        }
    };
    const signIn = async (address?: string): Promise<void> => {
        setSigningIn(true);
        await attempt(() => window.api.google.signIn(address));
        setSigningIn(false);
    };

    return (
        <>
            <PageHead title="Mailboxes">
                The mailboxes flows can watch, draft from and file into: Outlook's on this computer, and Gmail's
                through Google.
            </PageHead>
            <div className="set-group">
                <Row
                    label="Outlook"
                    description={
                        ON_LINUX
                            ? 'There is no Outlook on Linux for LitPath to use. Sign in to Gmail mailboxes below.'
                            : 'The mailboxes of the Outlook client on this computer. Switch it off where there is no Outlook, and LitPath never asks for it.'
                    }
                    control={<Switch on={outlook} label="Outlook" disabled={ON_LINUX} onChange={onOutlook}/>}
                />
            </div>

            <header className="set-head set-subhead">
                <h2>Gmail</h2>
                <p>
                    A mailbox signed in to here is reached through Google and needs no Outlook. Its labels show as
                    folders, laid out as Outlook shows them, so a flow made for it in Outlook goes on working; a Create
                    email's signature has to be picked again, as Gmail has its own. The first look through Google marks
                    the mail already handled as seen, and runs none of it twice.
                </p>
            </header>
            <div className="set-group">
                {mailboxes.map(({address, signedIn}) => (
                    <Row
                        key={address}
                        label={address}
                        description={
                            signedIn
                                ? 'Signed in with Google.'
                                : 'Not signed in: the sign-in has lapsed, or was made through another client. Flows on this mailbox fail until you sign in to it again.'
                        }
                        control={
                            <>
                                {!signedIn && (
                                    <button disabled={signingIn || !clientId} onClick={() => void signIn(address)}>
                                        Sign in again
                                    </button>
                                )}
                                <button
                                    className="danger"
                                    disabled={signingIn}
                                    onClick={() => void attempt(() => window.api.google.remove(address))}
                                >
                                    Remove
                                </button>
                            </>
                        }
                    />
                ))}
                <Row
                    label={signingIn ? 'Finish signing in in your browser' : 'Add a mailbox'}
                    description={
                        signingIn
                            ? 'LitPath comes back to the front by itself once you have.'
                            : clientId
                                ? 'Google opens in your browser. LitPath may then read, send and file that mailbox’s email and move it to Trash, but not delete it for good.'
                                : 'Choose your Google client file first, below.'
                    }
                    control={
                        signingIn ? (
                            <button onClick={() => void window.api.google.cancelSignIn()}>Cancel</button>
                        ) : (
                            <button disabled={!clientId} onClick={() => void signIn()}>Sign in with Google…</button>
                        )
                    }
                />
                <Row
                    label="Google client file"
                    description={
                        clientId
                            ? 'What every mailbox here is signed in through. Change it, and each has to be signed in to again.'
                            : 'The client_secret_….json file Google gives for a client of type Desktop app, in a Google Cloud project of your own or your company’s. LitPath’s guide to mailboxes says how to make one.'
                    }
                    control={
                        <>
                            <button disabled={signingIn}
                                    onClick={() => void attempt(() => window.api.google.pickClient())}>
                                {clientId ? 'Change…' : 'Choose…'}
                            </button>
                            {clientId && (
                                <button
                                    className="danger"
                                    disabled={signingIn}
                                    onClick={() => void attempt(() => window.api.google.removeClient())}
                                >
                                    Remove
                                </button>
                            )}
                        </>
                    }
                    below={clientId && <span className="set-from">{clientId}</span>}
                />
            </div>
            {error && (
                <div className="agent-state bad">
                    <span className="dot"/>
                    <div>{error}</div>
                </div>
            )}
            <p className="set-note">Sign-ins are kept encrypted on this computer and never shown.</p>
        </>
    );
}

export function SettingsPanel({
                                  settings,
                                  about,
                                  agentControl,
                                  onSave,
                                  onRegenerateToken,
                                  updates,
                                  onCheckUpdates,
                                  onRestartToUpdate,
                              }: Props): JSX.Element {
    const [draft, setDraft] = useState<Settings>(settings);
    const [page, setPage] = useState<Page>('agents');
    /** The token stays dotted out unless asked for: a settings window gets screen-shared. */
    const [revealToken, setRevealToken] = useState(false);
    /** Which copy button just put something on the clipboard. */
    const [copied, setCopied] = useState<string | null>(null);

    /** A save waiting for typing to pause, for the window to make if it closes first. */
    const waiting = useRef<Settings | null>(null);

    // Every edit is saved: a switch, a move or a choice at once, what is typed once
    // typing pauses. A newer edit replaces one still waiting. A port the server
    // cannot take, as one is while it is retyped, is not saved; the rest still is.
    // So with the folders while one has no name, or another's, and a window size
    // too small for its window.
    useEffect(() => {
        const folders = trimmedFolders(draft.folders);
        const next = {
            ...draft,
            windowSizes: usableSizes(draft.windowSizes, settings.windowSizes),
            agentControl: usablePort(draft.agentControl.port)
                ? draft.agentControl
                : {...draft.agentControl, port: settings.agentControl.port},
            folders: folders.every((_, i) => folderNameProblem(folders, i) === null) ? folders : settings.folders,
        };
        if (same(edits(next), edits(settings))) return;
        waiting.current = next;
        const timer = setTimeout(() => {
            waiting.current = null;
            onSave(next);
        }, same(typed(next), typed(settings)) ? 0 : TYPING_PAUSE_MS);
        return () => {
            clearTimeout(timer);
            waiting.current = null;
        };
        // Run for an edit, or once a save has gone through.
    }, [JSON.stringify(edits(draft)), settings]);

    useEffect(() => {
        const flush = (): void => {
            if (waiting.current) onSave(waiting.current);
        };
        window.addEventListener('pagehide', flush);
        return () => window.removeEventListener('pagehide', flush);
    }, [onSave]);

    // Each from the draft as it stands when React applies it, not as this render
    // saw it, so two edits landing before a re-render both survive.
    const patch = (partial: Partial<Settings>): void => setDraft((d) => ({...d, ...partial}));

    /**
     * Each agent as the saved settings find it, shown as soon as its own check
     * ends: one slow agent does not hold up the other. Asked again once a new
     * path or switch is saved, as either changes the answer.
     */
    const [agentStates, setAgentStates] = useState<Record<string, AgentStatus>>({});
    const [checking, setChecking] = useState<Record<string, boolean>>({});
    const agentChecks = useRef<Record<string, number>>({});
    const checkAgent = async (id: string): Promise<void> => {
        const mine = (agentChecks.current[id] ?? 0) + 1;
        agentChecks.current[id] = mine;
        const latest = (): boolean => agentChecks.current[id] === mine;
        setChecking((c) => ({...c, [id]: true}));
        try {
            const status = await window.api.agents.status(id);
            if (latest()) setAgentStates((states) => ({...states, [id]: status}));
        } finally {
            if (latest()) setChecking((c) => ({...c, [id]: false}));
        }
    };
    // Only the ones switched on as saved: one switched off may well not be installed.
    const switchedOn = settings.agents.filter((a) => a.enabled).map((a) => a.id);
    const checkAgents = (): void => switchedOn.forEach((id) => void checkAgent(id));
    const checkingAgents = AGENT_IDS.some((id) => checking[id]);

    // What the last check this session found, at once, while the next one runs.
    useEffect(() => {
        for (const id of AGENT_IDS) {
            void window.api.agents.lastStatus(id).then((last) => {
                if (last) setAgentStates((states) => (states[id] ? states : {...states, [id]: last}));
            });
        }
    }, []);

    // Which agents are on, not their order: a move, saved at once, changes nothing worth checking.
    useEffect(checkAgents, [
        settings.claudeExecutablePath,
        settings.agyExecutablePath,
        settings.codexExecutablePath,
        switchedOn.toSorted().join(),
    ]);

    const moveAgent = (from: number, to: number): void =>
        setDraft((d) => {
            const agents = [...d.agents];
            const [agent] = agents.splice(from, 1);
            agents.splice(to, 0, agent!);
            return {...d, agents};
        });

    const switchAgent = (index: number, enabled: boolean): void =>
        setDraft((d) => ({...d, agents: d.agents.map((a, j) => (j === index ? {...a, enabled} : a))}));

    const patchAgent = (partial: Partial<AgentControlSettings>): void =>
        setDraft((d) => ({...d, agentControl: {...d.agentControl, ...partial}}));

    const patchSize = (kind: WindowKind, partial: Partial<WindowSize>): void =>
        setDraft((d) => ({...d, windowSizes: {...d.windowSizes, [kind]: {...d.windowSizes[kind], ...partial}}}));

    const google = useGoogle();
    const [textSize, setTextSize] = useTextSize();

    /**
     * The screen this window is on, for the window sizes to suggest from. Asked
     * again when Appearance is opened, when the window comes back to the front,
     * and once it has been moved, as any of those may find it on another screen.
     */
    const [display, setDisplay] = useState<DisplayArea | null>(null);
    useEffect(() => {
        if (page !== 'appearance') return;
        const ask = (): void => void window.api.window.display().then(setDisplay);
        ask();
        window.addEventListener('focus', ask);
        const stopMoved = window.api.on.windowMoved(ask);
        return () => {
            window.removeEventListener('focus', ask);
            stopMoved();
        };
    }, [page]);

    const patchFolder = (index: number, partial: Partial<FolderSetting>): void =>
        setDraft((d) => ({...d, folders: d.folders.map((f, j) => (j === index ? {...f, ...partial} : f))}));

    /** Why picking a folder failed: the dialog is main's, and this window is the only place to say it. */
    const [pickError, setPickError] = useState<string | null>(null);
    const pickFolder = async (current: string): Promise<string | null> => {
        setPickError(null);
        try {
            return await window.api.settings.pickFolder(current);
        } catch (e) {
            setPickError(errorMessage(e));
            return null;
        }
    };
    const addFolder = async (): Promise<void> => {
        const path = await pickFolder('');
        if (!path) return;
        setDraft((d) => ({
            ...d,
            folders: [...d.folders, {name: newFolderName(d.folders, path), path, access: 'read'}]
        }));
    };
    const moveFolder = async (index: number): Promise<void> => {
        const path = await pickFolder(draft.folders[index]?.path ?? '');
        if (path) patchFolder(index, {path});
    };

    const copy = (what: string, text: string): void => {
        void window.api.copyText(text).then(() => {
            setCopied(what);
            setTimeout(() => setCopied((current) => (current === what ? null : current)), ACK_MS);
        });
    };

    /** What the rail says about a page besides its name. */
    const meta = (p: Page): ReactNode => {
        if (p === 'mailboxes' && google.mailboxes.some((m) => !m.signedIn)) return <span
            className="meta">Sign in</span>;
        if (p === 'runs' && !draft.pollingEnabled) return <span className="meta">Off</span>;
        if (p === 'tray' && !draft.runInTray) return <span className="meta">Off</span>;
        if (p === 'folders' && draft.folders.length > 0) return <span className="meta">{draft.folders.length}</span>;
        if (p === 'agent' && agentControl?.running) {
            return (
                <span className="meta on">
                    <span className="dot"/>
                    On
                </span>
            );
        }
        if (p === 'developer' && draft.devToolsEnabled) return <span className="meta">On</span>;
        if (p === 'appearance' && textSize !== 100) return <span className="meta">{textSize}%</span>;
        if (p === 'updates' && updates?.state === 'ready') {
            return (
                <span className="meta on">
                    <span className="dot"/>
                    Ready
                </span>
            );
        }
        return null;
    };

    return (
        <div className="settings">
            <Pane
                as="nav"
                className="set-rail"
                aria-label="Settings pages"
                name="settings-rail"
                edge="right"
                label="Resize the list of pages"
            >
                {PAGES.map(({id, label}) => (
                    <button
                        key={id}
                        className={`set-nav${page === id ? ' active' : ''}`}
                        aria-current={page === id ? 'page' : undefined}
                        onClick={() => setPage(id)}
                    >
                        {label}
                        <span className="spacer"/>
                        {meta(id)}
                    </button>
                ))}

                {about && (
                    <div className="set-about">
                        <div>
                            <strong>{about.name}</strong> {about.version}
                        </div>
                        <div>{about.license}</div>
                        <button className="set-link" onClick={() => void window.api.openDeveloperSite()}>
                            Made by {about.developer}
                        </button>
                    </div>
                )}
            </Pane>

            <div className="set-main">
                <div className="set-scroll">
                    <div className="set-page">
                        {page === 'agents' && (
                            <>
                                <PageHead title="Agents">
                                    What your Categorizer, Extractor and Processor nodes run on. The model lists
                                    offer each agent's models in this order, and a new node starts on the first
                                    one's it can run on. Switch an agent off to take its models out of the lists.
                                </PageHead>
                                <div className="agent-list" role="list" aria-label="Agents, in order">
                                    {draft.agents.map((agent, i) => {
                                        const name = AGENT_NAMES[agent.id];
                                        const marker = AGENT_MARKERS[agent.id];
                                        const executable = AGENT_EXECUTABLES[agent.id];
                                        const on = draft.agents.filter((a) => a.enabled);
                                        const above = draft.agents.slice(0, i).filter((a) => a.enabled).at(-1);
                                        const last = agent.enabled && on.length === 1;
                                        return (
                                            <div
                                                key={agent.id}
                                                role="listitem"
                                                className={`set-group agent-card${agent.enabled ? '' : ' off'}`}
                                            >
                                                <Row
                                                    label={
                                                        <>
                                                            <span className="agent-rank">{i + 1}</span>
                                                            {name}
                                                        </>
                                                    }
                                                    description={
                                                        <>
                                                            Models marked <em>{marker}</em>
                                                            {!agent.enabled
                                                                ? '. Switched off: they leave the model lists, and a step on one goes to its next model.'
                                                                : above
                                                                    ? `, listed after ${AGENT_NAMES[above.id]}'s.`
                                                                    : ', listed first, so new nodes start on one of them.'}
                                                            {AGENT_SCOPES[agent.id]}
                                                        </>
                                                    }
                                                    control={
                                                        <>
                                                            <button
                                                                className="ghost"
                                                                aria-label={`Move ${name} up`}
                                                                title="Move up"
                                                                disabled={i === 0}
                                                                onClick={() => moveAgent(i, i - 1)}
                                                            >
                                                                ↑
                                                            </button>
                                                            <button
                                                                className="ghost"
                                                                aria-label={`Move ${name} down`}
                                                                title="Move down"
                                                                disabled={i === draft.agents.length - 1}
                                                                onClick={() => moveAgent(i, i + 1)}
                                                            >
                                                                ↓
                                                            </button>
                                                            <Switch
                                                                on={agent.enabled}
                                                                label={`Use ${name}`}
                                                                disabled={last}
                                                                title={last ? 'A step needs one agent on.' : undefined}
                                                                onChange={(enabled) => switchAgent(i, enabled)}
                                                            />
                                                        </>
                                                    }
                                                />
                                                {executable ? (
                                                    <ExecutableRow
                                                        agent={agent.id}
                                                        executable={executable}
                                                        value={draft[executable.key]}
                                                        onSave={(path) => patch({[executable.key]: path})}
                                                        onCheck={() => void checkAgent(agent.id)}
                                                        status={agentStates[agent.id]}
                                                        checking={checking[agent.id] === true}
                                                        off={!switchedOn.includes(agent.id)}
                                                    />
                                                ) : (
                                                    <ApiKeyRow
                                                        agent={agent.id}
                                                        status={agentStates[agent.id]}
                                                        checking={checking[agent.id] === true}
                                                        off={!switchedOn.includes(agent.id)}
                                                        onChanged={() => {
                                                            if (switchedOn.includes(agent.id)) void checkAgent(agent.id);
                                                        }}
                                                    />
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                                <div className="set-actions">
                                    <button disabled={checkingAgents} onClick={() => void checkAgents()}>
                                        {checkingAgents ? 'Checking…' : 'Check again'}
                                    </button>
                                </div>
                                <p className="set-note">
                                    Saved as you change it: a switch or a move at once, a path when you save it,
                                    an API key as soon as it is entered. Each agent is checked again once its
                                    change is saved.
                                </p>

                                <header className="set-head set-subhead">
                                    <h2>Fallback models</h2>
                                    <p>
                                        When a step's own model is at its usage limit, or its agent is switched off,
                                        not installed or out of reach, the step goes on to these in turn — never once
                                        it has changed something. The last one waits for its limit to lift. With none
                                        listed, a step waits for its own model. A node can be set to wait for its own
                                        whatever is listed here; Jev's models are not offered, since Jev answers a
                                        Categorizer's question and nothing else.
                                    </p>
                                </header>
                                <FallbackList value={draft.fallbacks} onChange={(fallbacks) => patch({fallbacks})}/>
                            </>
                        )}

                        {page === 'mailboxes' && (
                            <MailboxesPage
                                outlook={draft.outlookEnabled}
                                onOutlook={(outlookEnabled) => patch({outlookEnabled})}
                            />
                        )}

                        {page === 'runs' && (
                            <>
                                <PageHead title="Runs">
                                    Whether flows watch their mailboxes, and how much they may do at once.
                                </PageHead>
                                <div className="set-group">
                                    <Row
                                        label="Watch mailboxes"
                                        description="Lets flows check the folders their triggers name. While it's off, Start watching is refused; test runs still work."
                                        control={
                                            <Switch
                                                on={draft.pollingEnabled}
                                                label="Watch mailboxes"
                                                onChange={(on) => patch({pollingEnabled: on})}
                                            />
                                        }
                                    />
                                    <Row
                                        label="Runs at once"
                                        description="Runs of different flows overlap; one flow still takes its own mail one email at a time. Outlook answers one call at a time, so on its mailboxes, past a few, this mostly helps flows that are waiting on Claude."
                                        below={
                                            <div className="segmented" role="radiogroup" aria-label="Runs at once">
                                                {RUN_COUNTS.map((n) => (
                                                    <button
                                                        key={n}
                                                        role="radio"
                                                        aria-checked={draft.maxConcurrentRuns === n}
                                                        onClick={() => patch({maxConcurrentRuns: n})}
                                                    >
                                                        {n}
                                                    </button>
                                                ))}
                                            </div>
                                        }
                                    />
                                </div>

                                <header className="set-head set-subhead">
                                    <h2>AI monitor</h2>
                                    <p>
                                        A trigger with its AI monitor on brings it into every run it starts. Once the
                                        run ends, the monitor reads its whole trace against the flow and writes down
                                        what it would change, under the run and in the console. It has no tools, so it
                                        changes nothing itself. This is the model it reviews on, for every trigger; at
                                        its usage limit it goes on to the fallback models in Settings → Agents.
                                    </p>
                                </header>
                                <MonitorModelPicker
                                    value={draft.monitorModel}
                                    onChange={(monitorModel) => patch({monitorModel})}
                                />
                            </>
                        )}

                        {page === 'folders' && (
                            <>
                                <PageHead title="Folders">
                                    The folders on this computer that a Processor's run may be handed, and the most
                                    it may do in each. A node ticks the ones it needs; its run's file tools reach
                                    those and its own run folder, and nothing else — not the workspace either, unless
                                    it is listed here.
                                </PageHead>
                                {draft.folders.length > 0 ? (
                                    <div className="agent-list" role="list" aria-label="Folders">
                                        {draft.folders.map((folder, i) => {
                                            const problem = folderNameProblem(draft.folders, i);
                                            return (
                                                <div key={i} role="listitem" className="set-group">
                                                    <Row
                                                        label={
                                                            <input
                                                                className="set-folder-name"
                                                                aria-label="Folder name"
                                                                value={folder.name}
                                                                placeholder="Name"
                                                                onChange={(e) => patchFolder(i, {name: e.target.value})}
                                                            />
                                                        }
                                                        control={
                                                            <>
                                                                <div
                                                                    className="segmented"
                                                                    role="radiogroup"
                                                                    aria-label={`What a run may do in ${folder.name || 'this folder'}`}
                                                                >
                                                                    {FOLDER_ACCESS.map((access) => (
                                                                        <button
                                                                            key={access}
                                                                            role="radio"
                                                                            aria-checked={folder.access === access}
                                                                            onClick={() => patchFolder(i, {access})}
                                                                        >
                                                                            {ACCESS_LABELS[access]}
                                                                        </button>
                                                                    ))}
                                                                </div>
                                                                <button
                                                                    title="Point this name at another folder"
                                                                    onClick={() => void moveFolder(i)}
                                                                >
                                                                    Change…
                                                                </button>
                                                                <button
                                                                    className="danger"
                                                                    onClick={() =>
                                                                        setDraft((d) => ({
                                                                            ...d,
                                                                            folders: d.folders.filter((_, j) => j !== i)
                                                                        }))
                                                                    }
                                                                >
                                                                    Remove
                                                                </button>
                                                            </>
                                                        }
                                                        below={
                                                            <>
                                                                <span className="set-from">{folder.path}</span>
                                                                {problem && (
                                                                    <div className="agent-state bad">
                                                                        <span className="dot"/>
                                                                        <div>{problem}</div>
                                                                    </div>
                                                                )}
                                                            </>
                                                        }
                                                    />
                                                </div>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <div className="set-group">
                                        <Row
                                            label="No folders yet"
                                            description="A Processor's run reads its own run folder, where it saves attachments, and nothing else, until one is added here and ticked on the node."
                                        />
                                    </div>
                                )}
                                {pickError && (
                                    <div className="agent-state bad">
                                        <span className="dot"/>
                                        <div>{pickError}</div>
                                    </div>
                                )}
                                <div className="set-actions">
                                    <button onClick={() => void addFolder()}>Add folder…</button>
                                </div>
                                <p className="set-note">
                                    A flow names a folder, not its path, so a flow copied to another computer finds
                                    its folder there by the same name. Renaming or removing one here leaves the nodes
                                    that tick it asking for it, and their runs stop with an error until it is back.
                                    Read and write lets a node choose either; Read only holds every node to reading.
                                    A node that may run commands is not held to any of this.
                                </p>
                            </>
                        )}

                        {page === 'agent' && (
                            <>
                                <PageHead title="Agent control">
                                    LitPath's own MCP server, for Claude Code or Antigravity to drive this app:
                                    read your flows, wire nodes, write skills and start test runs. It only listens
                                    on this computer, and every request has to carry the token.
                                </PageHead>
                                <div className="set-group">
                                    <Row
                                        label="Let an agent drive this app"
                                        description={
                                            settings.agentControl.enabled
                                                ? 'Anything holding the token below can connect.'
                                                : "Nothing can connect while it's off."
                                        }
                                        control={
                                            <Switch
                                                on={draft.agentControl.enabled}
                                                label="Let an agent drive this app"
                                                onChange={(on) => patchAgent({enabled: on})}
                                            />
                                        }
                                    />
                                    <Row
                                        label="Port"
                                        description={
                                            usablePort(draft.agentControl.port)
                                                ? 'Change it if something else on this computer already uses it. The server moves over once you stop typing.'
                                                : `Pick a port from 1024 to 65535. The server stays on ${settings.agentControl.port} until then.`
                                        }
                                        control={
                                            <input
                                                className="port"
                                                type="number"
                                                aria-label="Port"
                                                value={draft.agentControl.port}
                                                onChange={(e) => patchAgent({port: Number(e.target.value)})}
                                            />
                                        }
                                    />
                                </div>

                                {settings.agentControl.enabled && (
                                    <div className="conn">
                                        <div
                                            className={`conn-status${
                                                agentControl?.running ? ' live' : agentControl?.lastError ? ' err' : ''
                                            }`}
                                        >
                                            <span className={`dot${agentControl?.running ? ' live' : ''}`}/>
                                            {agentControl?.running ? (
                                                <>
                                                    <span>
                                                        Listening at <span
                                                        className="conn-url">{agentControl.url}</span>
                                                    </span>
                                                    <span className="spacer"/>
                                                    <span className="conn-when">
                                                        {agentControl.lastRequestAt
                                                            ? `Last call ${time(agentControl.lastRequestAt)}${
                                                                agentControl.lastRequestBy
                                                                    ? ` · ${agentControl.lastRequestBy}`
                                                                    : ''
                                                            }`
                                                            : 'No calls yet'}
                                                    </span>
                                                </>
                                            ) : (
                                                <span>
                                                    Not listening
                                                    {agentControl?.lastError ? `. ${agentControl.lastError}` : ' yet.'}
                                                </span>
                                            )}
                                        </div>

                                        {agentControl?.running && (
                                            <>
                                                <div className="conn-label">
                                                    <span>Add this install to Claude Code</span>
                                                    <button
                                                        onClick={() => copy('claude', claudeConnectCommand(agentControl))}>
                                                        {copied === 'claude' ? 'Copied' : 'Copy command'}
                                                    </button>
                                                </div>
                                                <pre className="conn-command">
                                                    <span className="cmd">claude mcp add</span>{' '}
                                                    <span className="flag">--transport</span> http litpath{' '}
                                                    <span className="arg">{agentControl.url}</span>{' '}
                                                    <span className="flag">--header</span> "Authorization: Bearer{' '}
                                                    <span className="arg">
                                                        {revealToken ? agentControl.token : '•'.repeat(16)}
                                                    </span>
                                                    "
                                                </pre>
                                                <div className="conn-label">
                                                    <span>Add this install to Antigravity</span>
                                                    <button
                                                        onClick={() => copy('agy', agyConnectCommand(agentControl))}>
                                                        {copied === 'agy' ? 'Copied' : 'Copy command'}
                                                    </button>
                                                </div>
                                                <pre className="conn-command">
                                                    <span className="cmd">agy mcp add</span>{' '}
                                                    <span className="flag">--header</span> "Authorization: Bearer{' '}
                                                    <span className="arg">
                                                        {revealToken ? agentControl.token : '•'.repeat(16)}
                                                    </span>
                                                    " litpath <span className="arg">{agentControl.url}</span>
                                                </pre>
                                                <div className="conn-actions">
                                                    <button onClick={() => copy('url', agentControl.url)}>
                                                        {copied === 'url' ? 'Copied' : 'Copy URL'}
                                                    </button>
                                                    <button onClick={() => setRevealToken(!revealToken)}>
                                                        {revealToken ? 'Hide token' : 'Show token'}
                                                    </button>
                                                    <span className="spacer"/>
                                                    <button
                                                        className="danger"
                                                        title="Mint a new token. Any agent still holding the old one is cut off."
                                                        onClick={onRegenerateToken}
                                                    >
                                                        New token
                                                    </button>
                                                </div>
                                            </>
                                        )}
                                    </div>
                                )}

                                <p className="set-note">
                                    Its tools arrive as <code>mcp__litpath__*</code> in Claude Code and{' '}
                                    <code>litpath/*</code> in Antigravity. None of them reads a message from your
                                    mailbox or sends mail: an agent picks an email to test against, and the run's own
                                    tools do the reading.
                                </p>
                            </>
                        )}

                        {page === 'updates' && (
                            <>
                                <PageHead title="Updates">
                                    LitPath looks for a new version a little after it starts and every few hours
                                    after that, and downloads it in the background. Nothing changes until it restarts.
                                </PageHead>
                                <div className="set-group">
                                    <Row
                                        label="Channel"
                                        description={
                                            draft.updateChannel === 'nightly'
                                                ? "A build of each day's changes: first to have them, and first to have their bugs. Switching looks on it at once."
                                                : 'Releases, once they have been tried as nightlies. Switching looks on it at once.'
                                        }
                                        below={
                                            <div className="segmented" role="radiogroup" aria-label="Channel">
                                                {UPDATE_CHANNELS.map((channel) => (
                                                    <button
                                                        key={channel}
                                                        role="radio"
                                                        aria-checked={draft.updateChannel === channel}
                                                        onClick={() => patch({updateChannel: channel})}
                                                    >
                                                        {CHANNEL_LABELS[channel]}
                                                    </button>
                                                ))}
                                            </div>
                                        }
                                    />
                                </div>

                                {updates && (
                                    <div className="conn">
                                        <div
                                            className={`conn-status${
                                                updates.state === 'ready' || updates.state === 'current'
                                                    ? ' live'
                                                    : updates.state === 'failed'
                                                        ? ' err'
                                                        : ''
                                            }`}
                                        >
                                            <span className={`dot${updates.state === 'ready' ? ' live' : ''}`}/>
                                            <span>{updateLine(updates)}</span>
                                            <span className="spacer"/>
                                            <span className="conn-when">
                                                {updates.checkedAt ? `Checked ${time(updates.checkedAt)}` : ''}
                                            </span>
                                        </div>
                                        <div className="conn-actions">
                                            <span>
                                                LitPath {updates.version} · {CHANNEL_LABELS[updates.channel]}
                                            </span>
                                            <span className="spacer"/>
                                            <button
                                                disabled={
                                                    updates.state === 'unavailable' ||
                                                    updates.state === 'checking' ||
                                                    updates.state === 'downloading'
                                                }
                                                onClick={onCheckUpdates}
                                            >
                                                Check now
                                            </button>
                                            {updates.state === 'ready' && (
                                                <button
                                                    title="LitPath closes, puts the new version in place and opens again"
                                                    onClick={onRestartToUpdate}
                                                >
                                                    Restart to update
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                )}

                                <p className="set-note">
                                    Moving from Nightly back to Stable takes you to the newest release, even though
                                    its version number is lower. Your flows, skills and settings live outside the app
                                    folder, so an update never touches them.
                                </p>
                            </>
                        )}

                        {page === 'appearance' && (
                            <>
                                <PageHead title="Appearance">
                                    How large the text is, and how large each kind of window is. These are for this
                                    computer only; nothing here changes what a flow does.
                                </PageHead>
                                <div className="set-group">
                                    <Row
                                        label="Text size"
                                        description="The text in every window, changed at once. The rest of the layout keeps its size; Ctrl+Plus and Ctrl+Minus zoom instead, the layout along with the text."
                                        below={
                                            <div className="segmented" role="radiogroup" aria-label="Text size">
                                                {TEXT_SIZES.map((size) => (
                                                    <button
                                                        key={size}
                                                        role="radio"
                                                        aria-checked={textSize === size}
                                                        onClick={() => setTextSize(size)}
                                                    >
                                                        {size}%
                                                    </button>
                                                ))}
                                            </div>
                                        }
                                    />
                                </div>

                                <header className="set-head set-subhead">
                                    <h2>Window size</h2>
                                    <p>
                                        The width and height of each kind of window. Those open change size as
                                        soon as you change it, unless maximised or minimised, and a screen too small
                                        for one shrinks it to fit. Sizes are before display scaling: at 150%, 1000
                                        is 1,500 pixels on the screen.
                                    </p>
                                    {display && (
                                        <p>
                                            The sizes under each are suggested for the screen this window is on
                                            {display.label ? `, ${display.label}` : ''}:{' '}
                                            {`${display.width}\u00a0×\u00a0${display.height}`} once {SCREEN_CHROME} {ON_MAC ? 'are' : 'is'} left
                                            out.
                                        </p>
                                    )}
                                </header>
                                <div className="set-group">
                                    {WINDOW_KINDS.map((kind) => {
                                        const {label, subject, description} = WINDOW_LABELS[kind];
                                        const size = draft.windowSizes[kind];
                                        const {initial, min} = WINDOW_SIZES[kind];
                                        const saved = settings.windowSizes[kind];
                                        const suggestions = display ? suggestedWindowSizes(kind, display) : [];
                                        return (
                                            <Row
                                                key={kind}
                                                label={label}
                                                description={
                                                    usableWindowSize(kind, size)
                                                        ? description
                                                        : `Pick a width of ${min.width} or more and a height of ${min.height} or more, up to ${WINDOW_SIZE_MAX}. ${subject} ${kind === 'canvas' ? 'stay' : 'stays'} at ${saved.width} × ${saved.height} until then.`
                                                }
                                                control={
                                                    <>
                                                        <span className="set-size">
                                                            <input
                                                                className="size"
                                                                type="number"
                                                                aria-label={`${label} width`}
                                                                title="Width"
                                                                min={min.width}
                                                                max={WINDOW_SIZE_MAX}
                                                                value={size.width}
                                                                onChange={(e) => patchSize(kind, {width: Number(e.target.value)})}
                                                            />
                                                            <span aria-hidden="true">×</span>
                                                            <input
                                                                className="size"
                                                                type="number"
                                                                aria-label={`${label} height`}
                                                                title="Height"
                                                                min={min.height}
                                                                max={WINDOW_SIZE_MAX}
                                                                value={size.height}
                                                                onChange={(e) => patchSize(kind, {height: Number(e.target.value)})}
                                                            />
                                                        </span>
                                                        <button
                                                            disabled={same(size, initial)}
                                                            title={`Back to ${initial.width} × ${initial.height}`}
                                                            onClick={() => patchSize(kind, initial)}
                                                        >
                                                            Reset
                                                        </button>
                                                    </>
                                                }
                                                below={
                                                    suggestions.length > 0 && (
                                                        <div
                                                            className="segmented set-sizes"
                                                            role="radiogroup"
                                                            aria-label={`Suggested sizes for ${label.toLowerCase()} windows`}
                                                        >
                                                            {suggestions.map((s) => (
                                                                <button
                                                                    key={s.label}
                                                                    role="radio"
                                                                    aria-checked={same(size, s.size)}
                                                                    onClick={() => patchSize(kind, s.size)}
                                                                >
                                                                    {s.label}
                                                                    <span className="dims">
                                                                        {s.size.width} × {s.size.height}
                                                                    </span>
                                                                </button>
                                                            ))}
                                                        </div>
                                                    )
                                                }
                                            />
                                        );
                                    })}
                                    <Row
                                        label="Open canvases maximised"
                                        description="Each new canvas fills its screen. Restored, it takes the canvas size above."
                                        control={
                                            <Switch
                                                on={draft.canvasMaximized}
                                                label="Open canvases maximised"
                                                onChange={(on) => patch({canvasMaximized: on})}
                                            />
                                        }
                                    />
                                </div>
                            </>
                        )}

                        {page === 'tray' && (
                            <>
                                <PageHead title={ON_MAC ? 'Menu bar' : 'System tray'}>
                                    LitPath is made to keep running out of the way. With its icon in the {TRAY}, it
                                    goes on watching the flows switched on, and finishing the runs under way, with no
                                    window open.
                                </PageHead>
                                <div className="set-group">
                                    <Row
                                        label={`Keep running in the ${TRAY}`}
                                        description={
                                            draft.runInTray
                                                ? ON_MAC
                                                    ? 'Closing the last window leaves LitPath running, with its icon in the menu bar. Click the icon to open LitPath again, see what it is watching, or quit it.'
                                                    : 'Closing the last window leaves LitPath running, with its icon in the system tray. Click the icon to open LitPath again; right-click it to see what it is watching, or to quit.'
                                                : `Closing the last window stops every flow being watched${ON_MAC ? '' : ', and quits LitPath'}.`
                                        }
                                        control={
                                            <Switch
                                                on={draft.runInTray}
                                                label={`Keep running in the ${TRAY}`}
                                                onChange={(on) => patch({runInTray: on})}
                                            />
                                        }
                                    />
                                    {/* A Mac's Dock is where a minimised window belongs; ⌘H hides LitPath there. */}
                                    {!ON_MAC && (
                                        <Row
                                            label="Minimise to the system tray"
                                            description={
                                                draft.runInTray
                                                    ? 'A minimised window leaves the taskbar too, and the icon in the system tray brings it back.'
                                                    : 'Needs the icon in the system tray, which Keep running in the system tray puts there.'
                                            }
                                            control={
                                                <Switch
                                                    on={draft.runInTray && draft.minimizeToTray}
                                                    label="Minimise to the system tray"
                                                    disabled={!draft.runInTray}
                                                    onChange={(on) => patch({minimizeToTray: on})}
                                                />
                                            }
                                        />
                                    )}
                                </div>
                                <p className="set-note">
                                    The icon's dot says what LitPath is doing: none while no flow is watched, green
                                    while one is, and amber while a run is under way, waiting or under review.
                                    Quitting from its menu asks first while runs are in hand.
                                    {!ON_MAC && !ON_LINUX &&
                                        ' Windows tucks a new icon behind the arrow at the end of the taskbar; drag it from there onto the taskbar to keep it in sight.'}
                                    {ON_LINUX &&
                                        ' Not every Linux desktop shows tray icons: GNOME needs its AppIndicator extension for them.'}{' '}
                                    Opening LitPath again while it runs brings its windows back, rather than starting
                                    a second copy that would watch the same mailboxes twice.
                                </p>
                            </>
                        )}

                        {page === 'developer' && (
                            <>
                                <PageHead title="Developer">
                                    For finding out why a window misbehaves. Nothing here changes what a flow does.
                                </PageHead>
                                <div className="set-group">
                                    <Row
                                        label="Developer tools"
                                        description={
                                            draft.devToolsEnabled
                                                ? `${DEV_TOOLS_KEYS} opens Chromium's developer tools on the window in front, and closes them again.`
                                                : `Lets ${DEV_TOOLS_KEYS} open Chromium's developer tools on any window. Switching it off closes any that are open.`
                                        }
                                        control={
                                            <Switch
                                                on={draft.devToolsEnabled}
                                                label="Developer tools"
                                                onChange={(on) => patch({devToolsEnabled: on})}
                                            />
                                        }
                                    />
                                </div>
                                <p className="set-note">
                                    The developer tools' console shows what the window itself logs. What the app does
                                    behind the windows — watching mailboxes, calling Outlook, Gmail and the agents — is
                                    in a
                                    canvas's Console panel.
                                </p>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
