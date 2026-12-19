import { readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
    flowFile,
    flowFileNamed,
    flowHomes,
    flowsDir,
    flowsDirAt,
    forgetFlowHomes,
    isSafeSegment,
    samePath,
    watermarkFile,
} from '../paths';
import { readJson, writeJson } from './jsonFile';
import { findSchema, removeSchemaFile, renameSchemaFile, workspaceSchemas } from './schemaStore';
import {
    callersOf,
    editSchemas,
    emptyFlow,
    emptySubflow,
    type Flow,
    isSubflow,
    parseFlow,
    repointSchema,
    schemaHolders,
    syncCalls,
} from '@shared/flow';
import { toFolderName } from '@shared/naming';
import { isObject, together } from '@shared/util';
import type { FlowEntry, FlowKind, SaveOutcome } from '@shared/ipc';

/**
 * A flow is a file in the open workspace's `flows` folder, named after it, and
 * the user can rename it. The id inside the file cannot change, since runs and
 * watermarks are keyed by it.
 */

/** A flow file, read through `parseFlow` so a missing or bad field falls back to its default. */
function readFlowFile(path: string): Flow | null {
    const raw = readJson<Record<string, unknown> | null>(path, null);
    if (!raw || typeof raw.id !== 'string') return null;
    const flow = parseFlow(raw, raw.id, typeof raw.name === 'string' ? raw.name : 'Untitled flow');
    // Kept as written: it is the version a canvas saves against. A file written by
    // hand may have none; then it is when the file was last written, which reads
    // the same each time, where parseFlow's stamp of now would make every canvas
    // save look like one made over somebody else's.
    if (typeof raw.updatedAt === 'string') return {...flow, updatedAt: raw.updatedAt};
    try {
        return {...flow, updatedAt: statSync(path).mtime.toISOString()};
    } catch {
        return flow;
    }
}

/** Write a flow over its file, keeping whatever else the file holds: one written by hand may carry more than the graph. */
function writeFlowFile(path: string, flow: Flow): void {
    const raw = readJson<unknown>(path, null);
    writeJson(path, {...(isObject(raw) ? raw : {}), ...flow});
}

export function listFlows(): Flow[] {
    return [...flowHomes().values()]
        .flatMap((file) => readFlowFile(file) ?? [])
        .toSorted((a, b) => a.name.localeCompare(b.name));
}

export function getFlow(id: string): Flow | null {
    const flow = readFlowFile(flowFile(id));
    // A file written over since by another flow is that flow's now.
    return flow?.id === id ? flow : null;
}

export function saveFlow(flow: Flow): Flow {
    // Strictly later than what it replaces. updatedAt is the version a canvas saves
    // against, so two writes landing in one millisecond must not share one.
    const previous = Date.parse(getFlow(flow.id)?.updatedAt ?? '');
    const stamp = Number.isNaN(previous) ? Date.now() : Math.max(Date.now(), previous + 1);
    const next: Flow = {...flow, updatedAt: new Date(stamp).toISOString()};
    flowsDir();
    writeFlowFile(flowFile(next.id), next);
    syncCallers(next);
    return next;
}

// ── Sub-flows ────────────────────────────────────────────────────────────

/** The sub-flows whose callers are being brought up to date now, so a loop of flows running each other ends. */
let syncing: Set<string> | null = null;

/**
 * Bring each Sub-flow node that runs `sub` up to date with its Returns, saving
 * each flow that changes. That flow may be a sub-flow too, whose own callers
 * then follow in turn. A flow that is no sub-flow has no Returns to follow.
 */
function syncCallers(sub: Flow): void {
    if (!isSubflow(sub)) return;
    const outermost = syncing === null;
    syncing ??= new Set();
    if (syncing.has(sub.id)) return;
    syncing.add(sub.id);
    try {
        const flows = listFlows();
        const schemas = workspaceSchemas();
        const callers = new Map(callersOf(flows, sub.id).map(({flow}) => [flow.id, flow]));
        for (const caller of callers.values()) {
            const next = syncCalls(caller, flows, schemas);
            if (next !== caller) saveFlow(next);
        }
    } finally {
        if (outermost) syncing = null;
    }
}

/** Whether any flow runs `id` through a Sub-flow node, whether or not it still has the Input to be run by. */
export const isCalled = (id: string): boolean => callersOf(listFlows(), id).length > 0;

/**
 * Refuse to delete a flow another flow runs as a sub-flow: its Sub-flow nodes
 * would run nothing. Says which do.
 */
export function assertNotCalled(id: string): void {
    const flows = listFlows();
    const callers = callersOf(flows, id).filter(({flow}) => flow.id !== id);
    if (callers.length === 0) return;
    const name = flows.find((f) => f.id === id)?.name ?? 'This flow';
    const who = together(callers.map(({flow, node}) => `“${flow.name}” (${node.name})`));
    throw new Error(`“${name}” is run as a sub-flow by ${who}. Have those run another flow, or delete them, first.`);
}

// ── Saving over someone else's write ─────────────────────────────────────

/**
 * Per writer (one per window): `<flowId>@<version it sent>` → the version its save
 * produced. A canvas keeps sending the version it last read, so this is how its
 * own saves are told apart from somebody else's.
 */
const lineage = new Map<string, Map<string, string>>();

/**
 * Save an edit made to the version `flow.updatedAt` names, unless something else
 * has written the flow since. Then nothing is written and the caller gets the
 * current flow (null once deleted) instead.
 */
export function saveFlowFrom(writer: string, flow: Flow): SaveOutcome {
    const mine = lineage.get(writer) ?? new Map<string, string>();
    lineage.set(writer, mine);
    const key = `${flow.id}@${flow.updatedAt}`;
    const current = getFlow(flow.id);
    if (!current || current.updatedAt !== (mine.get(key) ?? flow.updatedAt)) return {current};
    const saved = saveFlow(flow);
    mine.set(key, saved.updatedAt);
    return {saved};
}

/** A window closed: nothing it sent will be resolved again. */
export function forgetWriter(writer: string): void {
    lineage.delete(writer);
}

/** Rename a flow. Separate from a save, because other windows are told about a rename. */
export function renameFlow(id: string, name: string): Flow {
    const flow = getFlow(id);
    if (!flow) throw new Error('That flow is no longer in the workspace.');
    return saveFlow({...flow, name});
}

// ── Where a flow lives ───────────────────────────────────────────────────

export function entryFor(flow: Flow): FlowEntry {
    return {flow, file: flowFile(flow.id)};
}

export function listFlowEntries(): FlowEntry[] {
    return listFlows().map(entryFor);
}

/** File names in use in `flows`, without `.json` and lowercased: two of the three filesystems we run on ignore case. */
function takenNames(): Set<string> {
    let names: string[];
    try {
        names = readdirSync(flowsDirAt());
    } catch {
        names = [];
    }
    return new Set(names.filter((n) => n.toLowerCase().endsWith('.json')).map((n) => n.slice(0, -5).toLowerCase()));
}

/** That name, or the first numbered variant of it no other flow file has. */
function freeName(wanted: string, except?: string): string {
    const taken = takenNames();
    if (except) taken.delete(except.toLowerCase());
    let name = wanted;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wanted}-${n}`;
    return name;
}

/** Write a new flow into a file of its own, named after it. Every new, copied and imported flow comes through here. */
function createIn(flow: Flow): Flow {
    const next: Flow = {...flow, updatedAt: new Date().toISOString()};
    flowsDir();
    writeJson(flowFileNamed(freeName(toFolderName(flow.name))), next);
    forgetFlowHomes();
    return next;
}

/** Rename a flow's file. Its id, and everything keyed by it, is untouched. */
export function setFlowFileName(flowId: string, requested: string): FlowEntry {
    const flow = getFlow(flowId);
    if (!flow) throw new Error('That flow is no longer in the workspace.');
    const file = flowFile(flowId);
    const current = basename(file).replace(/\.json$/i, '');
    const wanted = toFolderName(requested);
    if (wanted !== current) {
        if (freeName(wanted, current) !== wanted) {
            throw new Error(`Another flow's file is already called “${wanted}.json”.`);
        }
        renameSync(file, flowFileNamed(wanted));
        forgetFlowHomes();
    }
    return entryFor(flow);
}

// ── Making and unmaking ──────────────────────────────────────────────────

/** A new flow in the open workspace: an empty one, or a sub-flow with an Input wired to a Return. */
export function createFlow(name: string, kind: FlowKind = 'flow'): Flow {
    return createIn((kind === 'subflow' ? emptySubflow : emptyFlow)(randomUUID(), name));
}

/**
 * Copy the graph handed over (what is on screen, unsaved edits included) into a
 * new flow. Node ids are kept, as they only need to be unique within a flow;
 * watermarks are not. The skills and schemas it uses are the workspace's, so both
 * share them.
 */
export function duplicateFlow(source: Flow, name: string): Flow {
    return createIn({...source, id: randomUUID(), name});
}

/**
 * Deletes a flow's file, and its watermarks. The skills and schemas it used are
 * the workspace's, and stay. Refused while another flow runs it as a sub-flow.
 */
export function removeFlow(id: string): void {
    assertNotCalled(id);
    rmSync(flowFile(id), {force: true});
    forgetFlowHomes();
    // One per trigger, keyed `<flowId>:<nodeId>`.
    const marks = readJson<Record<string, unknown>>(watermarkFile(), {});
    const mine = Object.keys(marks).filter((key) => key.startsWith(`${id}:`));
    if (mine.length > 0) {
        for (const key of mine) delete marks[key];
        writeJson(watermarkFile(), marks);
    }
}

// ── Named schemas ────────────────────────────────────────────────────────
// Every schema is the workspace's, a file each in its `schemas` folder, and a
// node only ever names one. So renaming one rewrites the flows that name it, and
// deleting one is refused while anything does.

/** Rename a schema, and every reference to it, in the workspace's flows and its other schemas. */
export function renameSchema(from: string, to: string): void {
    // First, since it is the half that refuses: a name taken, or the schema gone.
    renameSchemaFile(from, to);
    if (to === from) return;
    for (const flow of listFlows()) {
        const next = editSchemas(flow, (schema) => repointSchema(schema, from, to));
        if (JSON.stringify(next.nodes) !== JSON.stringify(flow.nodes)) saveFlow(next);
    }
}

/**
 * Delete a schema. Refused while a node in any flow, or another schema, still
 * names it: no node keeps a schema of its own, so there is nowhere a copy could go.
 */
export function removeSchema(name: string): void {
    findSchema(name);
    const holders = schemaHolders(listFlows(), workspaceSchemas(), name);
    if (holders.length > 0) {
        throw new Error(`${name} is in use by ${together(holders)}. Have those use another schema first, then delete it.`);
    }
    removeSchemaFile(name);
}

// ── Flow files from elsewhere ────────────────────────────────────────────

/**
 * Copy a flow file into the workspace, as a file of its own named after the
 * flow. One already in the workspace's `flows` is just read. The id inside is
 * kept unless a flow here already has it — then this is a copy, and gets one of
 * its own.
 */
export function importFlowFile(path: string): Flow {
    const file = resolve(path);
    const label = basename(file);
    let fields: unknown;
    try {
        fields = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        throw new Error(`${label} is not readable JSON.`);
    }
    if (!isObject(fields) || !Array.isArray(fields.nodes)) throw new Error(`${label} does not look like a LitPath flow.`);
    // Ids name files and key watermarks, so one written by hand has to be fit for both.
    const ownId = typeof fields.id === 'string' && isSafeSegment(fields.id) ? fields.id : null;
    const held = ownId === null ? undefined : flowHomes().get(ownId);
    if (ownId !== null && held && samePath(held, file)) {
        const flow = getFlow(ownId);
        if (flow) return flow;
    }
    const id = ownId !== null && !held ? ownId : randomUUID();
    const name = typeof fields.name === 'string' ? fields.name : label.replace(/\.json$/i, '') || 'Imported flow';
    if (samePath(dirname(file), flowsDirAt())) {
        // In the folder already but not listed: written without an id, or a copy of
        // another flow's file. It stays where it is, with an id of its own.
        const updatedAt = typeof fields.updatedAt === 'string' ? fields.updatedAt : new Date().toISOString();
        writeJson(file, {...fields, id, name, updatedAt});
        forgetFlowHomes();
        const flow = getFlow(id);
        if (!flow) throw new Error(`${label} could not be read back after opening it.`);
        return flow;
    }
    return createIn(parseFlow({...fields, id, name}, id, name));
}
