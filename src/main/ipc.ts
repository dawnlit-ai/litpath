import { app, BrowserWindow, clipboard, dialog, ipcMain, shell, type WebContents } from 'electron';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
    type FlowKind,
    type InboxFolderOption,
    IPC,
    type MailboxFolderOption,
    type OpenWhere,
    type OutlookDrag,
    type RunFocus,
    type WorkspaceChange,
    type WorkspaceInfo,
} from '@shared/ipc';
import { type Flow, isSubflow, type JsonSchema, type MailScope, triggerConfig } from '@shared/flow';
import type { EmailEnvelope, Run } from '@shared/trace';
import type { AboutInfo, AgentId, Settings, WorkspaceMcpFile } from '@shared/settings';
import { errorMessage } from '@shared/util';
import * as flowStore from './store/flowStore';
import * as mcpStore from './store/mcpStore';
import * as schemaStore from './store/schemaStore';
import * as skillStore from './store/skillStore';
import * as workspaceStore from './store/workspaceStore';
import { exportWorkspace } from './store/exportStore';
import { rewatch, watchFolders } from './store/folderWatch';
import * as traceStore from './store/traceStore';
import { getSettings, saveSettings } from './store/settingsStore';
import { agentKeySource, setAgentKey } from './store/keyStore';
import { forgetMailbox, onGoogleChange, setGoogleClient } from './store/googleStore';
import * as outlook from './outlook/bridge';
import { gmailBridge, status as googleStatus } from './outlook/google';
import { agents } from './agentHost';
import { listServerTools } from './tools/serverTools';
import { Watcher } from './engine/watcher';
import { AgentControl } from './mcp/server';
import { logsDir, runsDir, workspaceRoot } from './paths';
import {
    closeCanvases,
    closeDevTools,
    displayArea,
    openFlow,
    openFlows,
    resizeOpen,
    showSettings,
    showWelcome,
} from './windows';
import { clearLog, logEntries, onLogged } from './log';
import { Updates } from './updates';
import { TrayIcon } from './tray';

let watcher: Watcher | null = null;
let tray: TrayIcon | null = null;

function broadcast(channel: string, payload: unknown, except?: WebContents): void {
    for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed() || win.webContents === except) continue;
        win.webContents.send(channel, payload);
    }
}

export function getWatcher(): Watcher {
    watcher ??= new Watcher(
        (run: Run) => broadcast(IPC.evtRunUpdated, run),
        () => {
            broadcast(IPC.evtEngineStatus, watcher?.status());
            tray?.refresh();
        },
    );
    return watcher;
}

/** The tray icon, which says what the watcher is doing and keeps LitPath running with no window open. */
export function getTray(): TrayIcon {
    tray ??= new TrayIcon({status: () => getWatcher().status()});
    return tray;
}

let agentControl: AgentControl | null = null;

/** The app's own MCP server, on the same watcher and stores as the window; its writes are broadcast. */
export function getAgentControl(): AgentControl {
    agentControl ??= new AgentControl(
        {
            watcher: () => getWatcher(),
            changed: (change) => broadcast(IPC.evtWorkspaceChanged, change),
            modelsOffered: () => agents.listModels(),
        },
        () => broadcast(IPC.evtAgentControl, agentControl?.status()),
    );
    return agentControl;
}

let updates: Updates | null = null;

/** The updater, which holds off a restart while the watcher has runs in hand. */
export function getUpdates(): Updates {
    updates ??= new Updates(
        {
            busy: () => {
                const status = getWatcher().status();
                return (
                    status.activeRunIds.length > 0 ||
                    status.queuedRunIds.length > 0 ||
                    status.reviewingRunIds.length > 0
                );
            },
        },
        () => broadcast(IPC.evtUpdateStatus, updates?.status()),
    );
    return updates;
}

/**
 * Wraps a handler so a thrown error crosses the IPC boundary as a readable
 * message rather than Electron's internal invoke stack trace.
 */
function readable<T extends unknown[], R>(fn: (...args: T) => R | Promise<R>) {
    return async (...args: T): Promise<R> => {
        try {
            return await fn(...args);
        } catch (e) {
            throw new Error(errorMessage(e));
        }
    };
}

function handle<T extends unknown[], R>(channel: string, fn: (...args: T) => R | Promise<R>): void {
    const run = readable(fn);
    ipcMain.handle(channel, (_event, ...args) => run(...(args as T)));
}

/** A run holds its email by the id Outlook or Gmail gave it, so what its mailbox is read through waits for it to end. */
function requireNoRuns(what: string): void {
    const {activeRunIds, queuedRunIds} = getWatcher().status();
    if (activeRunIds.length + queuedRunIds.length > 0) throw new Error(`Runs are under way. Let them finish before ${what}.`);
}

/** A write other windows have to see: each of them is told to re-read what it changed. */
function handleWrite<T extends unknown[], R>(
    change: WorkspaceChange,
    channel: string,
    fn: (...args: T) => R | Promise<R>,
): void {
    const run = readable(fn);
    ipcMain.handle(channel, async (event, ...args) => {
        const result = await run(...(args as T));
        broadcast(IPC.evtWorkspaceChanged, change, event.sender);
        return result;
    });
}

/** A write that changes which flows exist or where one lives. */
function handleFlowWrite<T extends unknown[], R>(channel: string, fn: (...args: T) => R | Promise<R>): void {
    handleWrite({flows: true}, channel, fn);
}

/**
 * Make another folder the open workspace. Refused while a run is under way or
 * waiting: it works in the workspace's folder, with its skills. Otherwise every
 * flow stops being watched and every canvas closes, since they are the old
 * workspace's. Opening the one already open changes nothing.
 */
function switchWorkspace(path: string | null, open: () => WorkspaceInfo): WorkspaceInfo {
    if (path !== null && workspaceStore.isCurrentWorkspace(path)) return open();
    const watcher = getWatcher();
    const {activeRunIds, queuedRunIds} = watcher.status();
    if (activeRunIds.length > 0 || queuedRunIds.length > 0) {
        throw new Error(
            'Runs of this workspace’s flows are under way or waiting. Let them finish, or cancel them, before opening another workspace.',
        );
    }
    // First, so a folder that has gone leaves everything as it was.
    const opened = open();
    watcher.stopAll();
    closeCanvases();
    rewatch();
    broadcast(IPC.evtWorkspaceChanged, {flows: true, skills: true, schemas: true, mcp: true});
    return opened;
}

/**
 * A canvas save, refused if something else wrote the flow since the edit was
 * made. Tracked per sending window, so a window's own earlier saves don't count.
 */
function handleCanvasSave(): void {
    const known = new Set<number>();
    const save = readable((writer: string, flow: Flow) => flowStore.saveFlowFrom(writer, flow));
    ipcMain.handle(IPC.flowsSave, async (event, flow: Flow) => {
        const {id} = event.sender;
        if (!known.has(id)) {
            known.add(id);
            event.sender.once('destroyed', () => {
                known.delete(id);
                flowStore.forgetWriter(String(id));
            });
        }
        const outcome = await save(String(id), flow);
        // A sub-flow's save may have brought the flows that run it up to date, and
        // changes what they are checked against: their canvases re-read. So does one
        // that takes away the Input of a flow others still run.
        if ('saved' in outcome && outcome.saved && (isSubflow(outcome.saved) || flowStore.isCalled(outcome.saved.id))) {
            broadcast(IPC.evtWorkspaceChanged, {flows: true}, event.sender);
        }
        return outcome;
    });
}

/**
 * Acts on the window the call came from rather than whichever one holds focus, so
 * a title-bar button always moves the bar that was clicked.
 */
function handleWindow(channel: string, fn: (win: BrowserWindow) => void): void {
    ipcMain.handle(channel, (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win && !win.isDestroyed()) fn(win);
    });
}

/**
 * Open a file in the app the system gives files of its kind. With none set,
 * Windows asks which (Chromium's own fallback) and macOS takes its text editor.
 */
async function openInEditor(file: string): Promise<void> {
    const failure = await shell.openPath(file);
    if (!failure) return;
    if (process.platform === 'darwin') {
        const opened = await new Promise<boolean>((resolve) => execFile('open', ['-t', file], (e) => resolve(!e)));
        if (opened) return;
    }
    throw new Error(`Could not open ${file}: ${failure}`);
}

/** Show a folder in the file manager. openPath reports failure as a message rather than throwing: the folder may be gone. */
async function openFolder(folder: string): Promise<void> {
    const failure = await shell.openPath(folder);
    if (failure) throw new Error(failure);
}

/** One canonical destination, so no renderer input reaches shell.openExternal. */
const DEVELOPER_URL = 'https://github.com/dawnlit-ai';

function requireFlow(id: string): Flow {
    const flow = flowStore.getFlow(id);
    if (!flow) throw new Error('That flow is no longer in the workspace.');
    return flow;
}

const FLOW_FILTERS = [
    {name: 'LitPath flow', extensions: ['json']},
    {name: 'All files', extensions: ['*']},
];

export function registerIpc(): void {
    handle(
        IPC.about,
        (): AboutInfo => ({
            name: 'LitPath',
            version: app.getVersion(),
            developer: 'Dawnlit',
            license: 'AGPL-3.0-or-later',
        }),
    );
    handle(IPC.openDeveloperSite, () => shell.openExternal(DEVELOPER_URL));
    handle(IPC.copyText, (text: string) => clipboard.writeText(text));

    handle(IPC.workspaceCurrent, () => workspaceStore.currentWorkspaceInfo());
    handle(IPC.workspaceRecent, () => workspaceStore.recentWorkspaces());
    handle(IPC.workspaceOpen, (path: string) => switchWorkspace(path, () => workspaceStore.openWorkspace(path)));
    handle(IPC.workspacePickAndOpen, async () => {
        const picked = await dialog.showOpenDialog({
            title: 'Open a folder as the workspace',
            defaultPath: workspaceStore.currentWorkspaceInfo()?.path ?? workspaceStore.workspaceLocation(),
            properties: ['openDirectory', 'createDirectory'],
        });
        const path = picked.filePaths[0];
        if (picked.canceled || !path) return null;
        return switchWorkspace(path, () => workspaceStore.openWorkspace(path));
    });
    handle(IPC.workspaceCreate, (name: string, location: string) =>
        switchWorkspace(null, () => workspaceStore.createWorkspace(name, location)),
    );
    handle(IPC.workspaceLocation, () => workspaceStore.workspaceLocation());
    handle(IPC.workspacePickLocation, async (current: string) => {
        const picked = await dialog.showOpenDialog({
            title: 'Choose where the workspace’s folder goes',
            defaultPath: current || workspaceStore.workspaceLocation(),
            properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
        });
        return picked.canceled ? null : (picked.filePaths[0] ?? null);
    });
    handle(IPC.workspaceForget, (path: string) => workspaceStore.forgetWorkspace(path));
    handle(IPC.workspaceReveal, () => openFolder(workspaceRoot()));
    handle(IPC.workspaceExport, async () => {
        const picked = await dialog.showSaveDialog({
            title: 'Export the workspace as a zip',
            defaultPath: join(app.getPath('documents'), `${basename(workspaceRoot())}.zip`),
            filters: [{name: 'Zip archives', extensions: ['zip']}],
            properties: ['createDirectory', 'showOverwriteConfirmation'],
        });
        if (picked.canceled || !picked.filePath) return null;
        const written = exportWorkspace(picked.filePath);
        shell.showItemInFolder(written);
        return written;
    });
    handle(IPC.workspaceReadme, () => (workspaceStore.currentWorkspaceInfo() ? workspaceStore.readReadme() : null));
    handle(IPC.workspaceCreateReadme, () => openInEditor(workspaceStore.createReadme()));
    handle(IPC.workspaceEditReadme, () => {
        const file = workspaceStore.readmeFile();
        if (!file) throw new Error('This workspace has no README any more: it was moved or deleted outside the app.');
        return openInEditor(file);
    });

    handle(IPC.flowsEntries, () => (workspaceStore.currentWorkspaceInfo() ? flowStore.listFlowEntries() : []));
    handleCanvasSave();
    handleFlowWrite(IPC.flowsCreate, (name: string, kind?: FlowKind) => flowStore.createFlow(name, kind));
    handleFlowWrite(IPC.flowsDuplicate, (source: Flow, name: string) => flowStore.duplicateFlow(source, name));
    handleFlowWrite(IPC.flowsRename, (id: string, name: string) => flowStore.renameFlow(id, name));
    handleFlowWrite(IPC.flowsRemove, (id: string) => {
        // First, so a flow refused for being run by others is not taken off the watch list either.
        flowStore.assertNotCalled(id);
        getWatcher().clearForRemoval(id);
        flowStore.removeFlow(id);
    });
    handleFlowWrite(IPC.flowsSetFileName, (id: string, fileName: string) => flowStore.setFlowFileName(id, fileName));
    handle(IPC.flowsReveal, (id: string) => shell.showItemInFolder(flowStore.entryFor(requireFlow(id)).file));
    handleFlowWrite(IPC.flowsPickAndImport, async () => {
        const picked = await dialog.showOpenDialog({
            title: 'Import a flow into this workspace',
            filters: FLOW_FILTERS,
            properties: ['openFile'],
        });
        const path = picked.filePaths[0];
        if (picked.canceled || !path) return null;
        return flowStore.importFlowFile(path);
    });

    handle(IPC.settingsGet, () => getSettings());
    handle(IPC.settingsSave, (settings: Settings) => {
        // Keep the stored token: a panel opened before a regeneration would send the old one back.
        const {agentControl, updateChannel, windowSizes} = getSettings();
        const saved = saveSettings({
            ...settings,
            agentControl: {...settings.agentControl, token: agentControl.token},
        });
        // Carries out a change to the agent-control server's switch or port.
        getAgentControl().apply();
        if (saved.updateChannel !== updateChannel) getUpdates().channelChanged();
        if (!saved.devToolsEnabled) closeDevTools();
        resizeOpen(windowSizes, saved.windowSizes);
        getTray().apply();
        // An inspector open on a Processor ticks from Settings → Folders.
        broadcast(IPC.evtSettings, saved);
        return saved;
    });
    handle(IPC.settingsPickFolder, async (current: string) => {
        const picked = await dialog.showOpenDialog({
            title: 'Choose a folder runs may be handed',
            defaultPath: current || app.getPath('documents'),
            properties: ['openDirectory', 'createDirectory'],
        });
        return picked.canceled ? null : (picked.filePaths[0] ?? null);
    });

    handle(IPC.mcpServers, () => {
        rewatch();
        return mcpStore.listMcpServers();
    });
    handle(IPC.mcpServerTools, (server: string) => listServerTools(server));
    // Every window hears of these, this one included: the inspector re-reads its listing on the broadcast.
    const mcpChanged = (): void => broadcast(IPC.evtWorkspaceChanged, {mcp: true});
    handle(IPC.mcpTrustServer, (server: string, allowed: boolean) => {
        const listed = mcpStore.setServerTrust(server, allowed);
        mcpChanged();
        return listed;
    });
    handle(IPC.mcpSetServerSecret, async (server: string, variable: string, value: string | null) => {
        const listed = await mcpStore.setServerSecret(server, variable, value);
        mcpChanged();
        return listed;
    });
    handle(IPC.mcpOpenFile, (source: WorkspaceMcpFile) => openInEditor(mcpStore.mcpFilePath(source)));
    handle(IPC.mcpRevealFile, (source: WorkspaceMcpFile) => shell.showItemInFolder(mcpStore.mcpFilePath(source)));
    handle(IPC.mcpCreateFile, () => {
        const path = mcpStore.createMcpFile();
        rewatch();
        mcpChanged();
        return openInEditor(path);
    });

    handle(IPC.agentControlStatus, () => getAgentControl().status());
    handle(IPC.agentControlRegenerateToken, () => getAgentControl().regenerateToken());

    handle(IPC.updatesStatus, () => getUpdates().status());
    handle(IPC.updatesCheck, () => getUpdates().check());
    handle(IPC.updatesRestart, () => getUpdates().restart());

    handle(IPC.outlookAccounts, () => outlook.getAccounts());
    handle(IPC.outlookSignatures, (account?: string) => outlook.getSignatures(account));
    handle(IPC.outlookFolders, (account: string): Promise<InboxFolderOption[]> =>
        outlook.listFolders(account),
    );
    handle(IPC.outlookMailboxFolders, (account: string): Promise<MailboxFolderOption[]> =>
        outlook.listMailboxFolders(account),
    );
    handle(IPC.outlookRecent, (scope: MailScope, days: number, limit: number) =>
        outlook.readScope(scope, days, limit),
    );
    handle(IPC.outlookDragged, (account: string, drag: OutlookDrag) => outlook.readDragged(account, drag));
    handle(IPC.outlookSelected, (account: string) => outlook.readSelected(account));

    onGoogleChange(() => void googleStatus().then((status) => broadcast(IPC.evtGoogle, status)));
    handle(IPC.googleStatus, () => googleStatus());
    handle(IPC.googlePickClient, async () => {
        const picked = await dialog.showOpenDialog({
            title: 'Choose the client file Google gave you',
            filters: [{name: 'Google client', extensions: ['json']}],
            properties: ['openFile'],
        });
        const [file] = picked.filePaths;
        if (picked.canceled || !file) return null;
        const {parseGoogleClient} = await import('@dawnlit/outlook-bridge');
        await setGoogleClient(parseGoogleClient(readFileSync(file, 'utf8'), basename(file)));
        return googleStatus();
    });
    handle(IPC.googleRemoveClient, async () => {
        await setGoogleClient(null);
        return googleStatus();
    });
    handle(IPC.googleSignIn, async (address?: string) => {
        requireNoRuns('signing in to a mailbox');
        await (await gmailBridge()).signIn(address);
        showSettings();
        return googleStatus();
    });
    handle(IPC.googleCancelSignIn, async () => (await gmailBridge()).cancelSignIn());
    handle(IPC.googleRemove, (address: string) => {
        requireNoRuns('taking a mailbox off');
        forgetMailbox(address);
        return googleStatus();
    });

    // Each switched-on agent's, in the order Settings lists them; none from one not installed.
    handle(IPC.agentsModels, () => agents.listModels());
    handle(IPC.agentsDetect, (id: AgentId) => agents.detect(id));
    handle(IPC.agentsStatus, (id: string) => agents.status(id));
    handle(IPC.agentsLastStatus, (id: string) => agents.lastStatus(id));
    handle(IPC.agentsTest, (id: AgentId, path: string) => agents.test(id, path));
    handle(IPC.agentsKeySource, (id: AgentId) => agentKeySource(id));
    handle(IPC.agentsSetKey, async (id: AgentId, key: string | null) => {
        await setAgentKey(id, key);
        return agentKeySource(id);
    });

    // Skills and schemas are edited in other apps, so main watches their folders
    // and every window re-reads its list on a change, whoever made it.
    watchFolders((change) => broadcast(IPC.evtWorkspaceChanged, change));
    handle(IPC.skillsList, () => {
        if (!workspaceStore.currentWorkspaceInfo()) return [];
        rewatch();
        return skillStore.listSkills();
    });
    handle(IPC.skillsCreate, (name: string, content: string) => {
        const created = skillStore.createSkill(name, content);
        // The library's folder may be new, and only a folder that is there can be watched.
        rewatch();
        return created;
    });
    handle(IPC.skillsOpen, (name: string) => openInEditor(skillStore.locateSkill(name)));
    handle(IPC.skillsReveal, (name: string) => shell.showItemInFolder(skillStore.locateSkill(name)));
    handle(IPC.skillsRemove, (name: string) => skillStore.removeSkill(name));
    handle(IPC.skillsPickAndImport, async () => {
        const picked = await dialog.showOpenDialog({
            title: 'Choose SKILL.md files to add to this workspace',
            filters: [{name: 'Skills', extensions: ['md']}],
            properties: ['openFile', 'multiSelections'],
        });
        if (picked.canceled || picked.filePaths.length === 0) return null;
        const result = skillStore.importSkillFiles(picked.filePaths);
        rewatch();
        return result;
    });

    handle(IPC.schemasList, () => {
        if (!workspaceStore.currentWorkspaceInfo()) return [];
        rewatch();
        return schemaStore.listSchemas();
    });
    // Other windows hear of these by the folder being watched; it may be new, and
    // only a folder that is there can be.
    handle(IPC.schemasCreate, (name: string, schema: JsonSchema) => {
        const created = schemaStore.createSchema(name, schema);
        rewatch();
        return created;
    });
    handle(IPC.schemasSave, (name: string, schema: JsonSchema) => {
        const saved = schemaStore.saveSchema(name, schema);
        rewatch();
        return saved;
    });
    // Renaming rewrites the flows that name the schema, so every window re-reads its flows too.
    handleWrite({flows: true, schemas: true}, IPC.schemasRename, (from: string, to: string) =>
        flowStore.renameSchema(from, to),
    );
    handleWrite({schemas: true}, IPC.schemasRemove, (name: string) =>
        flowStore.removeSchema(name),
    );
    handle(IPC.schemasOpen, (name: string) => openInEditor(schemaStore.locateSchema(name)));
    handle(IPC.schemasReveal, (name: string) => shell.showItemInFolder(schemaStore.locateSchema(name)));

    handle(IPC.engineStart, (flowId: string) => getWatcher().start(flowId));
    handle(IPC.engineStop, (flowId: string) => getWatcher().stop(flowId));
    handle(IPC.engineStatus, () => getWatcher().status());
    handle(IPC.engineTestRun, (flowId: string, nodeId: string, email: EmailEnvelope) =>
        getWatcher().enqueueManual(flowId, nodeId, email),
    );
    handle(IPC.engineTestSubflow, async (flowId: string, fromRunId: string, inputs: Record<string, unknown>) => {
        const from = traceStore.getRun(fromRunId);
        if (!from) throw new Error('That run is no longer stored, so its email cannot be found again.');
        return getWatcher().enqueueSubflow(flowId, await outlook.refind(from.email), inputs);
    });
    handle(IPC.engineCancel, (runId: string) => getWatcher().cancel(runId));

    handleWindow(IPC.windowMinimize, (win) => win.minimize());
    handleWindow(IPC.windowToggleMaximize, (win) => {
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
    });
    handleWindow(IPC.windowClose, (win) => win.close());
    handle(IPC.windowOpenFlow, (flowId: string, where?: OpenWhere, focus?: RunFocus) =>
        openFlow(flowId, where, focus),
    );
    handle(IPC.windowOpenFlows, () => openFlows());
    handle(IPC.windowShowWelcome, () => showWelcome());
    handle(IPC.windowShowSettings, () => showSettings());
    ipcMain.handle(
        IPC.windowIsMaximized,
        (event) => BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false,
    );
    ipcMain.handle(IPC.windowDisplay, (event) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        return win && !win.isDestroyed() ? displayArea(win) : null;
    });

    handle(IPC.runsList, (limit: number) => (workspaceStore.currentWorkspaceInfo() ? traceStore.listRuns(limit) : []));
    handle(IPC.runsGet, (id: string) => traceStore.getRun(id));
    handle(IPC.runsClear, () => {
        // Clearing takes every run's folder, and a run under way is still writing
        // its trace there and saving its attachments into it.
        const {activeRunIds, queuedRunIds} = getWatcher().status();
        if (activeRunIds.length > 0 || queuedRunIds.length > 0) {
            throw new Error('Runs are under way or waiting. Cancel them, or let them finish, before clearing the runs.');
        }
        // A review goes with its run, rather than write it back once it is gone.
        getWatcher().dropReviews();
        traceStore.clearRuns();
    });
    handle(IPC.runsRemove, (id: string) => {
        if (getWatcher().isRunPending(id)) {
            throw new Error('That run is still in progress. Cancel it, or let it finish, before deleting it.');
        }
        getWatcher().dropReviews([id]);
        traceStore.removeRun(id);
    });
    handle(IPC.runsRerun, async (id: string) => {
        const run = traceStore.getRun(id);
        if (!run) throw new Error('That run is no longer stored.');
        const flow = flowStore.getFlow(run.flowId);
        if (!flow) throw new Error(`“${run.flowName}”, the flow it ran in, has been deleted.`);
        const trigger = flow.nodes.find((n) => n.id === run.path[0]);
        // A sub-flow run on its own goes again from its Input, given what it was given.
        if (trigger?.kind === 'subflow.input') {
            return getWatcher().enqueueSubflow(flow.id, await outlook.refind(run.email), run.passes[0]?.provided ?? {});
        }
        if (!trigger || !triggerConfig(trigger)) {
            throw new Error(`The trigger it came in by is no longer in “${flow.name}”.`);
        }
        return getWatcher().enqueueManual(flow.id, trigger.id, await outlook.refind(run.email));
    });
    handle(IPC.runsContinue, async (id: string, seq: number) => (await getWatcher().continueRun(id, seq)).runId);
    handle(IPC.runsReveal, () => openFolder(runsDir()));

    handle(IPC.logList, () => logEntries());
    handle(IPC.logClear, () => clearLog());
    handle(IPC.logReveal, () => openFolder(logsDir()));
    onLogged((entry) => broadcast(IPC.evtLogged, entry));
}
