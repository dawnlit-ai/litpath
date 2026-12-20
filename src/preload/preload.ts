import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { type Api, IPC, type RunFocus } from '@shared/ipc';
import { errorMessage } from '@shared/util';

/**
 * The renderer gets exactly this object and nothing else. Every method is a thin
 * pass-through, so the shape in shared/ipc.ts is the whole contract.
 */

/**
 * `ipcRenderer.invoke` with Electron's "Error invoking remote method '…': Error: "
 * prefix stripped, so the window shows the message main wrote.
 */
const call: typeof ipcRenderer.invoke = async (channel, ...args) => {
    try {
        return await ipcRenderer.invoke(channel, ...args);
    } catch (e) {
        throw new Error(errorMessage(e).replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ''));
    }
};

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
    const listener = (_event: IpcRendererEvent, payload: T): void => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
}

const api: Api = {
    about: () => call(IPC.about),
    openDeveloperSite: () => call(IPC.openDeveloperSite),
    copyText: (text) => call(IPC.copyText, text),
    workspace: {
        current: () => call(IPC.workspaceCurrent),
        recent: () => call(IPC.workspaceRecent),
        open: (path) => call(IPC.workspaceOpen, path),
        pickAndOpen: () => call(IPC.workspacePickAndOpen),
        create: (name, location) => call(IPC.workspaceCreate, name, location),
        location: () => call(IPC.workspaceLocation),
        pickLocation: (current) => call(IPC.workspacePickLocation, current),
        forget: (path) => call(IPC.workspaceForget, path),
        reveal: () => call(IPC.workspaceReveal),
        export: () => call(IPC.workspaceExport),
        readme: () => call(IPC.workspaceReadme),
        createReadme: () => call(IPC.workspaceCreateReadme),
        editReadme: () => call(IPC.workspaceEditReadme),
    },
    flows: {
        entries: () => call(IPC.flowsEntries),
        save: (flow) => call(IPC.flowsSave, flow),
        create: (name, kind) => call(IPC.flowsCreate, name, kind),
        duplicate: (flow, name) => call(IPC.flowsDuplicate, flow, name),
        rename: (flowId, name) => call(IPC.flowsRename, flowId, name),
        remove: (id) => call(IPC.flowsRemove, id),
        setFileName: (flowId, fileName) => call(IPC.flowsSetFileName, flowId, fileName),
        reveal: (flowId) => call(IPC.flowsReveal, flowId),
        pickAndImport: () => call(IPC.flowsPickAndImport),
    },
    settings: {
        get: () => call(IPC.settingsGet),
        save: (settings) => call(IPC.settingsSave, settings),
        pickFolder: (current) => call(IPC.settingsPickFolder, current),
    },
    mcp: {
        servers: () => call(IPC.mcpServers),
        serverTools: (server) => call(IPC.mcpServerTools, server),
        trustServer: (server, allowed) => call(IPC.mcpTrustServer, server, allowed),
        setServerSecret: (server, variable, value) => call(IPC.mcpSetServerSecret, server, variable, value),
        openFile: (source) => call(IPC.mcpOpenFile, source),
        revealFile: (source) => call(IPC.mcpRevealFile, source),
        createFile: () => call(IPC.mcpCreateFile),
    },
    agentControl: {
        status: () => call(IPC.agentControlStatus),
        regenerateToken: () => call(IPC.agentControlRegenerateToken),
    },
    updates: {
        status: () => call(IPC.updatesStatus),
        check: () => call(IPC.updatesCheck),
        restart: () => call(IPC.updatesRestart),
    },
    outlook: {
        accounts: () => call(IPC.outlookAccounts),
        signatures: (account) => call(IPC.outlookSignatures, account),
        folders: (account) => call(IPC.outlookFolders, account),
        mailboxFolders: (account) => call(IPC.outlookMailboxFolders, account),
        recent: (scope, days, limit) => call(IPC.outlookRecent, scope, days, limit),
        dragged: (account, drag) => call(IPC.outlookDragged, account, drag),
        selected: (account) => call(IPC.outlookSelected, account),
    },
    google: {
        status: () => call(IPC.googleStatus),
        pickClient: () => call(IPC.googlePickClient),
        removeClient: () => call(IPC.googleRemoveClient),
        signIn: (address) => call(IPC.googleSignIn, address),
        cancelSignIn: () => call(IPC.googleCancelSignIn),
        remove: (address) => call(IPC.googleRemove, address),
    },
    agents: {
        models: () => call(IPC.agentsModels),
        detect: (id) => call(IPC.agentsDetect, id),
        status: (id) => call(IPC.agentsStatus, id),
        lastStatus: (id) => call(IPC.agentsLastStatus, id),
        test: (id, path) => call(IPC.agentsTest, id, path),
        keySource: (id) => call(IPC.agentsKeySource, id),
        setKey: (id, key) => call(IPC.agentsSetKey, id, key),
    },
    skills: {
        list: () => call(IPC.skillsList),
        create: (name, content) => call(IPC.skillsCreate, name, content),
        open: (name) => call(IPC.skillsOpen, name),
        reveal: (name) => call(IPC.skillsReveal, name),
        remove: (name) => call(IPC.skillsRemove, name),
        pickAndImport: () => call(IPC.skillsPickAndImport),
    },
    schemas: {
        list: () => call(IPC.schemasList),
        create: (name, schema) => call(IPC.schemasCreate, name, schema),
        save: (name, schema) => call(IPC.schemasSave, name, schema),
        rename: (from, to) => call(IPC.schemasRename, from, to),
        remove: (name) => call(IPC.schemasRemove, name),
        open: (name) => call(IPC.schemasOpen, name),
        reveal: (name) => call(IPC.schemasReveal, name),
    },
    engine: {
        start: (flowId) => call(IPC.engineStart, flowId),
        stop: (flowId) => call(IPC.engineStop, flowId),
        status: () => call(IPC.engineStatus),
        testRun: (flowId, nodeId, email) => call(IPC.engineTestRun, flowId, nodeId, email),
        testSubflow: (flowId, fromRunId, inputs) => call(IPC.engineTestSubflow, flowId, fromRunId, inputs),
        cancel: (runId) => call(IPC.engineCancel, runId),
    },
    window: {
        minimize: () => call(IPC.windowMinimize),
        toggleMaximize: () => call(IPC.windowToggleMaximize),
        close: () => call(IPC.windowClose),
        isMaximized: () => call(IPC.windowIsMaximized),
        openFlow: (flowId, where, focus) => call(IPC.windowOpenFlow, flowId, where, focus),
        openFlows: () => call(IPC.windowOpenFlows),
        showWelcome: () => call(IPC.windowShowWelcome),
        showSettings: () => call(IPC.windowShowSettings),
        display: () => call(IPC.windowDisplay),
    },
    runs: {
        list: (limit) => call(IPC.runsList, limit),
        get: (id) => call(IPC.runsGet, id),
        clear: () => call(IPC.runsClear),
        remove: (id) => call(IPC.runsRemove, id),
        rerun: (id) => call(IPC.runsRerun, id),
        continueFrom: (id, seq) => call(IPC.runsContinue, id, seq),
        revealFolder: () => call(IPC.runsReveal),
    },
    log: {
        list: () => call(IPC.logList),
        clear: () => call(IPC.logClear),
        revealFolder: () => call(IPC.logReveal),
    },
    on: {
        runUpdated: (cb) => subscribe(IPC.evtRunUpdated, cb),
        engineStatus: (cb) => subscribe(IPC.evtEngineStatus, cb),
        windowMaximized: (cb) => subscribe(IPC.evtWindowMaximized, cb),
        windowMoved: (cb) => subscribe(IPC.evtWindowMoved, cb),
        openFlow: (cb) =>
            subscribe<{ flowId: string; focus?: RunFocus }>(IPC.evtOpenFlow, ({flowId, focus}) => cb(flowId, focus)),
        agentControl: (cb) => subscribe(IPC.evtAgentControl, cb),
        updateStatus: (cb) => subscribe(IPC.evtUpdateStatus, cb),
        workspaceChanged: (cb) => subscribe(IPC.evtWorkspaceChanged, cb),
        logged: (cb) => subscribe(IPC.evtLogged, cb),
        settings: (cb) => subscribe(IPC.evtSettings, cb),
        google: (cb) => subscribe(IPC.evtGoogle, cb),
    },
};

contextBridge.exposeInMainWorld('api', api);
