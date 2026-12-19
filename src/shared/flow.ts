/**
 * The flow graph — drawn by the canvas, walked by the engine, written to disk.
 * Imported by both renderer and main, so it stays free of Node and DOM.
 */

import type { FolderAccess } from './settings';
import { errorMessage, isObject, type Json } from './util';

export type NodeKind =
    | 'trigger.outlook'
    | 'categorizer'
    | 'switch'
    | 'extractor'
    | 'processor'
    | 'tool'
    | 'create-email'
    | 'send'
    | 'move-email'
    | 'subflow'
    | 'subflow.input'
    | 'subflow.return'
    | 'terminal';

export type Disposition = 'done' | 'needs-review' | 'ignored' | 'failed';

// As values too, for the inspector to offer and the importer to check against.
export const NODE_KINDS: NodeKind[] = [
    'trigger.outlook',
    'categorizer',
    'switch',
    'extractor',
    'processor',
    'tool',
    'create-email',
    'send',
    'move-email',
    'subflow',
    'subflow.input',
    'subflow.return',
    'terminal',
];
export const DISPOSITIONS: Disposition[] = ['done', 'needs-review', 'ignored', 'failed'];

/** One branch of a categorizer — the description is what the model matches on. */
export interface Category {
    id: string;
    label: string;
    description: string;
}

export interface TriggerConfig {
    /** SMTP address as Outlook reports it. Empty until the user picks one. */
    account: string;
    /**
     * The folders read, each by its path under the Inbox ("Clients\Acme"),
     * with '' for the Inbox itself. Each is read on its own, not the folders in
     * it, and a folder made later is read only once it is ticked.
     */
    folders: string[];
    pollSeconds: number;
    /** How far back each poll looks. Keeps the COM walk cheap. */
    lookbackDays: number;
    maxPerPoll: number;
    /**
     * Whether mail already in the folder counts as new on the first poll. Off by
     * default: switching a flow on should not replay last week's mail.
     */
    processBacklogOnStart: boolean;
    /**
     * Whether each run this trigger starts brings in the AI monitor, which reviews
     * the run once it ends and writes down what in the flow it would change. Off
     * by default: each review is another model call.
     */
    monitor: boolean;
}

/** Where a trigger reads its mail: the folders it ticks. */
export type MailScope = Pick<TriggerConfig, 'account' | 'folders'>;

type FolderChoice = Pick<TriggerConfig, 'folders'>;

/** Whether a trigger reads a folder, given by its path under the Inbox. Outlook's folder names ignore case. */
export const readsFolder = (choice: FolderChoice, path: string): boolean =>
    choice.folders.some((f) => f.toLowerCase() === path.toLowerCase());

/** The one folder a trigger reads, when it reads just one; null otherwise. */
export const soleFolder = (choice: FolderChoice): string | null =>
    choice.folders.length === 1 ? (choice.folders[0] ?? null) : null;

/** The folders a trigger reads, in a few words: `Inbox`, `Invoices` or `3 folders`. */
export function folderLabel(choice: FolderChoice): string {
    const {folders} = choice;
    if (folders.length === 0) return 'no folder';
    return folders.length === 1 ? folders[0] || 'Inbox' : `${folders.length} folders`;
}

/**
 * A model and its level, as a node lists one. A step runs on the first one that
 * is on, and goes to the next one on in turn when the one before is at its usage
 * limit, or its agent cannot be reached, and nothing that changes things has run yet.
 */
export interface ModelChoice {
    model: string;
    /** One of the levels the model takes, as Claude Code or agy lists them. Empty uses the model's default. */
    effort: string;
    /** Off, the step passes it over, and it keeps its place for when it is turned back on. */
    enabled: boolean;
}

/** The models a step tries, in the order it tries them. A node always has at least one. */
export const modelsInTurn = (models: ModelChoice[]): ModelChoice[] => models.filter((m) => m.enabled);

/**
 * Every model a step tries, in turn: the node's own that are on, then Settings'
 * fallbacks that are on, unless the node waits for its own. A model already
 * tried is not tried again, at another level either: it is the same quota.
 */
export function stepModels(
    node: { models: ModelChoice[]; useFallbacks: boolean },
    fallbacks: readonly ModelChoice[],
): ModelChoice[] {
    const out: ModelChoice[] = [];
    for (const choice of [...modelsInTurn(node.models), ...(node.useFallbacks ? modelsInTurn([...fallbacks]) : [])]) {
        if (!out.some((tried) => tried.model === choice.model)) out.push(choice);
    }
    return out;
}

export interface CategorizerConfig {
    categories: Category[];
    /** The models the step runs on: the first one on, then each one on after it while the one before cannot take it. */
    models: ModelChoice[];
    /** Whether it goes on to Settings' fallback models after its own, rather than wait for its own to lift. */
    useFallbacks: boolean;
    /** Fetch the full body before classifying. Off = subject and preview only. */
    includeBody: boolean;
    bodyMaxChars: number;
}

/** The test a Switch's rule makes: whether `field` holds `equals`. */
export interface RuleTest {
    /** A slot an earlier node filled and the path into it: `quote.reply`, `placement.answering.kind`. */
    field: string;
    /** The value that makes the rule match, as text: `offer`, `true`, `3`. */
    equals: string;
}

/** One of a Switch's ways out: a port of its own, as a Categorizer's category is. */
export interface SwitchRoute {
    id: string;
    label: string;
}

/** One row of a Switch's table: when its field holds its value, the email leaves by `route`. */
export interface SwitchRule extends RuleTest {
    /** The id of the route it leaves by. */
    route: string;
}

/**
 * Sends the email down one of its routes with no model: the first rule whose
 * field holds its value decides, and the email leaves by Otherwise when none does.
 */
export interface SwitchConfig {
    routes: SwitchRoute[];
    /** Read top to bottom; the first whose field holds its value decides. */
    rules: SwitchRule[];
    /**
     * The slot later nodes read which route it took, and why, by: filled on every
     * port, so a step where its routes meet again can count on it. Empty fills nothing.
     */
    output: string;
}

export interface ExtractorConfig {
    /** The slot later nodes read the result by, e.g. "order". */
    output: string;
    /**
     * The workspace schema the result has to match to leave by Valid, named as
     * {"$ref": "#/schemas/<name>"}: a node never keeps one of its own. Empty until
     * one is picked.
     */
    schema: JsonSchema;
    /** What to extract and from where, beyond what the schema's descriptions say. */
    instruction: string;
    /** Skills ticked as a Processor ticks them: how to read this kind of email. */
    skills: string[];
    /** Slots an earlier node filled, put into the prompt as JSON after the email. */
    inputs: string[];
    /** The models the step runs on: the first one on, then each one on after it while the one before cannot take it. */
    models: ModelChoice[];
    /** Whether it goes on to Settings' fallback models after its own, rather than wait for its own to lift. */
    useFallbacks: boolean;
    /** Let it save the attachments and read them, not just the body. */
    includeAttachments: boolean;
    /** Tools from the workspace's MCP servers, spelled as a Processor's are. Meant for lookups only. */
    mcpTools: string[];
}

export interface ProcessorConfig {
    /** Ticked skills, by name, from the workspace's library. */
    skills: string[];
    /** Free-text instruction prepended to the email context. */
    instruction: string;
    /**
     * Whether Claude gets the email's content: its body in the prompt, `read_email`,
     * and its attachments. Off, the node works from `inputs` alone.
     */
    readEmail: boolean;
    /** Slots an earlier node filled, put into the prompt as JSON. */
    inputs: string[];
    /**
     * The slot later nodes read this node's result by, filled when it leaves by
     * Done. Empty fills nothing: the node reports how it went and hands on no data.
     */
    output: string;
    /**
     * The workspace schema that result has to match, named as an Extractor's is.
     * Unused, and empty, while `output` is empty.
     */
    schema: JsonSchema;
    /** The models the step runs on: the first one on, then each one on after it while the one before cannot take it. */
    models: ModelChoice[];
    /** Whether it goes on to Settings' fallback models after its own, rather than wait for its own to lift. */
    useFallbacks: boolean;
    /** Adds `save_attachment` to the run-scoped MCP server, while the node reads the email. */
    allowSaveAttachments: boolean;
    /**
     * Folders from Settings → Folders, by name, that the run's file tools reach
     * besides its run folder, each read or also written in, up to what Settings
     * allows there. With none, the run reads its run folder alone and writes only
     * through `save_file`.
     */
    folders: FolderGrant[];
    /** Bash, which is held to no folder: it reaches whatever this computer's user can. */
    allowShell: boolean;
    /**
     * Read, Write and Edit anywhere on the machine, as a Processor's file-system
     * box gave them before folders were picked in Settings. The run still gets
     * them; the node is flagged until it is unticked, which is for good. Absent
     * when off, so a flow file carries it only while there is something to say.
     */
    filesAnywhere?: true;
    /**
     * Tools from the workspace's MCP servers, in the SDK's own spelling:
     * `mcp__<server>` for every tool a server has, `mcp__<server>__<tool>` for one.
     * A server none of them names is not started for the run.
     */
    mcpTools: string[];
    /**
     * Tools this node had ticked in a flow from before Processors lost them, each
     * now another node's work. The run does not get them; the node is flagged on
     * the canvas until each is unticked, once that node is in place. Absent when
     * there are none, so a flow file carries it only while there is something to say.
     */
    retiredTools?: RetiredTool[];
}

/** What the inspector and the canvas call a Processor's `filesAnywhere`. */
export const FILES_ANYWHERE_LABEL = 'Read and write files anywhere';

/** A folder a node ticks, by the name Settings → Folders gives it, and how far its run may go there. */
export interface FolderGrant {
    folder: string;
    access: FolderAccess;
}

/** A tool a Processor once had and no longer does, the node that does its work now, and the box it had. */
export type RetiredTool = 'draft_reply' | 'move_email';
export const RETIRED_TOOLS: Record<RetiredTool, { label: string; node: string; key: string }> = {
    draft_reply: {label: 'Leave a reply as an unsent draft', node: 'Create email', key: 'allowDraftReply'},
    move_email: {label: 'Move the email to another folder', node: 'Move email', key: 'allowMoveEmail'},
};

/**
 * One argument a Tool node gives its tool: `field` names what an earlier node
 * filled, or `value` is the same on every run. With neither, it is still to be filled.
 */
export interface ToolArgument {
    /** As the tool names it. */
    name: string;
    /**
     * A slot, or a path into one: `carrier_notice`, `order.row`. Given whole and
     * unchanged, a list or a group of fields too. Empty for a fixed value.
     */
    field: string;
    /** The fixed value, of whatever type the tool takes. Absent when `field` fills it. */
    value?: unknown;
}

/**
 * Calls one tool of one of the workspace's MCP servers, once, with no model:
 * the arguments are the ones named here and nothing words them on the way.
 */
export interface ToolConfig {
    /** The tool, spelled as a Processor's ticks are: `mcp__<server>__<tool>`. Empty until one is picked. */
    tool: string;
    args: ToolArgument[];
    /**
     * The arguments the tool cannot be called without, as it last said, for the
     * canvas to flag one left empty: the canvas starts no server to ask. A run
     * asks the tool itself.
     */
    requires: string[];
    /**
     * The slot later nodes read the tool's result by, filled on Done. Empty fills
     * nothing, and the result may then be any text.
     */
    output: string;
    /** The workspace schema the result has to match, named as an Extractor's is. Unused while `output` is empty. */
    schema: JsonSchema;
    /**
     * A field of the result, such as `why`, whose text is what the step says it
     * did, in the runs panel. Empty says only that the tool answered.
     */
    summary: string;
}

/** What a Create email drafts: a reply to the email, or a new email of its own. */
export type EmailMode = 'reply' | 'new';
const EMAIL_MODES: EmailMode[] = ['reply', 'new'];

/** One of a template's `{{NAME}}` placeholders, and the field an earlier node filled that fills it. */
export interface Placeholder {
    /** As the template writes it, without its braces: `TOTAL`. */
    name: string;
    /** A slot and the path into it, as a Switch's rule names one: `quote.total`. */
    field: string;
}

/**
 * Drafts an email from a template email, with no model: a reply to the email,
 * or a new one. Whether an email gets one, and which, is decided before it, by
 * the path that reaches it; and it never drafts the same one twice.
 */
export interface CreateEmailConfig {
    mode: EmailMode;
    /**
     * The Outlook account it drafts from, whose Templates folder holds the
     * template and whose Drafts the draft waits in. Empty for the account the
     * email came to.
     */
    account: string;
    /** The subject of a template email in the drafting account's Templates folder. */
    template: string;
    /** The template's [[SECTION]] to draft. Empty for a template with none. */
    section: string;
    /** An Outlook signature by name, put in the template's {{SIGNATURE}} or below its text. Empty for none. */
    signature: string;
    /** The template's placeholders, each filled from a field an earlier node filled. */
    placeholders: Placeholder[];
    /** A reply's: answer everyone on the email rather than only its sender. */
    replyAll: boolean;
    /**
     * A new email's recipients and subject. Addresses are separated by `;` or
     * `,`, and any of the three can name a field in braces, `{{shipment.agent_email}}`,
     * which the run fills in.
     */
    to: string;
    cc: string;
    subject: string;
    /** The slot later nodes read what happened by: filled whether it drafted or found a draft already made. */
    output: string;
}

/**
 * Sends drafts a Create email made earlier in the same run, picked by the draft
 * slots it names, with no model. Off by default, a test run never sends, and it
 * never sends a draft an earlier run made.
 */
export interface SendConfig {
    /** Create emails' output slots, by name: the drafts in them are the ones it sends. */
    drafts: string[];
    /**
     * Off by default: it sends nothing and leaves by Held, saying who each draft
     * would have gone to, while the drafts wait in Outlook for a person.
     */
    sending: boolean;
    /** The slot later nodes read what it sent, held back and could not send by: filled whichever way it leaves. */
    output: string;
}

/**
 * Files the email into a folder in its mailbox, creating the folder if it does
 * not exist, with no model. The folder's path can name a field an earlier node
 * filled, in braces, such as `Inbox\Processed\{{order.client}}`.
 */
export interface MoveEmailConfig {
    /**
     * The folder to file the email into, as a path from the top of the email's
     * mailbox: `Inbox\Processed` for a folder in the Inbox, `Processed` for one
     * beside it, `Deleted Items\2026` under a well-known folder. May name a field
     * in braces, `{{order.client}}`, which the run writes in.
     */
    path: string;
    /**
     * The slot later nodes read where the email went by, filled on Moved and
     * Error. Empty fills nothing.
     */
    output: string;
}

/** Ends a path and records how the email came out. It does nothing to the email: the steps before it do. */
export interface TerminalConfig {
    disposition: Disposition;
}

// ── Sub-flows ────────────────────────────────────────────────────────────
// A flow that starts at an Input rather than a trigger is a sub-flow: another
// flow runs it, inside its own run, through a Sub-flow node. It sees the email
// and the slots its Input takes, and hands back only what the Return it ends at
// names; the Sub-flow node leaves by the port of that Return.

/** One slot a sub-flow takes besides the email, as its Input lists it. */
export interface SubflowInputSlot {
    /** The slot the sub-flow's nodes read it by. */
    name: string;
    /** The workspace schema it holds, named as an Extractor's is. Empty until one is picked. */
    schema: JsonSchema;
    description: string;
}

/** Starts a sub-flow: what it takes from the flow that runs it, besides the email. */
export interface InputConfig {
    inputs: SubflowInputSlot[];
}

/** Ends a sub-flow. Its node's name is the port the Sub-flow node leaves by in the flow that ran it. */
export interface ReturnConfig {
    /** Slots filled in the sub-flow that it hands back. */
    slots: string[];
}

/** Which slot of the running flow fills one of the sub-flow's inputs. */
export interface InputMapping {
    /** The input, as the sub-flow's Input names it. */
    name: string;
    /** A slot held where the Sub-flow node is. */
    from: string;
}

/**
 * One of a sub-flow's Returns, as the Sub-flow node running it last read it:
 * the port it leaves by, and the slots that port hands back. Kept on the node, so
 * its ports, and the wires from them, are the node's own and need no other flow
 * to be read; the app brings it up to date whenever the sub-flow is saved.
 */
export interface SubflowOutcome {
    /** The Return node's id in the sub-flow. */
    id: string;
    label: string;
    slots: Slot[];
    /** The sub-flow has no such Return any more, but a wire still leaves its port. */
    missing?: true;
}

/** Runs a sub-flow on the email, and goes on by the port of the Return it ends at. */
export interface SubflowConfig {
    /** The sub-flow's id. Empty until one is picked. */
    flow: string;
    /** Each of its inputs, and the slot here that fills it. */
    inputs: InputMapping[];
    /** The slot the Return's slots come back in, as fields of it. Empty hands nothing back. */
    output: string;
    outcomes: SubflowOutcome[];
}

export type NodeConfig =
    | ({ kind: 'trigger.outlook' } & TriggerConfig)
    | ({ kind: 'categorizer' } & CategorizerConfig)
    | ({ kind: 'switch' } & SwitchConfig)
    | ({ kind: 'extractor' } & ExtractorConfig)
    | ({ kind: 'processor' } & ProcessorConfig)
    | ({ kind: 'tool' } & ToolConfig)
    | ({ kind: 'create-email' } & CreateEmailConfig)
    | ({ kind: 'send' } & SendConfig)
    | ({ kind: 'move-email' } & MoveEmailConfig)
    | ({ kind: 'subflow' } & SubflowConfig)
    | ({ kind: 'subflow.input' } & InputConfig)
    | ({ kind: 'subflow.return' } & ReturnConfig)
    | ({ kind: 'terminal' } & TerminalConfig);

export interface FlowNode {
    id: string;
    kind: NodeKind;
    name: string;
    position: { x: number; y: number };
    config: NodeConfig;
}

export interface FlowEdge {
    id: string;
    source: string;
    /** Which output port the edge leaves from — this is what the engine follows. */
    sourceHandle: string;
    target: string;
}

export interface Flow {
    id: string;
    name: string;
    nodes: FlowNode[];
    edges: FlowEdge[];
    updatedAt: string;
}

// ── Ports ────────────────────────────────────────────────────────────────
// Derived from config rather than stored, so no edge can outlive its port.

export type PortTone = 'flow' | 'match' | 'fallback' | 'error';

export interface Port {
    id: string;
    label: string;
    tone: PortTone;
}

export const UNMATCHED_PORT = 'unmatched';

/** A Switch's port for an email no rule matched. */
const OTHERWISE_PORT = 'otherwise';

/** The port a Switch's route leaves by. */
const routePort = (routeId: string): string => `route:${routeId}`;

/** A Create email's ports: drafted on this run, and drafted by an earlier one. */
export const DRAFTED_PORT = 'drafted';
export const SKIPPED_PORT = 'skipped';

/** A Send's ports: it sent this run's drafts, or held them back. */
export const SENT_PORT = 'sent';
export const HELD_PORT = 'held';

/** A Move email's port when Outlook filed the email. */
export const MOVED_PORT = 'moved';

/** A Sub-flow node's port for the sub-flow's Return `returnId`. */
const RETURN_PORT = 'return:';
export const returnPort = (returnId: string): string => `${RETURN_PORT}${returnId}`;

/** The Return a Sub-flow node's port stands for, or null for its Error port. */
const returnOf = (port: string): string | null =>
    port.startsWith(RETURN_PORT) ? port.slice(RETURN_PORT.length) : null;

/** An Input's one port. */
export const START_PORT = 'out';

export function outputPorts(node: FlowNode): Port[] {
    switch (node.config.kind) {
        case 'trigger.outlook':
            return [{id: 'out', label: 'On email', tone: 'flow'}];
        case 'categorizer':
            return [
                ...node.config.categories.map(
                    (c): Port => ({id: `cat:${c.id}`, label: c.label || c.id, tone: 'match'}),
                ),
                {id: UNMATCHED_PORT, label: 'Unmatched', tone: 'fallback'},
            ];
        case 'switch':
            return [
                ...node.config.routes.map(
                    (r): Port => ({id: routePort(r.id), label: routeLabel(r), tone: 'match'}),
                ),
                {id: OTHERWISE_PORT, label: OTHERWISE_LABEL, tone: 'fallback'},
            ];
        case 'extractor':
            return [
                {id: 'valid', label: 'Valid', tone: 'flow'},
                {id: 'invalid', label: 'Incomplete', tone: 'fallback'},
                {id: 'error', label: 'Error', tone: 'error'},
            ];
        case 'processor':
            return [
                {id: 'done', label: 'Done', tone: 'flow'},
                {id: 'review', label: 'Needs review', tone: 'fallback'},
                {id: 'error', label: 'Error', tone: 'error'},
            ];
        case 'tool':
            return [
                {id: 'done', label: 'Done', tone: 'flow'},
                {id: 'error', label: 'Error', tone: 'error'},
            ];
        case 'create-email':
            return [
                {id: DRAFTED_PORT, label: 'Drafted', tone: 'flow'},
                {id: SKIPPED_PORT, label: 'Already drafted', tone: 'fallback'},
                {id: 'error', label: 'Error', tone: 'error'},
            ];
        case 'send':
            return [
                {id: SENT_PORT, label: 'Sent', tone: 'flow'},
                {id: HELD_PORT, label: 'Held', tone: 'fallback'},
                {id: 'error', label: 'Error', tone: 'error'},
            ];
        case 'move-email':
            return [
                {id: MOVED_PORT, label: 'Moved', tone: 'flow'},
                {id: 'error', label: 'Error', tone: 'error'},
            ];
        case 'subflow':
            return [
                ...node.config.outcomes.map(
                    (o): Port => ({
                        id: returnPort(o.id),
                        label: o.label || o.id,
                        tone: o.missing ? 'fallback' : 'match'
                    }),
                ),
                {id: 'error', label: 'Error', tone: 'error'},
            ];
        case 'subflow.input':
            return [{id: START_PORT, label: 'Start', tone: 'flow'}];
        case 'subflow.return':
        case 'terminal':
            return [];
    }
}

/** Whether a wire can lead into a node of `kind`: everything but where a run starts. */
export function hasInput(kind: NodeKind): boolean {
    return kind !== 'trigger.outlook' && kind !== 'subflow.input';
}

// ── Data on the wire ─────────────────────────────────────────────────────
// A run carries named slots. A node adds slots and never takes one away, so the
// email is still there for any later step that replies to it or files it.

export type JsonSchema = Record<string, unknown>;

export type SlotType = { kind: 'email' } | { kind: 'json'; schema: JsonSchema };

export interface Slot {
    name: string;
    type: SlotType;
}

/** Every run starts holding this one slot, put there by its trigger. */
export const EMAIL_SLOT: Slot = {name: 'email', type: {kind: 'email'}};

/** A slot name a prompt, a template or a person can write without quoting it. */
export const SLOT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ── Named schemas ────────────────────────────────────────────────────────
// Every schema is the workspace's: a file in its `schemas` folder, named once.
// A node's schema in any of its flows only ever stands for one, as
// {"$ref": "#/schemas/<name>"}. So can any field inside a schema, which lets one
// named schema be built out of others. A run fills every reference in before
// the schema is used, so nothing downstream ever sees one.

export type Schemas = Record<string, JsonSchema>;

const SCHEMA_REF = '#/schemas/';

/** A reference to the workspace's schema `name`, as a node or a field holds it. */
export const schemaRef = (name: string): JsonSchema => ({$ref: `${SCHEMA_REF}${name}`});

/** The named schema `schema` stands for, or null when it is not a reference. */
export function refName(schema: unknown): string | null {
    if (!isObject(schema) || typeof schema.$ref !== 'string') return null;
    return schema.$ref.startsWith(SCHEMA_REF) ? schema.$ref.slice(SCHEMA_REF.length) : null;
}

/** `schema` with each reference in it, at any depth, replaced by what `swap` makes of it. */
function mapRefs(schema: unknown, swap: (name: string, ref: Json) => unknown): unknown {
    if (Array.isArray(schema)) return schema.map((item) => mapRefs(item, swap));
    if (!isObject(schema)) return schema;
    const name = refName(schema);
    if (name !== null) return swap(name, schema);
    return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, mapRefs(value, swap)]));
}

/** The named schemas `schema` refers to itself, each once — not the ones those refer to in turn. */
export function schemaRefs(schema: unknown): string[] {
    const names = new Set<string>();
    mapRefs(schema, (name, ref) => {
        names.add(name);
        return ref;
    });
    return [...names];
}

/** The named schema in place of its reference. A key beside `$ref`, such as a field's own description, wins. */
function fillRef(named: JsonSchema, ref: Json): Json {
    const {$ref: _, ...beside} = ref;
    return {...named, ...beside};
}

/** `schema` with every reference in it filled in from `schemas`. Throws, saying why, when one cannot be. */
function resolveSchema(schemas: Schemas, schema: JsonSchema): JsonSchema {
    const fill = (value: unknown, through: string[]): unknown =>
        mapRefs(value, (name, ref) => {
            const named = Object.hasOwn(schemas, name) ? schemas[name] : undefined;
            if (!named) throw new Error(`the workspace has no schema "${name}"`);
            if (through.includes(name)) throw new Error(`"${name}" contains itself (${[...through, name].join(' → ')})`);
            return fillRef(fill(named, [...through, name]) as JsonSchema, ref);
        });
    return fill(schema, []) as JsonSchema;
}

/** Why `schema` cannot be filled in from `schemas`, or null when it can. */
function schemaProblem(schemas: Schemas, schema: JsonSchema): string | null {
    try {
        resolveSchema(schemas, schema);
        return null;
    } catch (e) {
        return errorMessage(e);
    }
}

/** Whether `schema` uses the named schema `name`, directly or through another named schema. */
function usesSchema(schemas: Schemas, schema: JsonSchema, name: string): boolean {
    const seen = new Set<string>();
    const walk = (value: unknown): boolean => {
        let found = false;
        mapRefs(value, (ref, holder) => {
            if (found || seen.has(ref)) return holder;
            seen.add(ref);
            found = ref === name || (Object.hasOwn(schemas, ref) && walk(schemas[ref]));
            return holder;
        });
        return found;
    };
    return walk(schema);
}

/** The schema a node's result has to match, for the kinds that hand one on; undefined for the rest. */
export function nodeSchema(node: FlowNode): JsonSchema | undefined {
    const config = node.config;
    if (config.kind === 'extractor') return config.schema;
    // With no output slot these fill nothing, so their schema is never used.
    if ((config.kind === 'processor' || config.kind === 'tool') && config.output) return config.schema;
    return undefined;
}

/**
 * Every schema a node names for itself: its result's, or each of an Input's
 * inputs'. Not a Sub-flow node's, which only mirror what its sub-flow names.
 */
function namedSchemas(node: FlowNode): JsonSchema[] {
    if (node.config.kind === 'subflow.input') return node.config.inputs.map((input) => input.schema);
    const schema = nodeSchema(node);
    return schema === undefined ? [] : [schema];
}

/**
 * `node` with its schemas put through `edit`, for the kinds that hold any: a
 * result's, an Input's inputs', and the slots a Sub-flow node's ports hand back.
 */
function editNodeSchema(node: FlowNode, edit: (schema: JsonSchema) => JsonSchema): FlowNode {
    const config = node.config;
    switch (config.kind) {
        case 'extractor':
        case 'processor':
        case 'tool':
            return {...node, config: {...config, schema: edit(config.schema)}};
        case 'subflow.input':
            return {
                ...node,
                config: {...config, inputs: config.inputs.map((input) => ({...input, schema: edit(input.schema)}))},
            };
        case 'subflow':
            return {
                ...node,
                config: {
                    ...config,
                    outcomes: config.outcomes.map((outcome) => ({
                        ...outcome,
                        slots: outcome.slots.map((slot) =>
                            slot.type.kind === 'json' ? {
                                ...slot,
                                type: {kind: 'json', schema: edit(slot.type.schema)}
                            } : slot,
                        ),
                    })),
                },
            };
        default:
            return node;
    }
}

/**
 * What keeps a node's schema from being used, said as a sentence, or null when
 * nothing does. A node that hands a result on names one of the workspace's
 * schemas; one that names none cannot run.
 */
export function nodeSchemaIssue(schemas: Schemas, node: FlowNode): string | null {
    const schema = nodeSchema(node);
    if (schema === undefined) return null;
    if (refName(schema) === null) {
        return `${node.name} has no schema yet: pick one of the workspace's, or make one with New….`;
    }
    const problem = schemaProblem(schemas, schema);
    return problem && `${node.name}'s schema cannot be used: ${problem}.`;
}

/** `node` with every reference in its schema filled in, as a run needs it. Throws, saying why, when one cannot be. */
export function resolveNode(schemas: Schemas, node: FlowNode): FlowNode {
    if (nodeSchema(node) === undefined) return node;
    return editNodeSchema(node, (schema) => resolveSchema(schemas, schema));
}

/** The nodes of `flow` whose schema uses `name`, directly or through another named schema. */
export function schemaUsers(flow: Flow, schemas: Schemas, name: string): FlowNode[] {
    return flow.nodes.filter((node) => namedSchemas(node).some((schema) => usesSchema(schemas, schema, name)));
}

/**
 * Who names the schema `name` itself, each said as a sentence lists it: every
 * node naming it, as “<flow>” (<node>), then every other named schema built from
 * it. Deleting one is refused while this holds anything.
 */
export function schemaHolders(flows: Flow[], schemas: Schemas, name: string): string[] {
    const nodes = flows.flatMap((flow) =>
        flow.nodes
            .filter((node) =>
                'schema' in node.config
                    ? refName(node.config.schema) === name
                    : namedSchemas(node).some((schema) => refName(schema) === name),
            )
            .map((node) => `“${flow.name}” (${node.name})`),
    );
    const holders = Object.entries(schemas)
        .filter(([other, schema]) => other !== name && schemaRefs(schema).includes(name))
        .map(([other]) => `the schema ${other}`);
    return [...nodes, ...holders];
}

/** `schema` with every reference to `from` pointing at `to` instead: a rename, followed. */
export function repointSchema(schema: JsonSchema, from: string, to: string): JsonSchema {
    return mapRefs(schema, (name, ref) => (name === from ? {...ref, $ref: `${SCHEMA_REF}${to}`} : ref)) as JsonSchema;
}

/** `flow` with each node's schema put through `edit`, which is how a rename reaches the flows. */
export function editSchemas(flow: Flow, edit: (schema: JsonSchema) => JsonSchema): Flow {
    return {...flow, nodes: flow.nodes.map((node) => editNodeSchema(node, edit))};
}

/**
 * A slot's type as the canvas and inspector name it: a named schema's name, or
 * "No schema yet" for a node that has picked none.
 */
export function slotTypeLabel(type: SlotType): string {
    if (type.kind === 'email') return 'Email';
    // A shape of the app's own, such as a Create email's, is named by its title.
    const title = typeof type.schema.title === 'string' ? type.schema.title : null;
    return refName(type.schema) ?? title ?? 'No schema yet';
}

/** A schema this module cannot follow into, and so cannot say what it requires. */
const opaque = (schema: unknown): boolean =>
    !isObject(schema) || ['$ref', 'allOf', 'anyOf', 'oneOf'].some((key) => key in schema);

/**
 * Whether `data` falls short of `schema` without the field at `path`, e.g.
 * "items.0.sku": the object that would hold it is in `data`, and its
 * schema lists the field in `required`. A field under an object `data` left out
 * is not needed, and one the schema cannot be followed to counts as needed.
 */
export function needsField(schema: JsonSchema, data: unknown, path: string): boolean {
    const steps = path.split(/[.[\]]+/).filter(Boolean);
    const field = steps.pop();
    if (field === undefined) return true;
    let shape: unknown = schema;
    let holder: unknown = data;
    for (const step of steps) {
        if (opaque(shape)) return true;
        const at = shape as Json;
        if (Array.isArray(holder)) {
            shape = at.items;
            holder = holder[Number(step)];
        } else if (isObject(holder)) {
            const properties = isObject(at.properties) ? at.properties : {};
            shape = Object.hasOwn(properties, step) ? properties[step] : at.additionalProperties;
            holder = holder[step];
        } else {
            return false;
        }
    }
    // An array's items are never in `required`: how many it needs is `minItems`,
    // which the schema check sees for itself.
    if (!isObject(holder)) return false;
    if (opaque(shape)) return true;
    const required = (shape as Json).required;
    return Array.isArray(required) && required.includes(field);
}

/** Slots a node adds to the run when it leaves by `port`. */
export function provides(node: FlowNode, port: string): Slot[] {
    switch (node.config.kind) {
        case 'trigger.outlook':
            return [EMAIL_SLOT];
        case 'extractor':
            // Only Valid promises the data: Incomplete may have left fields out.
            return port === 'valid'
                ? [{name: node.config.output, type: {kind: 'json', schema: node.config.schema}}]
                : [];
        case 'processor':
        case 'tool':
            // Needs review may stop short of the result, and an Error has none, so only Done promises it.
            return port === 'done' && node.config.output
                ? [{name: node.config.output, type: {kind: 'json', schema: node.config.schema}}]
                : [];
        case 'switch':
            // Every way out, Otherwise too: where its routes meet again, the slot is there.
            return node.config.output
                ? [{name: node.config.output, type: {kind: 'json', schema: switchSchema(node.config)}}]
                : [];
        case 'create-email':
            // Whether it drafted or found its draft already made, the nodes after it learn which.
            return port === DRAFTED_PORT || port === SKIPPED_PORT
                ? [{name: node.config.output, type: {kind: 'json', schema: DRAFT_SCHEMA}}]
                : [];
        case 'send':
            // Every way out, Error too: a send that went partly wrong says which went.
            return [{name: node.config.output, type: {kind: 'json', schema: SEND_SCHEMA}}];
        case 'move-email':
            // Every way out when an output slot is named, so nodes after it can read whether it moved.
            return node.config.output
                ? [{name: node.config.output, type: {kind: 'json', schema: MOVE_EMAIL_SCHEMA}}]
                : [];
        case 'subflow.input':
            return [EMAIL_SLOT, ...inputSlots(node.config)];
        case 'subflow': {
            // Only a Return hands anything back: the Error port means the sub-flow got nowhere.
            const returned = returnOf(port);
            const outcome = node.config.outcomes.find((o) => o.id === returned);
            return outcome && node.config.output
                ? [{name: node.config.output, type: {kind: 'json', schema: returnedSchema(outcome)}}]
                : [];
        }
        default:
            return [];
    }
}

/** The slots a sub-flow's Input puts into its run, beside the email: each one a slot can be called. */
export function inputSlots(config: InputConfig): Slot[] {
    return config.inputs
        .filter((input) => SLOT_NAME.test(input.name) && input.name !== EMAIL_SLOT.name)
        .map((input) => ({name: input.name, type: {kind: 'json', schema: input.schema}}));
}

/**
 * The shape of what a Sub-flow node's port hands back: a field for each slot the
 * Return names, holding that slot's own shape. One title for every Return, so
 * two Returns handing back the same slots fill the same type, and still do where
 * their ports' wires meet again.
 */
function returnedSchema(outcome: Pick<SubflowOutcome, 'slots'>): JsonSchema {
    return {
        type: 'object',
        title: 'Returned',
        properties: Object.fromEntries(
            outcome.slots.map((slot) => [slot.name, slot.type.kind === 'json' ? slot.type.schema : {}]),
        ),
        required: outcome.slots.map((slot) => slot.name),
    };
}

/** Slots a node cannot run without. */
export function requires(node: FlowNode): string[] {
    switch (node.config.kind) {
        case 'trigger.outlook':
            return [];
        case 'extractor':
            return [EMAIL_SLOT.name, ...node.config.inputs];
        case 'processor':
            return [...(node.config.readEmail ? [EMAIL_SLOT.name] : []), ...node.config.inputs];
        case 'tool':
            // Its arguments are all it reads: the tool is given nothing of the email they do not name.
            return fieldSlots(node.config.args.map((arg) => arg.field));
        case 'create-email':
            return [EMAIL_SLOT.name, ...fieldSlots(createEmailFields(node.config))];
        case 'switch':
            // Its rules are all it reads: the email goes on past it untouched.
            return fieldSlots(node.config.rules.map((rule) => rule.field));
        case 'send':
            // The email for its mailbox, which the drafts sit in.
            return [EMAIL_SLOT.name, ...node.config.drafts];
        case 'move-email':
            return [EMAIL_SLOT.name, ...fieldSlots(moveEmailFields(node.config))];
        case 'categorizer':
            return [EMAIL_SLOT.name];
        case 'subflow':
            // The email goes in whatever it maps, as every sub-flow's Input hands it on.
            return [EMAIL_SLOT.name, ...new Set(node.config.inputs.map((m) => m.from).filter(Boolean))];
        case 'subflow.return':
            // Handed back, so filled on every path to it.
            return node.config.slots;
        case 'subflow.input':
        case 'terminal':
            return [];
    }
}

// ── Drafts ───────────────────────────────────────────────────────────────

/** What a Create email fills its output slot with. */
export interface DraftOutcome {
    drafted: boolean;
    section: string;
    to: string;
    /** The account the draft is in, which a Send sends it from. Empty when it drafted none. */
    account: string;
    draftEntryId: string;
    why: string;
}

/** The shape of a Create email's output slot: the app's own, not one of the workspace's. */
const DRAFT_SCHEMA: JsonSchema = {
    type: 'object',
    title: 'Draft',
    properties: {
        drafted: {
            type: 'boolean',
            description: 'True when this run drafted it; false when an earlier run already had.'
        },
        section: {
            type: 'string',
            description: 'The template section this run’s draft used. Empty for a template with none, and when it drafted none.',
        },
        to: {
            type: 'string',
            description: 'Who this run’s draft is addressed to, as Outlook gave it. Empty when it drafted none.'
        },
        account: {
            type: 'string',
            description: 'The Outlook account the draft is in and is sent from. Empty when it drafted none.',
        },
        draftEntryId: {
            type: 'string',
            description: 'This run’s draft’s Outlook id. Empty when it drafted none, or when Outlook could not tell the draft apart.',
        },
        why: {type: 'string', description: 'What it drafted, or why it drafted nothing.'},
    },
    required: ['drafted', 'section', 'to', 'account', 'draftEntryId', 'why'],
};

/** Whether a slot holds a Create email's draft, as a Send reads one. */
const isDraftType = (type: SlotType | undefined): boolean =>
    type?.kind === 'json' && JSON.stringify(type.schema) === JSON.stringify(DRAFT_SCHEMA);

/** The slots reaching a node that hold a Create email's draft: what a Send can tick. */
export const draftSlots = (held: Available | undefined): string[] =>
    [...(held ?? new Map<string, SlotType>())].filter(([, type]) => isDraftType(type)).map(([name]) => name);

// ── Sending ──────────────────────────────────────────────────────────────

/** One draft a Send could not send, and why. */
export interface SendFailure {
    to: string;
    why: string;
}

/** What a Send fills its output slot with. Each draft is named by who it is to. */
export interface SendOutcome {
    sent: string[];
    held: string[];
    failed: SendFailure[];
    why: string;
}

/** The shape of a Send's output slot: the app's own. */
const SEND_SCHEMA: JsonSchema = {
    type: 'object',
    title: 'Sending',
    properties: {
        sent: {
            type: 'array',
            items: {type: 'string'},
            description: 'Who each draft this run sent was to.',
        },
        held: {
            type: 'array',
            items: {type: 'string'},
            description: 'Who each draft it held back was to: sending is off, or this is a test run. They wait in Drafts.',
        },
        failed: {
            type: 'array',
            items: {
                type: 'object',
                properties: {to: {type: 'string'}, why: {type: 'string'}},
                required: ['to', 'why'],
            },
            description: 'Each draft it could not send, who it was to, and why.',
        },
        why: {type: 'string', description: 'What it sent, or why it sent nothing.'},
    },
    required: ['sent', 'held', 'failed', 'why'],
};

/**
 * Why a Send cannot run whatever reaches it, said as sentences: what the
 * canvas flags and a run stops on, before Outlook is asked for anything.
 */
export function sendProblems(node: FlowNode, config: SendConfig): string[] {
    if (config.drafts.length > 0) return [];
    return [`${node.name} sends nothing: tick the draft slots, each filled by a Create email, whose drafts it sends.`];
}

/** What is wrong with a Send, said as sentences, given the slots that reach it. */
function sendIssues(node: FlowNode, config: SendConfig, held: Available): string[] {
    const issues = sendProblems(node, config);
    for (const slot of config.drafts) {
        const type = held.get(slot);
        // A slot not filled on every path is flagged as a read, once, by checkSlots.
        if (!type || isDraftType(type)) continue;
        issues.push(`${node.name} sends the draft in ${slot}, but ${slot} holds a ${slotTypeLabel(type)}, not a Create email’s draft.`);
    }
    return issues;
}

// ── Rules ────────────────────────────────────────────────────────────────
// A Switch decides with no model: its rules are a table over what earlier nodes
// filled, checked against their schemas on the canvas so a typo cannot pass for
// a rule that never matches.

/** What a Switch fills its output slot with. */
export interface SwitchOutcome {
    /** The route the email left by, by its label, or Otherwise. */
    route: string;
    why: string;
}

/** What a Switch's ways out are called, on its ports and in its output slot: each route's label, and Otherwise. */
const OTHERWISE_LABEL = 'Otherwise';
export const routeLabel = (route: SwitchRoute): string => route.label || route.id;

/**
 * The shape of a Switch's output slot: the app's own. Its route is one of the
 * Switch's, listed, so a later Switch's rule on it is checked as any choice is.
 */
function switchSchema(config: SwitchConfig): JsonSchema {
    return {
        type: 'object',
        title: 'Route',
        properties: {
            route: {
                type: 'string',
                enum: [...new Set([...config.routes.map(routeLabel), OTHERWISE_LABEL])],
                description: 'The route the email left by, by its label, or Otherwise when no rule matched.',
            },
            why: {type: 'string', description: 'The rule that decided, or that none did.'},
        },
        required: ['route', 'why'],
    };
}

/** The slot a rule's field reads, and the path inside it. */
function splitField(field: string): { slot: string; steps: string[] } {
    const [slot = '', ...steps] = field.trim().split('.');
    return {slot, steps};
}

/** The slots these fields read, each once. */
function fieldSlots(fields: string[]): string[] {
    const slots = fields.map((field) => splitField(field).slot).filter(Boolean);
    return [...new Set(slots)];
}

/** A value a rule can compare, as text; null for one it cannot — absent, a group, a list. */
function ruleText(value: unknown): string | null {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return null;
}

/** What `data` holds at `field`: a slot, then a path into it. */
function valueAt(data: Readonly<Record<string, unknown>>, field: string): unknown {
    const {slot, steps} = splitField(field);
    let at: unknown = Object.hasOwn(data, slot) ? data[slot] : undefined;
    for (const step of steps) {
        if (Array.isArray(at)) at = at[Number(step)];
        else if (isObject(at) && Object.hasOwn(at, step)) at = at[step];
        else return undefined;
    }
    return at;
}

/** What `data` holds at `field`, as text: null where it holds no one value — nothing, a group, a list. */
export const fieldText = (data: Readonly<Record<string, unknown>>, field: string): string | null =>
    ruleText(valueAt(data, field));

/** A field written into a new email's To, Cc or Subject, in braces: `{{quote.total}}`. */
const FIELD_REF = /\{\{([^{}]*)\}\}/g;

/** The fields `text` names in braces, as written. */
export const fieldRefs = (text: string): string[] => [...text.matchAll(FIELD_REF)].map((m) => (m[1] ?? '').trim());

/** Whether a field in braces names a slot and a field in it, as `quote.total` does. */
const namesField = (field: string): boolean => {
    const {slot, steps} = splitField(field);
    return SLOT_NAME.test(slot) && steps.length > 0 && steps.every(Boolean);
};

/**
 * `text` with each field in braces filled from `data`. Throws, naming the first,
 * when one holds no value, or with `trimmed` only blank space, which it trims.
 */
export function fillFields(text: string, data: Readonly<Record<string, unknown>>, trimmed = false): string {
    return text.replace(FIELD_REF, (_, raw: string) => {
        const field = raw.trim();
        const value = trimmed ? fieldText(data, field)?.trim() || null : fieldText(data, field);
        if (value === null) throw new Error(`${field} holds no value to write in`);
        return value;
    });
}

/** How a table of rules read the run's data: the first rule that matched and why, if one did, and one line per rule read. */
interface RuleMatch<R extends RuleTest> {
    matched: { rule: R; why: string } | null;
    /** One line per rule read, for the trace. */
    checked: string[];
}

/** Reads `rules` top to bottom against `data`, stopping at the first whose field holds its value. */
function matchRules<R extends RuleTest>(rules: R[], data: Readonly<Record<string, unknown>>): RuleMatch<R> {
    const checked: string[] = [];
    for (const [i, rule] of rules.entries()) {
        const held = ruleText(valueAt(data, rule.field));
        const matched = held !== null && held === rule.equals.trim();
        checked.push(
            `${i + 1}. ${rule.field} = "${rule.equals.trim()}"? ${held === null ? 'not there' : `it is "${held}"`}${matched ? ' — matched' : ''}`,
        );
        if (matched) return {matched: {rule, why: `rule ${i + 1}: ${rule.field} is "${held}"`}, checked};
    }
    return {matched: null, checked};
}

/** Why a table decided nothing. */
const noMatch = (rules: RuleTest[]): string => (rules.length > 0 ? 'no rule matched' : 'it has no rules');

/** A Switch's decision: the port it leaves by, the sentence that says why, and each rule's field as the run held it. */
export interface SwitchDecision {
    port: string;
    why: string;
    /** One line per rule read, for the trace. */
    checked: string[];
}

/** Which way `data` sends the email through a Switch. The first rule whose field holds its value decides. */
export function decideSwitch(config: SwitchConfig, data: Readonly<Record<string, unknown>>): SwitchDecision {
    const {matched, checked} = matchRules(config.rules, data);
    if (matched) return {port: routePort(matched.rule.route), why: matched.why, checked};
    return {port: OTHERWISE_PORT, why: noMatch(config.rules), checked};
}

/** Marks a schema this module cannot follow into, where any path may lead. */
const ANYTHING = Symbol('anything');

/** The schema of the field `steps` lead to in `schema`, ANYTHING where it cannot be followed, undefined where there is none. */
function fieldSchema(schema: unknown, steps: string[]): unknown {
    let at: unknown = schema;
    for (const step of steps) {
        if (opaque(at)) return ANYTHING;
        const shape = at as Json;
        if (shape.type === 'array' || 'items' in shape) {
            if (!/^\d+$/.test(step)) return undefined;
            at = shape.items;
            continue;
        }
        const properties = isObject(shape.properties) ? shape.properties : {};
        if (Object.hasOwn(properties, step)) at = properties[step];
        else if (isObject(shape.additionalProperties)) at = shape.additionalProperties;
        else return undefined;
    }
    return at;
}

/** The values a field can be compared with, when its schema lists them: an enum's, or a yes / no's. */
function fieldValues(field: unknown): string[] | null {
    if (!isObject(field)) return null;
    if (Array.isArray(field.enum)) return field.enum.map((v) => ruleText(v)).filter((v) => v !== null);
    if (field.type === 'boolean') return ['true', 'false'];
    return null;
}

/** A rule's field, followed into the schema of the slot it reads: why it cannot work, or its schema. */
function ruleField(
    schemas: Schemas,
    held: Available,
    field: string,
): { problem: string } | { schema: unknown } {
    const {slot, steps} = splitField(field);
    const type = held.get(slot);
    // A slot not filled on every path is flagged as a read, once, by checkSlots.
    if (!type) return {schema: ANYTHING};
    if (type.kind === 'email') return {problem: `the email itself has no fields to read: name a slot an earlier node filled`};
    if (steps.length === 0) return {problem: `${slot} is a whole ${slotTypeLabel(type)}: name a field in it, as ${slot}.<field>`};
    let resolved: JsonSchema;
    try {
        resolved = resolveSchema(schemas, type.schema);
    } catch {
        // The node that fills the slot is flagged for its schema already.
        return {schema: ANYTHING};
    }
    const schema = fieldSchema(resolved, steps);
    if (schema === undefined) return {problem: `${slotTypeLabel(type)} has no field ${steps.join('.')}`};
    return {schema};
}

/** What is wrong with a node's table of rules, said as sentences, given the slots that reach it. */
function ruleIssues(node: FlowNode, rules: RuleTest[], schemas: Schemas, held: Available): string[] {
    const issues: string[] = [];
    for (const [i, rule] of rules.entries()) {
        const at = `${node.name}’s rule ${i + 1}`;
        if (!rule.field.trim()) {
            issues.push(`${at} reads nothing: name a slot and a field in it, as quote.reply.`);
            continue;
        }
        const found = ruleField(schemas, held, rule.field);
        if ('problem' in found) {
            issues.push(`${at} reads ${rule.field}, but ${found.problem}.`);
            continue;
        }
        if (found.schema === ANYTHING) continue;
        if (isObject(found.schema) && (found.schema.type === 'object' || found.schema.type === 'array')) {
            issues.push(`${at} reads ${rule.field}, which is a ${found.schema.type === 'array' ? 'list' : 'group of fields'}: a rule compares one value.`);
            continue;
        }
        const values = fieldValues(found.schema);
        if (values && !values.includes(rule.equals.trim())) {
            issues.push(
                `${at} asks whether ${rule.field} is "${rule.equals.trim()}", which it never is: it is one of ${values.map((v) => `"${v}"`).join(', ')}.`,
            );
        }
    }
    return issues;
}

/** A name a template's placeholder can have: what the bridge reads between `{{` and `}}`. */
const PLACEHOLDER_NAME = /^[A-Za-z0-9_-]{1,40}$/;

/** A new email's fields with text a person writes, and what each is called in a sentence. */
const WRITTEN = [
    ['to', 'To'],
    ['cc', 'Cc'],
    ['subject', 'Subject'],
] as const;

/** Every field a Create email reads: its placeholders', and the ones a new email's To, Cc and Subject name. */
function createEmailFields(config: CreateEmailConfig): string[] {
    const written = config.mode === 'new' ? WRITTEN.flatMap(([key]) => fieldRefs(config[key])).filter(namesField) : [];
    return [...config.placeholders.map((p) => p.field.trim()), ...written].filter(Boolean);
}

/**
 * Why a Create email cannot draft whatever reaches it, said as sentences: what
 * the canvas flags and a run stops on, before Outlook is asked for anything.
 */
export function createEmailProblems(node: FlowNode, config: CreateEmailConfig): string[] {
    const problems: string[] = [];
    if (!config.template.trim()) {
        problems.push(`${node.name} has no template yet: give the subject of a template email in its mailbox’s Templates folder.`);
    }
    if (config.mode === 'new') {
        if (!config.to.trim()) problems.push(`${node.name} writes a new email to no one: give it a To.`);
        if (!config.subject.trim()) problems.push(`${node.name} writes a new email with no subject: give it one.`);
        for (const [key, label] of WRITTEN) {
            for (const field of fieldRefs(config[key])) {
                if (namesField(field)) continue;
                problems.push(
                    `${node.name}’s ${label} has {{${field}}}, which names no field: write a slot and a field in it, as {{quote.total}}.`,
                );
            }
        }
    }
    const seen = new Set<string>();
    for (const [i, {name, field}] of config.placeholders.entries()) {
        const at = `${node.name}’s placeholder ${i + 1}`;
        if (!PLACEHOLDER_NAME.test(name)) {
            problems.push(`${at}, “${name}”, is no name a template can hold: letters, digits, _ and - only, as TOTAL.`);
        } else if (name.toUpperCase() === 'SIGNATURE') {
            problems.push(`${at} fills {{SIGNATURE}}, which is the signature’s: name one under Signature instead.`);
        } else if (seen.has(name.toUpperCase())) {
            problems.push(`${at} fills {{${name}}} a second time.`);
        }
        seen.add(name.toUpperCase());
        if (!field.trim()) problems.push(`${at} fills {{${name}}} from nothing: name a slot and a field in it, as quote.total.`);
    }
    return problems;
}

/** What is wrong with the fields a node writes into text, said as sentences, given the slots that reach it. */
function writtenFieldIssues(node: FlowNode, fields: string[], schemas: Schemas, held: Available): string[] {
    const issues: string[] = [];
    for (const field of new Set(fields)) {
        const found = ruleField(schemas, held, field);
        if ('problem' in found) {
            issues.push(`${node.name} writes in ${field}, but ${found.problem}.`);
        } else if (isObject(found.schema) && (found.schema.type === 'object' || found.schema.type === 'array')) {
            const what = found.schema.type === 'array' ? 'a list' : 'a group of fields';
            issues.push(`${node.name} writes in ${field}, which is ${what}: only one value can be written in.`);
        }
    }
    return issues;
}

// ── Calling a tool ───────────────────────────────────────────────────────

/** The server and the tool `mcp__<server>__<tool>` names, or null when it names no one tool. */
export function toolNamed(ref: string): { server: string; tool: string } | null {
    const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(ref.trim()) ?? [];
    return server && tool ? {server, tool} : null;
}

/** Whether something is named to fill an argument: a field, or a fixed value. */
const isFilled = (arg: ToolArgument): boolean => arg.field.trim() !== '' || arg.value !== undefined;

/**
 * Why a Tool cannot run whatever reaches it, said as sentences: what the canvas
 * flags and a run stops on, before its server is started.
 */
export function toolProblems(node: FlowNode, config: ToolConfig): string[] {
    if (!config.tool.trim()) return [`${node.name} has no tool yet: pick one of the workspace’s MCP servers’.`];
    if (!toolNamed(config.tool)) {
        return [`${node.name}’s tool, “${config.tool}”, names no one tool: write it as mcp__<server>__<tool>.`];
    }
    const problems: string[] = [];
    for (const [i, arg] of config.args.entries()) {
        if (!arg.name) problems.push(`${node.name}’s argument ${i + 1} has no name.`);
        else if (!isFilled(arg)) {
            problems.push(`${node.name} gives ${arg.name} nothing: name a slot or a field in it, as quote.total, or give it a value.`);
        } else if (arg.field && !arg.field.split('.').every(Boolean)) {
            problems.push(`${node.name} fills ${arg.name} from “${arg.field}”, which names no field.`);
        }
    }
    const given = new Set(config.args.map((arg) => arg.name));
    const missing = config.requires.filter((name) => !given.has(name));
    if (missing.length > 0) {
        problems.push(`${node.name} gives its tool no ${missing.join(', no ')}, which it cannot be called without.`);
    }
    return problems;
}

/** What is wrong with the fields a Tool reads and the one it sums up by, said as sentences, given the slots that reach it. */
function toolFieldIssues(node: FlowNode, config: ToolConfig, schemas: Schemas, held: Available): string[] {
    const issues: string[] = [];
    for (const {name, field} of config.args) {
        if (!field) continue;
        // A whole slot is given as it is, so only a path into one can be wrong about its schema.
        if (!field.includes('.') && held.get(field)?.kind !== 'email') continue;
        const found = ruleField(schemas, held, field);
        if ('problem' in found) issues.push(`${node.name} fills ${name} from ${field}, but ${found.problem}.`);
    }
    if (config.summary && config.output) {
        const result: Available = new Map([[config.output, {kind: 'json', schema: config.schema}]]);
        const found = ruleField(schemas, result, `${config.output}.${config.summary}`);
        if ('problem' in found) {
            issues.push(`${node.name} sums up by ${config.summary}, but ${found.problem}.`);
        } else if (isObject(found.schema) && (found.schema.type === 'object' || found.schema.type === 'array')) {
            issues.push(`${node.name} sums up by ${config.summary}, which is not one value: name a text field.`);
        }
    }
    return issues;
}

/**
 * The arguments a Tool gives its tool, filled from the run, each value whole and
 * unchanged. `empty` are those whose field the run holds nothing at, such as one
 * an earlier step left out: they are not given at all.
 */
export function toolArguments(
    config: ToolConfig,
    data: Readonly<Record<string, unknown>>,
): { args: Record<string, unknown>; empty: ToolArgument[] } {
    const args: Record<string, unknown> = {};
    const empty: ToolArgument[] = [];
    for (const arg of config.args) {
        const value = arg.field ? valueAt(data, arg.field) : arg.value;
        if (value === undefined) empty.push(arg);
        else args[arg.name] = value;
    }
    return {args, empty};
}

/** The text a tool's result holds at `field`, or null when it holds no one value there. */
export const resultText = (result: unknown, field: string): string | null =>
    field ? fieldText({result}, `result.${field}`) : null;

// ── Moving ───────────────────────────────────────────────────────────────

/** What a Move email fills its output slot with. */
export interface MoveEmailOutcome {
    moved: boolean;
    folder: string;
    folderCreated: boolean;
    why: string;
}

/** The shape of a Move email's output slot: the app's own. */
const MOVE_EMAIL_SCHEMA: JsonSchema = {
    type: 'object',
    title: 'Move',
    properties: {
        moved: {
            type: 'boolean',
            description: 'True when Outlook filed the email into the folder; false when it could not.',
        },
        folder: {
            type: 'string',
            description: 'The folder Outlook filed the email into, as Outlook paths it, or the folder asked for when the move failed.',
        },
        folderCreated: {
            type: 'boolean',
            description: 'True when Outlook created the folder to file the email into.',
        },
        why: {type: 'string', description: 'Where the email was moved, or why it was not.'},
    },
    required: ['moved', 'folder', 'folderCreated', 'why'],
};

/** Every field a Move email's folder names in braces. */
function moveEmailFields(config: MoveEmailConfig): string[] {
    return fieldRefs(config.path).filter(namesField);
}

/** The mailbox a full Outlook path starts with: `\\beop@example.com\`. */
const MAILBOX_PREFIX = /^\s*\\\\[^\\/]+[\\/]/;

/**
 * A Move email's path as the folder it names from the top of the mailbox:
 * trimmed, with any leading separators and a full Outlook path's mailbox taken
 * off, so `\\beop@example.com\Inbox\Processed` and `\Inbox\Processed` are both
 * `Inbox\Processed`. The mailbox is always the email's own.
 */
export function movePath(path: string): string {
    return path.replace(MAILBOX_PREFIX, '').replace(/^[\\/\s]+/, '').trim();
}

/**
 * The full Outlook path the bridge is asked for, once any braces are filled:
 * `\\beop@example.com\Inbox\Processed`. A full path is read from the top of the
 * mailbox, so `Processed` is the folder beside the Inbox, and a well-known
 * folder, `Deleted Items`, is found by its role whatever Outlook calls it.
 */
export function moveFolderPath(account: string, path: string): string {
    return `\\\\${account}\\${movePath(path)}`;
}

/** The folders the bridge finds by their role, so a path once read from the Inbox reached them by name alone. */
const WELL_KNOWN_FOLDERS = new Set([
    'inbox', 'sent items', 'sent', 'sent mail', 'drafts', 'deleted items', 'deleted', 'trash', 'junk email', 'junk', 'outbox',
]);

/**
 * A Move email's folder from before its path was whole, `{folder, under}`, as a
 * path from the top of the mailbox. Unless `under` said `mailbox`, the folder
 * was read from inside the Inbox and becomes `Inbox\<folder>`; but a well-known
 * folder was found by its role either way, and a full Outlook path was read
 * from the top, so those stay as they are.
 */
function legacyMovePath(folder: string, under: unknown): string {
    const path = movePath(folder);
    // Nothing, or separators alone: kept, for the canvas to flag as it always has.
    if (!path) return folder.trim();
    if (under === 'mailbox' || MAILBOX_PREFIX.test(folder)) return path;
    if (WELL_KNOWN_FOLDERS.has((path.split(/[\\/]/)[0] ?? '').trim().toLowerCase())) return path;
    // In the separator the folder was written with, so `Processed/{{x}}` reads `Inbox/Processed/{{x}}`.
    return `Inbox${path.includes('/') && !path.includes('\\') ? '/' : '\\'}${path}`;
}

/**
 * Why a Move email cannot run whatever reaches it, said as sentences: what the
 * canvas flags and a run stops on, before Outlook is asked for anything.
 */
export function moveEmailProblems(node: FlowNode, config: MoveEmailConfig): string[] {
    const problems: string[] = [];
    const folder = config.path.trim();
    if (!folder) {
        problems.push(`${node.name} has no folder yet: give the folder to move the email to, such as Inbox\\Processed.`);
    } else if (!/[^\\/\s]/.test(movePath(folder))) {
        problems.push(`${node.name}’s folder, “${folder}”, names no folder: give one, such as Inbox\\Processed.`);
    }
    for (const field of fieldRefs(config.path)) {
        if (namesField(field)) continue;
        problems.push(
            `${node.name}’s folder has {{${field}}}, which names no field: write a slot and a field in it, as {{order.client}}.`,
        );
    }
    return problems;
}

/**
 * What is wrong with a Switch's configuration, given the slots that reach it: its
 * rules, checked against the schemas of the slots they read; a rule sent down a
 * route it doesn't have; and, not enough to keep the flow from being watched, a
 * route no rule leads to.
 */
function switchIssues(node: FlowNode, config: SwitchConfig, schemas: Schemas, held: Available): FlowIssue[] {
    const issues: FlowIssue[] = ruleIssues(node, config.rules, schemas, held).map((message) => ({
        nodeId: node.id,
        severity: 'error',
        message,
    }));
    const routes = new Set(config.routes.map((r) => r.id));
    for (const [i, rule] of config.rules.entries()) {
        if (routes.has(rule.route)) continue;
        issues.push({
            nodeId: node.id,
            severity: 'error',
            message: `${node.name}’s rule ${i + 1} leads nowhere: pick the route it sends the email down.`,
        });
    }
    for (const route of config.routes) {
        if (config.rules.some((rule) => rule.route === route.id)) continue;
        issues.push({
            nodeId: node.id,
            severity: 'warning',
            message: `No rule of ${node.name}’s leads to ${routeLabel(route)}, so no email leaves by it.`,
        });
    }
    return issues;
}

/**
 * The fields of the slots that reach a node which a rule can compare —
 * a text, number or yes / no, not inside a list — each as a rule names it, with
 * the values its schema lists, if any. For the inspector to offer.
 */
export function ruleFields(schemas: Schemas, held: Available): { field: string; values: string[] | null }[] {
    const found: { field: string; values: string[] | null }[] = [];
    const walk = (schema: unknown, path: string, depth: number): void => {
        if (!isObject(schema) || opaque(schema) || depth > 5) return;
        if (schema.type === 'array' || 'items' in schema) return;
        if (schema.type === 'object' || isObject(schema.properties)) {
            const properties = isObject(schema.properties) ? schema.properties : {};
            for (const [name, field] of Object.entries(properties)) walk(field, `${path}.${name}`, depth + 1);
            return;
        }
        found.push({field: path, values: fieldValues(schema)});
    };
    for (const [slot, type] of held) {
        if (type.kind !== 'json') continue;
        try {
            walk(resolveSchema(schemas, type.schema), slot, 0);
        } catch {
            // A schema that cannot be filled in has nothing to offer.
        }
    }
    return found;
}

/**
 * Everything in the slots that reach a node which an argument can be filled
 * from: each slot whole, and each field in it, lists and groups of fields too.
 */
export function argumentFields(schemas: Schemas, held: Available): string[] {
    const found: string[] = [];
    const walk = (schema: unknown, path: string, depth: number): void => {
        found.push(path);
        if (!isObject(schema) || opaque(schema) || depth > 5 || !isObject(schema.properties)) return;
        for (const [name, field] of Object.entries(schema.properties)) walk(field, `${path}.${name}`, depth + 1);
    };
    for (const [slot, type] of held) {
        if (type.kind !== 'json') continue;
        try {
            walk(resolveSchema(schemas, type.schema), slot, 0);
        } catch {
            found.push(slot);
        }
    }
    return found;
}

/** Slot name → its type, as guaranteed on arrival at a node. */
export type Available = Map<string, SlotType>;

export interface FlowIssue {
    nodeId: string;
    severity: 'error' | 'warning';
    message: string;
}

export interface SlotCheck {
    /** By node id. A node no trigger reaches has no entry. */
    available: Map<string, Available>;
    issues: FlowIssue[];
}

const typeKey = (type: SlotType): string =>
    type.kind === 'json' ? `json:${JSON.stringify(type.schema)}` : type.kind;

/** Whether two slots hold the same type: the same named schema, or the same shape of the app's own. */
export const sameSlotType = (a: SlotType, b: SlotType): boolean => typeKey(a) === typeKey(b);

/** The slots both sides hold with the same type. */
function intersect(a: Available, b: Available): Available {
    const out: Available = new Map();
    for (const [name, type] of a) {
        const other = b.get(name);
        if (other && typeKey(other) === typeKey(type)) out.set(name, type);
    }
    return out;
}

/**
 * What every node can count on holding, whichever trigger and path a run took to
 * reach it, and where that falls short of what the node reads. A slot counts only
 * when every path in brings it, so arriving sets are intersected; that only ever
 * shrinks them, which is what lets a flow that loops settle. `schemas` are the
 * workspace's, which a node's schema may name.
 */
export function checkSlots(flow: Flow, schemas: Schemas, flows?: readonly Flow[]): SlotCheck {
    return checkFlow(flow, schemas, flows, new Set([flow.id]));
}

/**
 * `checkSlots`, with the flows a check of a sub-flow came through: each is
 * checked once on the way down, so a loop of flows running each other is
 * flagged rather than followed.
 */
function checkFlow(flow: Flow, schemas: Schemas, flows: readonly Flow[] | undefined, visiting: Set<string>): SlotCheck {
    const byId = new Map(flow.nodes.map((n) => [n.id, n]));
    const arriving = new Map<string, Available>();
    const queue: string[] = [];
    for (const start of findStarts(flow)) {
        arriving.set(start.id, new Map());
        queue.push(start.id);
    }

    while (queue.length > 0) {
        const id = queue.shift()!;
        const node = byId.get(id)!;
        const here = arriving.get(id)!;
        for (const edge of flow.edges) {
            const target = byId.get(edge.target);
            if (edge.source !== id || !target || !hasInput(target.kind)) continue;
            const leaving: Available = new Map(here);
            for (const slot of provides(node, edge.sourceHandle)) leaving.set(slot.name, slot.type);

            const before = arriving.get(edge.target);
            const after = before ? intersect(before, leaving) : leaving;
            if (!before || after.size !== before.size) {
                arriving.set(edge.target, after);
                queue.push(edge.target);
            }
        }
    }

    const issues: FlowIssue[] = startIssues(flow);
    for (const node of flow.nodes) {
        const held = arriving.get(node.id);
        if (!held) continue;
        if (node.config.kind === 'subflow.input') {
            for (const message of inputIssues(node, node.config, schemas)) {
                issues.push({nodeId: node.id, severity: 'error', message});
            }
        }
        if (node.config.kind === 'subflow') {
            issues.push(...callIssues(flow, node, node.config, held, schemas, flows, visiting));
        }
        if (node.kind === 'processor' && requires(node).length === 0) {
            issues.push({
                nodeId: node.id,
                severity: 'error',
                message: `${node.name} reads nothing: give it the email, data from an earlier node, or both.`,
            });
        }
        const schemaIssue = nodeSchemaIssue(schemas, node);
        if (schemaIssue) issues.push({nodeId: node.id, severity: 'error', message: schemaIssue});
        const errors: string[] = [];
        if (node.config.kind === 'create-email') {
            errors.push(
                ...createEmailProblems(node, node.config),
                ...writtenFieldIssues(node, createEmailFields(node.config), schemas, held),
            );
        }
        if (node.config.kind === 'move-email') {
            errors.push(
                ...moveEmailProblems(node, node.config),
                ...writtenFieldIssues(node, moveEmailFields(node.config), schemas, held),
            );
        }
        if (node.config.kind === 'send') errors.push(...sendIssues(node, node.config, held));
        if (node.config.kind === 'tool') {
            errors.push(...toolProblems(node, node.config), ...toolFieldIssues(node, node.config, schemas, held));
        }
        if (node.config.kind === 'processor') {
            for (const tool of node.config.retiredTools ?? []) {
                const {label, node: instead} = RETIRED_TOOLS[tool];
                errors.push(
                    `${node.name} still has “${label}” ticked, which a Processor no longer does. Put a ${instead} after it, take that out of its instruction, then untick it.`,
                );
            }
            if (node.config.filesAnywhere) {
                issues.push({
                    nodeId: node.id,
                    severity: 'warning',
                    message: `${node.name} still has “${FILES_ANYWHERE_LABEL}” ticked, from before a node picked its folders. Add the folders it needs in Settings → Folders, tick them on the node, then untick that.`,
                });
            }
        }
        for (const message of errors) issues.push({nodeId: node.id, severity: 'error', message});
        if (node.config.kind === 'switch') issues.push(...switchIssues(node, node.config, schemas, held));
        // Put there by a flow file or an agent: the inspector offers Jev to a Categorizer alone.
        if ('models' in node.config && !takesJev(node.kind)) {
            const on = modelsInTurn(node.config.models);
            const jev = on.filter((m) => isJevModel(m.model)).map((m) => m.model);
            if (jev.length > 0) {
                issues.push({
                    nodeId: node.id,
                    severity: jev.length === on.length ? 'error' : 'warning',
                    message: `${node.name} lists ${jev.join(', ')}, but Jev answers a Categorizer's question and nothing else, so the step passes ${jev.length === 1 ? 'it' : 'them'} over.`,
                });
            }
        }
        for (const name of requires(node)) {
            if (held.has(name)) continue;
            issues.push({
                nodeId: node.id,
                severity: 'error',
                message: `${node.name} reads "${name}", but not every path here fills it.`,
            });
        }
        if (!hasInput(node.kind)) continue;
        const overwritten = new Set(
            outputPorts(node).flatMap((port) => provides(node, port.id).map((slot) => slot.name)),
        );
        for (const name of overwritten) {
            if (!held.has(name)) continue;
            issues.push({
                nodeId: node.id,
                severity: 'warning',
                message: `${node.name} overwrites "${name}", which an earlier node already filled.`,
            });
        }
    }
    return {available: arriving, issues};
}

// ── Sub-flows across the workspace ───────────────────────────────────────

/** A flow's Input: there when it is a sub-flow. */
export const findInput = (flow: Flow): FlowNode | undefined => flow.nodes.find((n) => n.kind === 'subflow.input');

/** Whether the flow is run by other flows, through its Input, rather than started by a trigger. */
export const isSubflow = (flow: Flow): boolean => findInput(flow) !== undefined;

/** Where a run of the flow can start: each trigger, and its Input. */
function findStarts(flow: Flow): FlowNode[] {
    return flow.nodes.filter((n) => n.kind === 'trigger.outlook' || n.kind === 'subflow.input');
}

/** The Sub-flow nodes in `flows` that run the flow `id`, each with the flow it is in. */
export function callersOf(flows: readonly Flow[], id: string): { flow: Flow; node: FlowNode }[] {
    return flows.flatMap((flow) =>
        flow.nodes
            .filter((node) => node.config.kind === 'subflow' && node.config.flow === id)
            .map((node) => ({flow, node})),
    );
}

/**
 * The flows a run of `from` goes through, one Sub-flow node after another, to
 * come to `to`: `from` first and `to` last. Null when it never comes to it.
 */
function callPath(flows: readonly Flow[], from: string, to: string): Flow[] | null {
    const byId = new Map(flows.map((f) => [f.id, f]));
    const seen = new Set<string>();
    const walk = (id: string): Flow[] | null => {
        const flow = byId.get(id);
        if (!flow || seen.has(id)) return null;
        seen.add(id);
        for (const node of flow.nodes) {
            if (node.config.kind !== 'subflow' || !node.config.flow) continue;
            const target = byId.get(node.config.flow);
            if (node.config.flow === to && target) return [flow, target];
            const rest = walk(node.config.flow);
            if (rest) return [flow, ...rest];
        }
        return null;
    };
    return walk(from);
}

/**
 * The outcomes a Sub-flow node running `sub` lists: one for each of its
 * Returns, in the order the flow keeps them, with the slots it hands back as
 * they reach it. A slot not filled on every path to it is left out here, and
 * flagged in the sub-flow.
 */
export function subflowOutcomes(sub: Flow, schemas: Schemas): SubflowOutcome[] {
    const {available} = checkSlots(sub, schemas);
    return sub.nodes.flatMap((node): SubflowOutcome[] => {
        if (node.config.kind !== 'subflow.return') return [];
        const held = available.get(node.id) ?? new Map<string, SlotType>();
        const slots = node.config.slots.flatMap((name): Slot[] => {
            const type = held.get(name);
            return type?.kind === 'json' ? [{name, type}] : [];
        });
        return [{id: node.id, label: node.name, slots}];
    });
}

/** Whether a Sub-flow node's outcomes say what `live` says, those marked missing aside. */
const sameOutcomes = (outcomes: SubflowOutcome[], live: SubflowOutcome[]): boolean =>
    JSON.stringify(outcomes.filter((o) => !o.missing)) === JSON.stringify(live);

/**
 * A Sub-flow node's outcomes once it has read `live`, its sub-flow's as they are
 * now. A Return that is gone but whose port still has a wire stays, marked
 * missing, so the wire is not lost without anyone seeing it go.
 */
export function refreshOutcomes(flow: Flow, node: FlowNode, live: SubflowOutcome[]): SubflowOutcome[] {
    if (node.config.kind !== 'subflow') return [];
    const wired = new Set(flow.edges.filter((e) => e.source === node.id).map((e) => e.sourceHandle));
    const gone = node.config.outcomes
        .filter((o) => !live.some((l) => l.id === o.id) && wired.has(returnPort(o.id)))
        .map((o): SubflowOutcome => ({...o, missing: true}));
    return [...live, ...gone];
}

/**
 * `flow` with each Sub-flow node's outcomes brought up to date with its
 * sub-flow, as `flows` hold it now. The same object when none needed it, or
 * when the sub-flow a node runs is not among `flows`.
 */
export function syncCalls(flow: Flow, flows: readonly Flow[], schemas: Schemas): Flow {
    let changed = false;
    const nodes = flow.nodes.map((node) => {
        if (node.config.kind !== 'subflow' || !node.config.flow) return node;
        const id = node.config.flow;
        const sub = flows.find((f) => f.id === id);
        if (!sub || !isSubflow(sub)) return node;
        const outcomes = refreshOutcomes(flow, node, subflowOutcomes(sub, schemas));
        if (JSON.stringify(outcomes) === JSON.stringify(node.config.outcomes)) return node;
        changed = true;
        return {...node, config: {...node.config, outcomes}};
    });
    return changed ? {...flow, nodes} : flow;
}

/** What is wrong with where the flow starts and ends, whether or not a run reaches the nodes. */
function startIssues(flow: Flow): FlowIssue[] {
    const issues: FlowIssue[] = [];
    const inputs = flow.nodes.filter((n) => n.kind === 'subflow.input');
    const returns = flow.nodes.filter((n) => n.kind === 'subflow.return');
    for (const extra of inputs.slice(1)) {
        issues.push({
            nodeId: extra.id,
            severity: 'error',
            message: `A sub-flow starts at one Input, and this flow has ${inputs.length}: remove ${extra.name}.`,
        });
    }
    const [input] = inputs;
    if (input && findTriggers(flow).length > 0) {
        issues.push({
            nodeId: input.id,
            severity: 'error',
            message:
                'This flow has a trigger and an Input. A flow is started by its triggers, or run by other flows through its Input, not both.',
        });
    }
    if (!input) {
        for (const node of returns) {
            issues.push({
                nodeId: node.id,
                severity: 'error',
                message: `${node.name} hands back to the flow that runs this one, but no flow can run it: give it an Input to start at.`,
            });
        }
    }
    const labels = new Map<string, number>();
    for (const node of returns) labels.set(node.name, (labels.get(node.name) ?? 0) + 1);
    for (const node of returns) {
        if ((labels.get(node.name) ?? 0) < 2) continue;
        issues.push({
            nodeId: node.id,
            severity: 'warning',
            message: `Two Returns are called ${node.name}, so the flows that run this one see two ports by one name.`,
        });
    }
    return issues;
}

/** What is wrong with an Input's list of what it takes, said as sentences. */
function inputIssues(node: FlowNode, config: InputConfig, schemas: Schemas): string[] {
    const issues: string[] = [];
    const seen = new Set<string>();
    for (const [i, input] of config.inputs.entries()) {
        const called = input.name || `input ${i + 1}`;
        if (input.name === EMAIL_SLOT.name) {
            issues.push(`${node.name} takes the email already: call input ${i + 1} something else.`);
        } else if (!SLOT_NAME.test(input.name)) {
            issues.push(
                `${node.name}'s ${called} needs a name a slot can have: letters, digits and _, not starting with a digit.`,
            );
        } else if (seen.has(input.name)) {
            issues.push(`${node.name} takes ${input.name} twice.`);
        }
        seen.add(input.name);
        if (refName(input.schema) === null) {
            issues.push(`${node.name}'s ${called} has no schema yet: pick one of the workspace's.`);
            continue;
        }
        const problem = schemaProblem(schemas, input.schema);
        if (problem) issues.push(`${node.name}'s ${called} has a schema that cannot be used: ${problem}.`);
    }
    return issues;
}

/**
 * What is wrong with a Sub-flow node, given the slots that reach it. Without
 * `flows`, only what the node says on its own; with them, also the sub-flow it
 * runs: that it is one, takes what the node gives it, returns what the node's
 * ports say, runs no flow that runs this one, and has no problem of its own.
 */
function callIssues(
    flow: Flow,
    node: FlowNode,
    config: SubflowConfig,
    held: Available,
    schemas: Schemas,
    flows: readonly Flow[] | undefined,
    visiting: Set<string>,
): FlowIssue[] {
    const issues: FlowIssue[] = [];
    const error = (message: string): FlowIssue[] => {
        issues.push({nodeId: node.id, severity: 'error', message});
        return issues;
    };
    const warn = (message: string): void => {
        issues.push({nodeId: node.id, severity: 'warning', message});
    };
    if (!config.flow) return error(`${node.name} runs no sub-flow yet: pick the flow it runs.`);
    const wired = new Set(flow.edges.filter((e) => e.source === node.id).map((e) => e.sourceHandle));
    for (const outcome of config.outcomes) {
        if (!outcome.missing || !wired.has(returnPort(outcome.id))) continue;
        warn(`${node.name}'s sub-flow no longer has the Return ${outcome.label}, so the wire from that port is never taken.`);
    }
    if (!config.output && config.outcomes.some((o) => !o.missing && o.slots.length > 0)) {
        warn(`${node.name} has no output slot, so what its sub-flow hands back is dropped.`);
    }
    if (!flows) return issues;

    const sub = flows.find((f) => f.id === config.flow);
    if (!sub) return error(`${node.name} runs a flow that is no longer in the workspace.`);
    const input = findInput(sub);
    if (!input || input.config.kind !== 'subflow.input') {
        return error(`${node.name} runs “${sub.name}”, which has no Input, so no flow can run it.`);
    }
    if (sub.id === flow.id) return error(`${node.name} runs the flow it is in.`);
    const back = callPath(flows, sub.id, flow.id);
    if (back) {
        return error(
            `${node.name} runs “${sub.name}”, which comes back to this flow: ${[flow, ...back].map((f) => f.name).join(' → ')}.`,
        );
    }

    const takes = inputSlots(input.config);
    for (const slot of takes) {
        const from = config.inputs.find((m) => m.name === slot.name)?.from;
        if (!from) {
            error(`${node.name} gives “${sub.name}” nothing for ${slot.name}: pick the slot here that fills it.`);
            continue;
        }
        const type = held.get(from);
        // A slot not filled on every path is flagged as a read, once, by checkSlots.
        if (type && typeKey(type) !== typeKey(slot.type)) {
            const holds = type.kind === 'email' ? 'the email' : `a ${slotTypeLabel(type)}`;
            error(`${node.name} fills ${slot.name}, a ${slotTypeLabel(slot.type)}, from ${from}, which holds ${holds}.`);
        }
    }
    for (const mapping of config.inputs) {
        if (takes.some((slot) => slot.name === mapping.name)) continue;
        error(`${node.name} still fills ${mapping.name}, which “${sub.name}” no longer takes: remove it.`);
    }
    if (!sameOutcomes(config.outcomes, subflowOutcomes(sub, schemas))) {
        error(`“${sub.name}”’s Returns have changed since ${node.name} last read them: open this flow to bring it up to date.`);
    }
    if (!visiting.has(sub.id)) {
        const own = checkFlow(sub, schemas, flows, new Set([...visiting, sub.id])).issues.filter(
            (issue) => issue.severity === 'error',
        );
        if (own.length > 0) {
            error(
                `“${sub.name}” has ${own.length === 1 ? 'a problem' : `${own.length} problems`} of its own: open it to see ${own.length === 1 ? 'it' : 'them'}.`,
            );
        }
    }
    return issues;
}

/** A slot name made from a flow's name, for the slot a Sub-flow node hands back in: “Pre-alert” → `pre_alert`. */
export function slotNameFor(text: string): string {
    const name = text
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, '_')
        .replace(/^_+|_+$/g, '');
    if (!name || name === EMAIL_SLOT.name) return 'result';
    return /^[0-9]/.test(name) ? `_${name}` : name;
}

// ── Defaults ─────────────────────────────────────────────────────────────

/** The alias rather than a dated id, so new nodes get the newest Opus the account offers. */
export const DEFAULT_MODEL = 'opus';

/** A model stored as `agy:<id>` runs through the Antigravity CLI rather than on Claude. */
export const AGY_MODEL_PREFIX = 'agy:';
export const isAgyModel = (model: string): boolean => model.startsWith(AGY_MODEL_PREFIX);

/** A model stored as `codex:<id>` runs through the Codex CLI, on the user's own OpenAI sign-in. */
export const CODEX_MODEL_PREFIX = 'codex:';
export const isCodexModel = (model: string): boolean => model.startsWith(CODEX_MODEL_PREFIX);

/**
 * Jev's models — TypeSafe AI's, which answer a question with a probability for
 * each answer rather than write — are stored by their own names: `jev-latest`,
 * `jev-1.14.0`.
 */
export const isJevModel = (model: string): boolean => model.startsWith('jev-');

/** Claude takes every model no other agent claims: its aliases carry no prefix. */
export const isClaudeModel = (model: string): boolean => !isAgyModel(model) && !isCodexModel(model) && !isJevModel(model);

/** Jev answers a Categorizer's question and nothing else: no other node is offered its models. */
export const takesJev = (kind: NodeKind): boolean => kind === 'categorizer';

/** Of the models the agents offer, the ones a node of this kind can run on. */
export function offeredTo<M extends { value: string }>(kind: NodeKind, offered: readonly M[]): M[] {
    return takesJev(kind) ? [...offered] : offered.filter((m) => !isJevModel(m.value));
}

/** Of a model the agents offer, what a new node needs to start on it. */
export interface OfferedModel {
    value: string;
    effortLevels: string[];
    effortRequired?: boolean;
}

/**
 * The model a new node starts on, from the models the agents offer it now, listed
 * in Settings' order: the newest Opus when Claude's come first, else the first one
 * offered — agy's, Codex's or Jev's, where that agent is listed above Claude, or Claude is
 * switched off or not installed. `effort` is the level wanted, kept where the model
 * takes it; otherwise a model that must have one gets its top level. Opus as well
 * while the list is on its way, or when nothing is installed to list any.
 */
function startingModel(
    offered: readonly OfferedModel[] | null | undefined,
    effort: string,
): Omit<ModelChoice, 'enabled'> {
    const first = offered?.[0];
    if (!first || isClaudeModel(first.value)) return {model: DEFAULT_MODEL, effort};
    const levels = first.effortLevels;
    if (levels.includes(effort)) return {model: first.value, effort};
    return {model: first.value, effort: first.effortRequired ? (levels.at(-1) ?? '') : ''};
}

/** A node's defaults. `offered` is the agents' model list, which picks the model its steps start on. */
export function defaultConfig(kind: NodeKind, offered?: readonly OfferedModel[] | null): NodeConfig {
    const models = (effort: string): ModelChoice[] => [
        {...startingModel(offered && offeredTo(kind, offered), effort), enabled: true},
    ];
    switch (kind) {
        case 'trigger.outlook':
            return {
                kind,
                account: '',
                folders: [''],
                pollSeconds: 60,
                lookbackDays: 1,
                maxPerPoll: 10,
                processBacklogOnStart: false,
                monitor: false,
            };
        case 'categorizer':
            return {
                kind,
                categories: [
                    {id: 'a', label: 'Category A', description: 'Describe the emails that belong here.'},
                    {id: 'b', label: 'Category B', description: 'Describe the emails that belong here.'},
                ],
                models: models(''),
                useFallbacks: true,
                includeBody: true,
                bodyMaxChars: 8_000,
            };
        case 'switch':
            return {
                kind,
                routes: [
                    {id: 'a', label: 'Route A'},
                    {id: 'b', label: 'Route B'},
                ],
                rules: [],
                output: '',
            };
        case 'extractor':
            return {
                kind,
                output: 'extracted',
                // Picked, or made, from the workspace's schemas in the inspector.
                schema: {},
                instruction: 'Take each field from what the sender wrote, not from the quoted thread below it.',
                skills: [],
                inputs: [],
                models: models(''),
                useFallbacks: true,
                includeAttachments: false,
                mcpTools: [],
            };
        case 'processor':
            return {
                kind,
                skills: [],
                instruction: 'Handle this email according to the selected skill.',
                readEmail: true,
                inputs: [],
                output: '',
                schema: {},
                models: models('high'),
                useFallbacks: true,
                allowSaveAttachments: true,
                folders: [],
                allowShell: false,
                mcpTools: [],
            };
        case 'tool':
            return {kind, tool: '', args: [], requires: [], output: '', schema: {}, summary: ''};
        case 'create-email':
            return {
                kind,
                mode: 'reply',
                account: '',
                template: '',
                section: '',
                signature: '',
                placeholders: [],
                replyAll: false,
                to: '',
                cc: '',
                subject: '',
                output: 'draft',
            };
        case 'send':
            return {kind, drafts: [], sending: false, output: 'sent'};
        case 'move-email':
            return {kind, path: '', output: ''};
        case 'subflow':
            // The output slot is named after the sub-flow once one is picked.
            return {kind, flow: '', inputs: [], output: '', outcomes: []};
        case 'subflow.input':
            return {kind, inputs: []};
        case 'subflow.return':
            return {kind, slots: []};
        case 'terminal':
            return {kind, disposition: 'done'};
    }
}

function defaultNodeName(kind: NodeKind): string {
    switch (kind) {
        case 'trigger.outlook':
            return 'Outlook Inbox';
        case 'categorizer':
            return 'Categorize';
        case 'switch':
            return 'Switch';
        case 'extractor':
            return 'Extract';
        case 'processor':
            return 'Process';
        case 'tool':
            return 'Tool';
        case 'create-email':
            return 'Create email';
        case 'send':
            return 'Send';
        case 'move-email':
            return 'Move email';
        case 'subflow':
            return 'Sub-flow';
        case 'subflow.input':
            return 'Input';
        case 'subflow.return':
            // Its name is the port it returns by, so it reads as an outcome.
            return 'Done';
        case 'terminal':
            return 'Done';
    }
}

/** Presentation per node kind. `token` is the kind's CSS name: `.kind-<token>` sets `--k` from `--k-<token>`. */
export const NODE_KIND_META: Record<NodeKind, { label: string; blurb: string; token: string }> = {
    'trigger.outlook': {
        label: 'Outlook Trigger',
        blurb: 'Watches a mailbox folder and starts a run for each new email.',
        token: 'trigger',
    },
    categorizer: {
        label: 'Categorizer',
        blurb: 'Sorts the email down one branch by matching your descriptions.',
        token: 'categorizer',
    },
    switch: {
        label: 'Switch',
        blurb: 'Sends the email down one route by rules on what earlier nodes found. Runs no model.',
        token: 'switch',
    },
    extractor: {
        label: 'Extractor',
        blurb: 'Pulls fields out of the email into a JSON shape later nodes can read.',
        token: 'extractor',
    },
    processor: {
        label: 'Processor',
        blurb: 'Runs Claude with the skills you assign, scoped to this email.',
        token: 'processor',
    },
    tool: {
        label: 'Tool',
        blurb: 'Calls one tool of an MCP server, once, with what earlier nodes filled. Runs no model.',
        token: 'tool',
    },
    'create-email': {
        label: 'Create email',
        blurb: 'Drafts a reply, or a new email, from a template email in the mailbox, and never the same one twice. Runs no model.',
        token: 'create-email',
    },
    send: {
        label: 'Send',
        blurb: 'Sends the drafts a Create email made earlier in this run. Off until you turn it on, and a test run never sends.',
        token: 'send',
    },
    'move-email': {
        label: 'Move email',
        blurb: 'Files the email into a folder in its mailbox, creating the folder if it does not exist. Runs no model.',
        token: 'move-email',
    },
    subflow: {
        label: 'Sub-flow',
        blurb: 'Runs another flow, one that starts at an Input, on this email, and goes on by the Return it ends at.',
        token: 'subflow',
    },
    'subflow.input': {
        label: 'Input',
        blurb: 'Makes this flow a sub-flow: where it starts when another flow runs it, and what it takes besides the email.',
        token: 'input',
    },
    'subflow.return': {
        label: 'Return',
        blurb: 'Ends a sub-flow and hands slots back. The flow that ran it goes on by the port named after this node.',
        token: 'return',
    },
    terminal: {
        label: 'Terminal',
        blurb: 'Ends the path and records how the email came out.',
        token: 'terminal',
    },
};

/** Every trigger in the flow, in file order. A flow may have none, or several. */
export function findTriggers(flow: Flow): FlowNode[] {
    return flow.nodes.filter((n) => n.kind === 'trigger.outlook');
}

/** A trigger's own config, narrowed. Undefined for a node of any other kind. */
export function triggerConfig(node: FlowNode | undefined): TriggerConfig | undefined {
    return node?.config.kind === 'trigger.outlook' ? node.config : undefined;
}

/** A new node with its kind's defaults; `offered`, the agents' model list, picks the model it starts on. */
export function makeNode(
    kind: NodeKind,
    id: string,
    position: { x: number; y: number },
    offered?: readonly OfferedModel[] | null,
): FlowNode {
    return {id, kind, name: defaultNodeName(kind), position, config: defaultConfig(kind, offered)};
}

/** Enough tail to tell two of a kind apart without becoming the name itself. */
export const shortId = (): string => Math.random().toString(36).slice(2, 8);

/** A node id this flow doesn't hold yet, e.g. `processor-4f2ab1`. */
export function mintNodeId(flow: Flow, kind: NodeKind): string {
    const stem = NODE_KIND_META[kind].token;
    let id = `${stem}-${shortId()}`;
    while (flow.nodes.some((n) => n.id === id)) id = `${stem}-${shortId()}`;
    return id;
}

/** What an edge is called: derived from its ends, so one wire is never two. */
const edgeId = (source: string, sourceHandle: string, target: string): string =>
    `${source}:${sourceHandle}->${target}`;

/**
 * Connect an output port to a node, replacing the port's existing edge: one edge
 * per port keeps a run's path unambiguous. The port is not validated here.
 */
export function connectNodes(flow: Flow, source: string, sourceHandle: string, target: string): Flow {
    const kept = flow.edges.filter((e) => !(e.source === source && e.sourceHandle === sourceHandle));
    return {
        ...flow,
        edges: [...kept, {id: edgeId(source, sourceHandle, target), source, sourceHandle, target}],
    };
}

/** A blank canvas: a trigger is dragged in from the palette like anything else. */
export function emptyFlow(id: string, name: string): Flow {
    return {id, name, nodes: [], edges: [], updatedAt: new Date().toISOString()};
}

/** A new sub-flow: an Input wired to a Return called Done, for the steps to go between. */
export function emptySubflow(id: string, name: string): Flow {
    const input = makeNode('subflow.input', 'input-start', {x: 80, y: 200});
    const done = makeNode('subflow.return', 'return-done', {x: 620, y: 200});
    return connectNodes({...emptyFlow(id, name), nodes: [input, done]}, input.id, START_PORT, done.id);
}

// ── Reading a flow the app did not write ─────────────────────────────────

const str = (value: unknown, fallback: string): string =>
    typeof value === 'string' ? value : fallback;

const num = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const bool = (value: unknown, fallback: boolean): boolean =>
    typeof value === 'boolean' ? value : fallback;

/** A list of strings, keeping only the entries that are strings. */
const strings = (value: unknown, fallback: string[]): string[] =>
    (Array.isArray(value) ? value : fallback).filter((s): s is string => typeof s === 'string');

/** Ticked skills, each once. */
const skillTicks = (value: unknown, fallback: string[]): string[] => [...new Set(strings(value, fallback))];

const oneOf = <T extends string>(value: unknown, allowed: T[], fallback: T): T =>
    allowed.includes(value as T) ? (value as T) : fallback;

/**
 * `wanted`, or it with a number after it, so that it is not yet in `taken`,
 * which it then joins. A category's or a route's id names the port its edge
 * leaves from, so no two of a node's may share one.
 */
function distinctId(taken: Set<string>, wanted: string): string {
    let id = wanted;
    for (let n = 2; taken.has(id); n++) id = `${wanted}-${n}`;
    taken.add(id);
    return id;
}

/** A rule's test, as a file writes it. */
const ruleTest = (rule: Json): RuleTest => ({field: str(rule.field, '').trim(), equals: str(rule.equals, '')});

/** A node's schema: the reference it names, or `{}` until it picks one. */
function schemaOf(value: unknown): JsonSchema {
    const name = refName(value);
    return name === null ? {} : schemaRef(name);
}

/** A slot a node fills, as a file names it: `fallback` unless it is a name a slot can have, and not the email's. */
function outputName(value: unknown, fallback: string): string {
    const output = str(value, '');
    return SLOT_NAME.test(output) && output !== EMAIL_SLOT.name ? output : fallback;
}

/** One of a node's models. */
function modelChoice(from: Json): ModelChoice {
    return {model: str(from.model, ''), effort: str(from.effort, ''), enabled: bool(from.enabled, true)};
}

/**
 * A node's models, keeping only the entries that name one. A list with none on
 * gets its first turned back on: a step needs one to run on.
 */
function modelsOf(value: unknown, base: ModelChoice[]): ModelChoice[] {
    const models = (Array.isArray(value) ? value : [])
        .filter(isObject)
        .map(modelChoice)
        .filter((choice) => choice.model !== '');
    if (models.length === 0) return base;
    return models.some((choice) => choice.enabled)
        ? models
        : models.map((choice, i) => (i === 0 ? {...choice, enabled: true} : choice));
}

/**
 * A node's folders, each named and once, whatever the letter case: the first
 * entry for a name is kept. A file may write one as its name alone, for read.
 */
function folderGrants(value: unknown): FolderGrant[] {
    const out: FolderGrant[] = [];
    for (const entry of Array.isArray(value) ? value : []) {
        const grant: Json = typeof entry === 'string' ? {folder: entry} : isObject(entry) ? entry : {};
        const folder = str(grant.folder, '').trim();
        if (!folder || out.some((g) => g.folder.toLowerCase() === folder.toLowerCase())) continue;
        out.push({folder, access: grant.access === 'write' ? 'write' : 'read'});
    }
    return out;
}

/** Every field replaced by its default unless the file supplies the right type. */
function parseConfig(kind: NodeKind, raw: unknown): NodeConfig {
    const base = defaultConfig(kind);
    const from = isObject(raw) ? raw : {};
    switch (base.kind) {
        case 'trigger.outlook':
            return {
                ...base,
                account: str(from.account, base.account),
                folders: strings(from.folders, base.folders),
                pollSeconds: num(from.pollSeconds, base.pollSeconds),
                lookbackDays: num(from.lookbackDays, base.lookbackDays),
                maxPerPoll: num(from.maxPerPoll, base.maxPerPoll),
                processBacklogOnStart: bool(from.processBacklogOnStart, base.processBacklogOnStart),
                monitor: bool(from.monitor, base.monitor),
            };
        case 'categorizer': {
            const taken = new Set<string>();
            const categories = (Array.isArray(from.categories) ? from.categories : [])
                .filter(isObject)
                .map(
                    (c, i): Category => ({
                        id: distinctId(taken, str(c.id, '') || `c${i + 1}`),
                        label: str(c.label, ''),
                        description: str(c.description, ''),
                    }),
                );
            return {
                ...base,
                categories: categories.length > 0 ? categories : base.categories,
                models: modelsOf(from.models, base.models),
                useFallbacks: bool(from.useFallbacks, base.useFallbacks),
                includeBody: bool(from.includeBody, base.includeBody),
                bodyMaxChars: num(from.bodyMaxChars, base.bodyMaxChars),
            };
        }
        case 'switch': {
            const taken = new Set<string>();
            // An empty list stays empty: a Switch may be left with Otherwise alone.
            const routes = Array.isArray(from.routes)
                ? from.routes.filter(isObject).map(
                    (r, i): SwitchRoute => ({
                        id: distinctId(taken, str(r.id, '') || `r${i + 1}`),
                        label: str(r.label, ''),
                    }),
                )
                : base.routes;
            return {
                ...base,
                routes,
                rules: (Array.isArray(from.rules) ? from.rules : [])
                    .filter(isObject)
                    .map((rule): SwitchRule => ({...ruleTest(rule), route: str(rule.route, '')})),
                // Optional, as a Processor's is: a name a slot can't have fills nothing.
                output: outputName(from.output, ''),
            };
        }
        case 'extractor':
            return {
                ...base,
                output: outputName(from.output, base.output),
                schema: schemaOf(from.schema),
                instruction: str(from.instruction, base.instruction),
                skills: skillTicks(from.skills, base.skills),
                inputs: strings(from.inputs, base.inputs),
                models: modelsOf(from.models, base.models),
                useFallbacks: bool(from.useFallbacks, base.useFallbacks),
                includeAttachments: bool(from.includeAttachments, base.includeAttachments),
                mcpTools: strings(from.mcpTools, base.mcpTools),
            };
        case 'processor': {
            // Ticked as its old box, `allowDraftReply: true`, in a flow from before,
            // or carried over since in `retiredTools`.
            const listed = strings(from.retiredTools, []);
            const retired = (Object.keys(RETIRED_TOOLS) as RetiredTool[]).filter(
                (tool) => listed.includes(tool) || from[RETIRED_TOOLS[tool].key] === true,
            );
            // Ticked as its old box, `allowFileSystem: true`, in a flow from before
            // folders were picked in Settings: files anywhere, and the shell.
            const anywhere = from.filesAnywhere === true || from.allowFileSystem === true;
            return {
                ...base,
                skills: skillTicks(from.skills, base.skills),
                instruction: str(from.instruction, base.instruction),
                readEmail: bool(from.readEmail, base.readEmail),
                inputs: strings(from.inputs, base.inputs),
                output: outputName(from.output, base.output),
                schema: schemaOf(from.schema),
                models: modelsOf(from.models, base.models),
                useFallbacks: bool(from.useFallbacks, base.useFallbacks),
                allowSaveAttachments: bool(from.allowSaveAttachments, base.allowSaveAttachments),
                folders: folderGrants(from.folders),
                allowShell: from.allowFileSystem === true || bool(from.allowShell, base.allowShell),
                mcpTools: strings(from.mcpTools, base.mcpTools),
                ...(anywhere ? {filesAnywhere: true as const} : {}),
                ...(retired.length > 0 ? {retiredTools: retired} : {}),
            };
        }
        case 'tool': {
            const taken = new Set<string>();
            return {
                ...base,
                tool: str(from.tool, base.tool).trim(),
                // Each name once: a call takes one value for it, and the first is kept.
                args: (Array.isArray(from.args) ? from.args : []).filter(isObject).flatMap((arg): ToolArgument[] => {
                    const name = str(arg.name, '').trim();
                    const field = str(arg.field, '').trim();
                    if (name && taken.has(name)) return [];
                    taken.add(name);
                    return [{name, field, ...(!field && arg.value !== undefined ? {value: arg.value} : {})}];
                }),
                requires: [...new Set(strings(from.requires, base.requires))],
                output: outputName(from.output, ''),
                schema: schemaOf(from.schema),
                summary: str(from.summary, base.summary).trim(),
            };
        }
        case 'create-email':
            return {
                ...base,
                mode: oneOf(from.mode, EMAIL_MODES, base.mode),
                account: str(from.account, base.account).trim(),
                template: str(from.template, base.template),
                section: str(from.section, base.section),
                signature: str(from.signature, base.signature),
                placeholders: (Array.isArray(from.placeholders) ? from.placeholders : [])
                    .filter(isObject)
                    .map((p): Placeholder => ({name: str(p.name, '').trim(), field: str(p.field, '').trim()})),
                replyAll: bool(from.replyAll, base.replyAll),
                to: str(from.to, base.to),
                cc: str(from.cc, base.cc),
                subject: str(from.subject, base.subject),
                output: outputName(from.output, base.output),
            };
        case 'send':
            return {
                ...base,
                // Each once, and only names a slot can have.
                drafts: [...new Set(strings(from.drafts, base.drafts).map((s) => s.trim()))].filter(
                    (s) => SLOT_NAME.test(s) && s !== EMAIL_SLOT.name,
                ),
                sending: bool(from.sending, base.sending),
                output: outputName(from.output, base.output),
            };
        case 'move-email':
            return {
                ...base,
                // Before the path was whole, a flow kept `folder`, read from where `under` said:
                // the Inbox, unless it said beside it. An agent's update_node may still send it.
                path: typeof from.folder === 'string' ? legacyMovePath(from.folder, from.under) : str(from.path, base.path),
                output: outputName(from.output, ''),
            };
        case 'subflow': {
            const taken = new Set<string>();
            return {
                ...base,
                flow: str(from.flow, base.flow).trim(),
                inputs: (Array.isArray(from.inputs) ? from.inputs : [])
                    .filter(isObject)
                    .map((m): InputMapping => ({name: str(m.name, '').trim(), from: str(m.from, '').trim()})),
                output: outputName(from.output, base.output),
                // A Return's id names the port its edge leaves from, so no two may share one.
                outcomes: (Array.isArray(from.outcomes) ? from.outcomes : []).filter(isObject).flatMap(
                    (o): SubflowOutcome[] => {
                        const id = str(o.id, '');
                        if (!id || taken.has(id)) return [];
                        taken.add(id);
                        return [
                            {
                                id,
                                label: str(o.label, ''),
                                slots: (Array.isArray(o.slots) ? o.slots : []).filter(isObject).flatMap((slot): Slot[] => {
                                    const name = str(slot.name, '');
                                    const type = isObject(slot.type) ? slot.type : {};
                                    if (!SLOT_NAME.test(name)) return [];
                                    return [{
                                        name,
                                        type: {kind: 'json', schema: isObject(type.schema) ? type.schema : {}}
                                    }];
                                }),
                                ...(o.missing === true ? {missing: true as const} : {}),
                            },
                        ];
                    },
                ),
            };
        }
        case 'subflow.input':
            return {
                ...base,
                inputs: (Array.isArray(from.inputs) ? from.inputs : []).filter(isObject).map(
                    (input): SubflowInputSlot => ({
                        name: str(input.name, '').trim(),
                        schema: schemaOf(input.schema),
                        description: str(input.description, ''),
                    }),
                ),
            };
        case 'subflow.return':
            return {
                ...base,
                // Each once, and never the email, which the flow that runs this one has already.
                slots: [...new Set(strings(from.slots, base.slots).map((name) => name.trim()))].filter(
                    (name) => SLOT_NAME.test(name) && name !== EMAIL_SLOT.name,
                ),
            };
        case 'terminal':
            return {
                ...base,
                disposition: oneOf(from.disposition, DISPOSITIONS, base.disposition),
            };
    }
}

/**
 * Rebuild a flow from untrusted JSON (an import, a hand edit, an agent's write).
 * Unknown kinds and duplicate ids are dropped, and an edge survives only if it
 * joins a real output port to a node that takes input, and is the first to leave
 * that port: one edge per port, as `connectNodes` keeps it, and the one a run takes.
 */
export function parseFlow(value: unknown, id: string, fallbackName: string): Flow {
    const raw = isObject(value) ? value : {};

    const takenIds = new Set<string>();
    const nodes = (Array.isArray(raw.nodes) ? raw.nodes : []).filter(isObject).flatMap(
        (n, i): FlowNode[] => {
            const kind = NODE_KINDS.find((k) => k === n.kind);
            const nodeId = str(n.id, '') || `node-${i + 1}`;
            if (!kind || takenIds.has(nodeId)) return [];
            takenIds.add(nodeId);
            const position = isObject(n.position) ? n.position : {};
            return [
                {
                    id: nodeId,
                    kind,
                    name: str(n.name, '') || defaultNodeName(kind),
                    // Laid out in a row when the file carries no coordinates, so a
                    // flow written by hand still opens as something readable.
                    position: {x: num(position.x, 80 + i * 260), y: num(position.y, 200)},
                    config: parseConfig(kind, n.config),
                },
            ];
        },
    );

    const byId = new Map(nodes.map((n) => [n.id, n]));
    const portsOf = new Map(nodes.map((n) => [n.id, new Set(outputPorts(n).map((p) => p.id))]));
    const takenEdges = new Set<string>();
    /** Each port that has its edge, as `<source>\n<sourceHandle>`. */
    const takenPorts = new Set<string>();
    const edges = (Array.isArray(raw.edges) ? raw.edges : []).filter(isObject).flatMap(
        (e): FlowEdge[] => {
            const source = str(e.source, '');
            const sourceHandle = str(e.sourceHandle, '');
            const target = str(e.target, '');
            const targetNode = byId.get(target);
            if (!portsOf.get(source)?.has(sourceHandle)) return [];
            if (!targetNode || !hasInput(targetNode.kind)) return [];
            const id = str(e.id, '') || edgeId(source, sourceHandle, target);
            const port = `${source}\n${sourceHandle}`;
            if (takenEdges.has(id) || takenPorts.has(port)) return [];
            takenEdges.add(id);
            takenPorts.add(port);
            return [{id, source, sourceHandle, target}];
        },
    );

    return {
        id,
        name: str(raw.name, '').trim() || fallbackName,
        nodes,
        edges,
        updatedAt: new Date().toISOString(),
    };
}
