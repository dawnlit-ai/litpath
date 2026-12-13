import {
    EMAIL_SLOT,
    findInput,
    type Flow,
    type FlowNode,
    inputSlots,
    isSubflow,
    outputPorts,
    requires,
    returnPort,
    type SubflowConfig,
} from '@shared/flow';
import {
    type EmailEnvelope,
    everyPass,
    now,
    type Pass,
    type PassUnderWay,
    type Run,
    type TraceEvent,
} from '@shared/trace';
import { errorMessage } from '@shared/util';
import { executeNode, type NodeOutcome } from './nodes';
import { carryOver, lastCarried, type Resume, type Rewound } from './rewind';
import { runScratchDir } from '../paths';
import { workspaceSchemas } from '../store/schemaStore';
import { getFlow } from '../store/flowStore';
import { indexRun, saveRun } from '../store/traceStore';

/** Walks one email through one flow: each node picks one output port, and the engine follows its one edge. */

/** A run that visits more nodes than this is looping; stop and say so. Its sub-flows' passes count. */
const MAX_PASSES = 64;

/** Sub-flows deeper than this are running each other in a loop, which the canvas flags but a test run can still reach. */
const MAX_DEPTH = 8;

/**
 * How walking one flow ended. A sub-flow comes to a Return, or, like the run's
 * own flow, to an end: a Terminal, a port with no wire, or a failure. Being
 * stopped — cancelled, or looping — ends the whole run, at any depth.
 */
type WalkEnd =
    | { how: 'returned'; node: FlowNode }
    | { how: 'terminal' }
    | { how: 'unconnected'; message: string }
    | { how: 'failed'; message: string }
    | { how: 'stopped'; message: string };

/** One flow being walked: the run's own, or a sub-flow that a Sub-flow node in it runs. */
interface Frame {
    flow: Flow;
    start: FlowNode;
    /** The slots this flow's nodes read and fill: a sub-flow's own, holding only what it was given. */
    data: Record<string, unknown>;
    /** Where its passes go: the run's, or the Sub-flow node's pass's. */
    passes: Pass[];
    /** The run's own flow, whose path the canvas draws. */
    top: boolean;
    /** Where the edges it takes go: the run's, or the Sub-flow node's pass's. */
    edges: string[];
    /** The Sub-flow nodes it is inside, as `<id>/` each, which tell its nodes apart in the app's records. */
    keyPrefix: string;
    depth: number;
    /** A continued run's way back into the sub-flow its start, a Sub-flow node, ran: where in it the run picks up. */
    resume?: Resume;

    /** Shows the pass under way in this flow, or that none is. */
    setCurrent(pass: PassUnderWay | undefined): void;
}

/** How often a node at work is sent to the window, and written to disk, as its events and text come in. */
const SEND_MS = 200;
const SAVE_MS = 1_000;

/** Calls `fn` once, `ms` after the first ask since it last ran, however often it is asked meanwhile. */
function throttled(ms: number, fn: () => void): { ask(): void; cancel(): void } {
    let timer: NodeJS.Timeout | null = null;
    return {
        ask: () => {
            timer ??= setTimeout(() => {
                timer = null;
                fn();
            }, ms);
        },
        cancel: () => {
            if (timer) clearTimeout(timer);
            timer = null;
        },
    };
}

export interface RunRequest {
    /** Minted by the caller, so a run is cancellable before its first pass lands. */
    runId: string;
    flow: Flow;
    /** The trigger this run starts from — a flow may have several. */
    startNodeId: string;
    email: EmailEnvelope;
    trigger: 'poll' | 'manual';
    /** Whether the AI monitor is brought in: the run carries it from the start, and it reviews the run once it ends. */
    monitor?: boolean;
    /**
     * An earlier run wound back to one of its passes, which this run continues:
     * it starts with the passes before that one and the slots they filled, and
     * at that pass's node rather than at `startNodeId`.
     */
    continuing?: Rewound;
    /**
     * A sub-flow run on its own, from its Input at `startNodeId`: what it is
     * given, as a Sub-flow node would give it.
     */
    inputs?: Record<string, unknown>;
    signal: AbortSignal;

    /** Called at the start and end of every pass, and a few times a second while a node works, so the UI can follow live. */
    onUpdate(run: Run): void;
}

export async function executeRun(request: RunRequest): Promise<Run> {
    const {runId, flow, startNodeId, email, trigger, signal, continuing} = request;
    const scratchDir = runScratchDir(runId);
    let carried: Pick<Rewound, 'passes' | 'data' | 'inside'> = {passes: [], data: {...(request.inputs ?? {})}};
    let carryFailed: string | undefined;
    if (continuing) {
        try {
            carried = carryOver(continuing, scratchDir);
        } catch (e) {
            carryFailed = `Could not bring over the files of run ${continuing.runId}: ${errorMessage(e)}`;
        }
    }
    const run: Run = {
        id: runId,
        flowId: flow.id,
        flowName: flow.name,
        startedAt: now(),
        status: 'running',
        trigger,
        email,
        path: continuing ? [...continuing.path] : [],
        edgePath: continuing ? [...continuing.edgePath] : [],
        passes: carried.passes,
        data: carried.data,
        ...(request.monitor ? {monitor: {state: 'watching', findings: [], events: []}} : {}),
        ...(continuing
            ? {
                continuedFrom: {
                    runId: continuing.runId,
                    seq: continuing.seq,
                    nodeId: continuing.nodeId,
                    nodeName: continuing.nodeName,
                },
            }
            : {}),
    };
    const {data} = run;

    // Per event would be hundreds of redraws and writes for one agent streaming its
    // reply; these catch up a few times a second, and the pass boundary at once.
    const send = throttled(SEND_MS, () => request.onUpdate(run));
    const save = throttled(SAVE_MS, () => saveRun(run));

    const publish = (): void => {
        send.cancel();
        save.cancel();
        saveRun(run);
        request.onUpdate(run);
    };

    const finish = (status: Run['status'], error?: string): Run => {
        send.cancel();
        save.cancel();
        delete run.current;
        run.status = status;
        run.endedAt = now();
        if (error) run.error = error;
        saveRun(run);
        indexRun(run);
        request.onUpdate(run);
        return run;
    };

    if (carryFailed) return finish('failed', carryFailed);
    const start = flow.nodes.find((n) => n.id === (continuing?.topNodeId ?? startNodeId));
    if (!start) {
        return finish(
            'failed',
            continuing
                ? `${continuing.nodeName}, the node this run was to continue from, is no longer in the flow.`
                : 'The trigger this run started from is no longer in the flow.',
        );
    }

    publish();

    // Read once, as the run starts, so a schema or a sub-flow edited while it is
    // under way does not change it halfway.
    const schemas = workspaceSchemas();
    const called = calledFlows(flow);
    // A continued run numbers its own passes on from those it carries, as the run
    // it continues did: its sub-flows' passes included, which share the numbering.
    let seq = Math.max(0, ...everyPass(run.passes).map((pass) => pass.seq), lastCarried(carried.inside));
    /** The passes this run has made itself, at every depth, against MAX_PASSES. */
    let walked = 0;

    /** Walks one flow from `frame.start` until it ends, or, in a sub-flow, comes to a Return. */
    const walk = async (frame: Frame): Promise<WalkEnd> => {
        const {data} = frame;
        let current: FlowNode | undefined = frame.start;
        /** A continued run's way back into a sub-flow, which only its first node, a Sub-flow node, takes. */
        let entering = frame.resume;

        while (current) {
            if (signal.aborted) return {how: 'stopped', message: 'Cancelled.'};
            if (walked >= MAX_PASSES) {
                return {how: 'stopped', message: `Stopped after ${MAX_PASSES} passes — the flow loops back on itself.`};
            }

            const node: FlowNode = current;
            const events: TraceEvent[] = [];
            const startedAt = now();
            const resume = node.config.kind === 'subflow' ? entering : undefined;
            entering = undefined;
            walked += 1;
            // Its own, since the passes of a sub-flow it runs move `seq` on meanwhile. A
            // Sub-flow node's pass gone back into keeps its number, under its carried passes.
            const passSeq = resume ? resume.callSeq : ++seq;

            /** The half of a pass that is the same however the node ended. */
            const record = (outcome: Pick<Pass, 'status' | 'outPort' | 'summary' | 'error'>): Pass => ({
                seq: passSeq,
                nodeId: node.id,
                nodeKind: node.kind,
                nodeName: node.name,
                startedAt,
                endedAt: now(),
                events,
                ...outcome,
            });
            /** A pass is on the run's path only in the run's own flow, which is what the canvas draws. */
            const land = (pass: Pass): void => {
                frame.passes.push(pass);
                if (frame.top) run.path.push(node.id);
            };

            // The canvas refuses to watch a flow that would get here, but a test run
            // of one being drawn still can.
            const unfilled = requires(node).filter((name) => name !== EMAIL_SLOT.name && !(name in data));
            if (unfilled.length > 0) {
                const message = `${node.name} reads ${unfilled.map((n) => `"${n}"`).join(', ')}, which no node on this path filled.`;
                land(record({status: 'error', outPort: null, summary: message, error: message}));
                return {how: 'failed', message};
            }
            const underWay: PassUnderWay = {
                seq: passSeq,
                nodeId: node.id,
                nodeKind: node.kind,
                nodeName: node.name,
                startedAt,
                events,
            };
            frame.setCurrent(underWay);
            publish();

            let pass: Pass;
            /** How the run ends, when a sub-flow ended it rather than returning. */
            let ended: WalkEnd | undefined;
            /** The Return a sub-flow came to. */
            let returnedBy: string | undefined;
            try {
                let outcome: NodeOutcome;
                if (node.config.kind === 'subflow') {
                    const result = await runSubflow(frame, node, node.config, underWay, resume);
                    ({outcome, ended, returnedBy} = result);
                } else {
                    outcome = await executeNode({
                        runId,
                        flowId: flow.id,
                        nodeKey: `${frame.keyPrefix}${node.id}`,
                        node,
                        schemas,
                        email,
                        trigger,
                        data,
                        scratchDir,
                        signal,
                        onEvent: (event) => {
                            events.push(event);
                            save.ask();
                            send.ask();
                        },
                        // Asks for no write: the whole block lands in `events` a moment later.
                        onLive: (text) => {
                            underWay.live = text ?? undefined;
                            send.ask();
                        },
                    });
                }

                pass = record({
                    status: outcome.error ? 'error' : 'ok',
                    outPort: outcome.outPort,
                    summary: outcome.summary,
                    error: outcome.error,
                });
                // What an Input was given, so the sub-flow can be run again on it, or picked up inside.
                if (node.kind === 'subflow.input') outcome.provided = {...data};
                if (underWay.subflow) pass.subflow = underWay.subflow;
                if (underWay.children) pass.children = underWay.children;
                if (underWay.edgePath) pass.edgePath = underWay.edgePath;
                if (outcome.provided) {
                    pass.provided = outcome.provided;
                    Object.assign(data, outcome.provided);
                }
                if (outcome.disposition) run.disposition = outcome.disposition;
            } catch (e) {
                const message = errorMessage(e);
                pass = record({
                    status: 'error',
                    outPort: null,
                    summary: `${node.name} threw: ${message}`,
                    error: message,
                });
            }

            frame.setCurrent(undefined);
            land(pass);
            publish();

            if (ended) return ended;
            if (pass.error && pass.outPort === null) return {how: 'failed', message: pass.error};
            if (pass.outPort === null) {
                // A Return hands the run back to the flow that ran this one; a Terminal ends it.
                return node.kind === 'subflow.return' ? {how: 'returned', node} : {how: 'terminal'};
            }

            // A port that no longer exists means the config changed under an old edge —
            // worth saying out loud rather than silently ending the run.
            const ports = outputPorts(node);
            if (!ports.some((p) => p.id === pass.outPort)) {
                return {
                    how: 'failed',
                    message:
                        returnedBy !== undefined
                            ? `${node.name}'s sub-flow came to its Return ${returnedBy}, which ${node.name} has no port for yet. Update ${node.name} in the inspector.`
                            : `${node.name} chose port "${pass.outPort}", which it no longer has. Re-check the node's configuration.`,
                };
            }

            const edge = frame.flow.edges.find((e) => e.source === node.id && e.sourceHandle === pass.outPort);
            if (!edge) {
                const label = ports.find((p) => p.id === pass.outPort)?.label ?? pass.outPort;
                return {
                    how: 'unconnected',
                    message: `Path ends at ${node.name}: "${label}" is not connected to anything.`
                };
            }

            frame.edges.push(edge.id);
            current = frame.flow.nodes.find((n) => n.id === edge.target);
            if (!current) return {how: 'failed', message: `Edge ${edge.id} points at a node that no longer exists.`};
        }
        return {how: 'terminal'};
    };

    /**
     * Runs the sub-flow a Sub-flow node names, as part of this run: its passes go
     * under the node's, and it reads only the email and the slots it is given.
     * Leaves by the port of the Return it comes to, or by Error when it gets
     * nowhere; a Terminal in it, or the run being stopped, ends the whole run.
     * With `resume`, a continued run goes back into it where an earlier one was,
     * with the passes and slots it had there.
     */
    const runSubflow = async (
        frame: Frame,
        node: FlowNode,
        config: SubflowConfig,
        underWay: PassUnderWay,
        resume?: Resume,
    ): Promise<{ outcome: NodeOutcome; ended?: WalkEnd; returnedBy?: string }> => {
        const fail = (message: string): { outcome: NodeOutcome } => ({
            outcome: {outPort: 'error', summary: message, error: message},
        });
        if (!config.flow) return fail(`${node.name} runs no sub-flow yet.`);
        const sub = called.get(config.flow);
        if (!sub) return fail(`${node.name} runs a flow that is no longer in the workspace.`);
        underWay.subflow = {flowId: sub.id, flowName: sub.name};
        const input = findInput(sub);
        if (!input || input.config.kind !== 'subflow.input') {
            return fail(`“${sub.name}” has no Input, so ${node.name} cannot run it.`);
        }
        if (frame.depth >= MAX_DEPTH) {
            return fail(`“${sub.name}” would be ${MAX_DEPTH + 1} sub-flows deep: these flows run each other in a loop.`);
        }
        let start: FlowNode = input;
        // Gone back into: the slots it had, rather than what the node gives it now.
        const given: Record<string, unknown> = resume ? {...resume.data} : {};
        if (resume) {
            const at = sub.nodes.find((n) => n.id === resume.nodeId);
            if (!at) return fail(`The node of “${sub.name}” this run was to pick up at is no longer in it.`);
            start = at;
        } else {
            for (const slot of inputSlots(input.config)) {
                const from = config.inputs.find((m) => m.name === slot.name)?.from;
                if (!from || !(from in frame.data)) {
                    return fail(`${node.name} gives “${sub.name}” nothing for ${slot.name}.`);
                }
                given[slot.name] = frame.data[from];
            }
        }

        const children: Pass[] = resume ? [...resume.passes] : [];
        const edges: string[] = resume ? [...resume.edgePath] : [];
        underWay.children = children;
        underWay.edgePath = edges;
        const end = await walk({
            flow: sub,
            start,
            data: given,
            passes: children,
            top: false,
            edges,
            keyPrefix: `${frame.keyPrefix}${node.id}/`,
            depth: frame.depth + 1,
            resume: resume?.inside,
            setCurrent: (pass) => {
                if (pass) underWay.current = pass;
                else delete underWay.current;
            },
        });
        switch (end.how) {
            case 'returned': {
                const slots = end.node.config.kind === 'subflow.return' ? end.node.config.slots : [];
                const handed = Object.fromEntries(slots.filter((s) => s in given).map((s) => [s, given[s]]));
                return {
                    outcome: {
                        outPort: returnPort(end.node.id),
                        summary: `${sub.name} → ${end.node.name}`,
                        ...(config.output ? {provided: {[config.output]: handed}} : {}),
                    },
                    returnedBy: end.node.name,
                };
            }
            case 'failed':
            case 'unconnected':
                return fail(`In “${sub.name}”: ${end.message}`);
            case 'terminal':
                return {outcome: {outPort: null, summary: `${sub.name} ended the run at a Terminal`}, ended: end};
            case 'stopped':
                return {outcome: {outPort: null, summary: end.message, error: end.message}, ended: end};
        }
    };

    const end = await walk({
        flow,
        start,
        data,
        passes: run.passes,
        top: true,
        edges: run.edgePath,
        keyPrefix: '',
        depth: 0,
        resume: carried.inside,
        setCurrent: (pass) => {
            if (pass) run.current = pass;
            else delete run.current;
        },
    });
    switch (end.how) {
        case 'terminal':
            return finish('completed');
        case 'unconnected':
            run.disposition ??= 'unhandled';
            return finish('completed', end.message);
        case 'failed':
        case 'stopped':
            return finish('failed', end.message);
        case 'returned':
            // A sub-flow run on its own ends at its Return, as the flow running it would go on from it.
            if (isSubflow(flow)) {
                run.disposition = `returned ${end.node.name}`;
                return finish('completed');
            }
            return finish(
                'failed',
                `${end.node.name} hands back to a flow that runs this one, but this run started here, not in another flow.`,
            );
    }
}

/** Every flow a run of `flow` may come to through its Sub-flow nodes, at any depth, by id. */
function calledFlows(flow: Flow): Map<string, Flow> {
    const found = new Map<string, Flow>();
    const queue: Flow[] = [flow];
    for (let next = queue.shift(); next; next = queue.shift()) {
        for (const node of next.nodes) {
            if (node.config.kind !== 'subflow' || !node.config.flow || found.has(node.config.flow)) continue;
            // A flow running itself runs the version this run has, which the canvas flags anyway.
            const sub = node.config.flow === flow.id ? flow : getFlow(node.config.flow);
            if (!sub) continue;
            found.set(sub.id, sub);
            queue.push(sub);
        }
    }
    return found;
}
