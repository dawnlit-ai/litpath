import { randomUUID } from 'node:crypto';
import { currentWorkspace, sharedWatermarkFile, watermarkFile } from '../paths';
import { readJson, writeJson } from '../store/jsonFile';
import { getFlow, listFlows } from '../store/flowStore';
import { workspaceSchemas } from '../store/schemaStore';
import { getSettings } from '../store/settingsStore';
import {
    checkSlots,
    EMAIL_SLOT,
    findInput,
    findTriggers,
    type Flow,
    type FlowNode,
    folderLabel,
    isSubflow,
    requires,
    soleFolder,
    triggerConfig,
    type TriggerConfig,
} from '@shared/flow';
import type { EmailEnvelope, Run } from '@shared/trace';
import { CONCURRENT_RUNS_RANGE, type EngineStatus } from '@shared/settings';
import { errorMessage } from '@shared/util';
import * as outlook from '../outlook/bridge';
import { getRun } from '../store/traceStore';
import { executeRun } from './engine';
import { DROPPED, reviewRun } from './monitor';
import { rewind, type Rewound } from './rewind';
import { log } from '../log';

/**
 * Polls each trigger's mailbox (Outlook offers no push) and queues a run per new
 * email. Runs overlap up to the cap in Settings, but never two of one flow: its
 * mail is handled in arrival order.
 */

interface Watermark {
    /** Emails already handled, by `mailKey`, newest last. Bounded so the file stays small. */
    seen: string[];
    /** False until the first poll has established a baseline for this trigger. */
    primed: boolean;
    /** What `seen` holds. Set by the poll that primes the mark. */
    keyedBy?: KeyedBy;
    /** What the mailbox was read through; absent for Outlook. The two give one email different ids. */
    source?: 'gmail';
    /** When the newest email seen came in, for telling what is new once the mailbox is read through the other. */
    newest?: string;
}

/**
 * How a trigger recognises an email it has seen. Outlook rewrites the entry id
 * when mail moves, and mail filed from one watched folder into another would be
 * new again, so a trigger reading more than one folder keys by sender, time and
 * subject instead.
 */
type KeyedBy = 'entryId' | 'message';

const keyedByFor = (config: TriggerConfig): KeyedBy => (soleFolder(config) === null ? 'message' : 'entryId');

function mailKey(email: EmailEnvelope, keyedBy: KeyedBy): string {
    return keyedBy === 'entryId'
        ? email.ref.entryId
        : [email.senderEmail.toLowerCase(), email.receivedTime, email.subject].join('\n');
}

/** Keyed per trigger, not per flow: two triggers watch two folders separately. */
type Watermarks = Record<string, Watermark>;

const markKey = (flowId: string, nodeId: string): string => `${flowId}:${nodeId}`;

const SEEN_LIMIT = 500;

/** How a trigger is named in the console: which flow, which node. */
const where = (flow: Flow, node: FlowNode): string => `${flow.name} / ${node.name}`;

/** One trigger node, with the flow it belongs to and its config already narrowed. */
interface WatchedTrigger {
    flow: Flow;
    node: FlowNode;
    config: TriggerConfig;
}

/** A flow's triggers, whether or not they name a mailbox yet. */
function triggersOf(flow: Flow): WatchedTrigger[] {
    return findTriggers(flow).flatMap((node) => {
        const config = triggerConfig(node);
        return config ? [{flow, node, config}] : [];
    });
}

const namesMailbox = (t: WatchedTrigger): boolean => t.config.account.trim() !== '';

/** A run under way: what stops it, and the flow whose turn it holds. */
interface ActiveRun {
    controller: AbortController;
    flowId: string;
}

interface QueueItem {
    /** Minted at queue time, so the caller can cancel or look up the run before it starts. */
    runId: string;
    flow: Flow;
    /** The trigger the email arrived at, and where its run starts — unless it continues an earlier run. */
    startNodeId: string;
    email: EmailEnvelope;
    trigger: 'poll' | 'manual';
    /** The earlier run this one continues, wound back to the pass it picks up at. */
    continuing?: Rewound;
    /** A sub-flow run on its own, from its Input: what it is given. */
    inputs?: Record<string, unknown>;
}

/** An earlier run wound back to one of its passes, checked against the flow as it now is. */
export interface Continuation {
    run: Run;
    flow: Flow;
    rewound: Rewound;
}

/** A queued email, as the console names one that leaves the queue without running. */
const queuedDetail = (item: QueueItem): string =>
    `${item.flow.name} · from ${item.email.senderEmail} · received ${item.email.receivedTime}`;

/** A run that has an id but no trace yet, and what it is waiting for. */
export interface QueuedRun {
    runId: string;
    flowId: string;
    flowName: string;
    trigger: 'poll' | 'manual';
    email: EmailEnvelope;
    /** 1 is next, among those whose flow is free. */
    position: number;
    waitingFor: string;
}

/**
 * What cancelling did. `review-stopped` stopped the monitor's review of a run
 * that had already ended. `unknown` most likely means the run already finished.
 */
export type CancelOutcome = 'stopping' | 'dequeued' | 'review-stopped' | 'unknown';

export class Watcher {
    /** Runs while any flow is switched on. */
    private timer: NodeJS.Timeout | null = null;
    /** Flows switched on. Not persisted: after a relaunch, nothing polls until asked. */
    private flowIds = new Set<string>();
    private queue: QueueItem[] = [];
    private polling = false;
    private active = new Map<string, ActiveRun>();
    /**
     * Runs that have ended and that the AI monitor is reviewing, by run id. They
     * hold no slot and no flow's turn: the next email does not wait for a review.
     */
    private reviews = new Map<string, AbortController>();
    private lastPollAt?: string;
    private lastError?: string;
    private lastPollPerTrigger = new Map<string, number>();

    // ── Lifecycle ──────────────────────────────────────────────────────────

    constructor(
        private readonly onRun: (run: Run) => void,
        private readonly onStatus: () => void,
    ) {
    }

    /**
     * Switch one flow on. Refused while polling is off in Settings, for a flow
     * with no trigger that names a mailbox, and for one with a node that reads a
     * slot some path to it never fills.
     */
    start(flowId: string): EngineStatus {
        const flow = getFlow(flowId);
        if (!flow) throw new Error(`No flow ${flowId}`);
        if (this.flowIds.has(flowId)) return this.status();
        if (!getSettings().pollingEnabled) {
            log.warn('watcher', `Not watching ${flow.name}: polling is switched off in Settings`);
            throw new Error('Polling is switched off in Settings.');
        }
        if (isSubflow(flow)) {
            throw new Error(`"${flow.name}" is a sub-flow: it starts at an Input, and the flows that run it run it.`);
        }
        const triggers = triggersOf(flow);
        const polled = triggers.filter(namesMailbox);
        if (polled.length === 0) {
            throw new Error(
                triggers.length === 0
                    ? `"${flow.name}" has no trigger, so there is nothing to watch.`
                    : `No trigger in "${flow.name}" names a mailbox yet.`,
            );
        }
        // With every flow, so a sub-flow it runs is checked too.
        const unfilled = checkSlots(flow, workspaceSchemas(), listFlows()).issues.filter(
            (issue) => issue.severity === 'error',
        );
        if (unfilled.length > 0) {
            throw new Error(`Not watching "${flow.name}": ${unfilled.map((issue) => issue.message).join(' ')}`);
        }
        this.lastError = undefined;
        this.flowIds.add(flowId);
        // A fixed tick; each trigger's own pollSeconds decides when its turn comes.
        this.timer ??= setInterval(() => void this.poll(), 15_000);
        log.info('watcher', `Started watching ${flow.name}: ${polled.length} mailbox(es)`);
        for (const {node} of triggers.filter((t) => !namesMailbox(t))) {
            log.warn('watcher', `${where(flow, node)} names no mailbox, so it is not polled`);
        }
        void this.poll();
        this.onStatus();
        return this.status();
    }

    /** Switch one flow off. A run of it already under way is left to finish. */
    stop(flowId: string): EngineStatus {
        if (!this.flowIds.delete(flowId)) return this.status();
        log.info('watcher', `Stopped watching ${getFlow(flowId)?.name ?? flowId}`);
        this.dropQueued((item) => item.flow.id === flowId);
        this.stopTimerIfIdle();
        this.onStatus();
        return this.status();
    }

    /**
     * Switch every flow off, as closing the last window and opening another
     * workspace do. Reviews under way go unwritten: their runs are the old workspace's.
     */
    stopAll(): void {
        if (this.flowIds.size > 0) log.info('watcher', 'Stopped watching every flow');
        this.flowIds.clear();
        this.dropQueued(() => true);
        this.dropReviews();
        this.stopTimerIfIdle();
        this.onStatus();
    }

    /**
     * Before runs are deleted: stop the monitor's reviews of them, writing nothing,
     * so none brings back a run that is gone. Every review, without ids.
     */
    dropReviews(runIds?: string[]): void {
        let dropped = false;
        for (const [runId, controller] of this.reviews) {
            if (runIds && !runIds.includes(runId)) continue;
            controller.abort(DROPPED);
            this.reviews.delete(runId);
            dropped = true;
        }
        if (dropped) this.onStatus();
    }

    status(): EngineStatus {
        const watching = this.watchedTriggers().map(({flow, node, config}) => ({
            flowId: flow.id,
            flowName: flow.name,
            nodeId: node.id,
            nodeName: node.name,
            account: config.account,
            folders: folderLabel(config),
        }));
        return {
            running: this.timer !== null,
            flowIds: [...this.flowIds],
            watching,
            lastPollAt: this.lastPollAt,
            lastError: this.lastError,
            activeRunIds: [...this.active.keys()],
            queuedRunIds: this.queue.map((item) => item.runId),
            reviewingRunIds: [...this.reviews.keys()],
        };
    }

    /** Queued runs in order, and what each is waiting for. They have ids but no trace yet. */
    queued(): QueuedRun[] {
        const busy = new Set(this.active.values().map((run) => run.flowId));
        return this.queue.map((item, index) => {
            const behindItsFlow =
                busy.has(item.flow.id) || this.queue.slice(0, index).some((ahead) => ahead.flow.id === item.flow.id);
            return {
                runId: item.runId,
                flowId: item.flow.id,
                flowName: item.flow.name,
                trigger: item.trigger,
                email: item.email,
                position: index + 1,
                waitingFor: behindItsFlow
                    ? 'another run of this flow to finish'
                    : `a free slot: ${this.active.size} of ${this.limit()} runs are under way`,
            };
        });
    }

    /** Abort a run under way, remove one still queued, or stop the monitor's review of one that has ended. */
    cancel(runId: string): CancelOutcome {
        const active = this.active.get(runId);
        if (active) {
            active.controller.abort();
            return 'stopping';
        }
        const review = this.reviews.get(runId);
        if (review) {
            review.abort();
            return 'review-stopped';
        }
        const index = this.queue.findIndex((item) => item.runId === runId);
        const item = this.queue[index];
        if (!item) return 'unknown';
        this.queue.splice(index, 1);
        // A polled email was marked seen when queued, so it won't come back: a warning, as in `dropQueued`.
        const subject = `"${item.email.subject || '(no subject)'}"`;
        const detail = queuedDetail(item);
        if (item.trigger === 'poll') log.warn('watcher', `Cancelled before it started, not run: ${subject}`, {detail});
        else log.info('run', `Cancelled before it started: ${subject} (test)`, {detail});
        this.onStatus();
        return 'dequeued';
    }

    /** Whether this run is under way or waiting its turn: its trace is still being written. */
    isRunPending(runId: string): boolean {
        return this.active.has(runId) || this.queue.some((item) => item.runId === runId);
    }

    /**
     * Before a flow is deleted: throws while a run of it is under way, and
     * cancels its queued runs. Returns how many were cancelled.
     */
    clearForRemoval(flowId: string): number {
        if (this.active.values().some((run) => run.flowId === flowId)) {
            throw new Error(
                'A run of this flow is in progress, so the flow cannot be deleted until the run finishes or is cancelled.',
            );
        }
        if (this.flowIds.delete(flowId)) {
            this.stopTimerIfIdle();
            this.onStatus();
        }
        const queued = this.queue.filter((item) => item.flow.id === flowId);
        for (const item of queued) this.cancel(item.runId);
        return queued.length;
    }

    /**
     * Queue a run of a chosen email from a chosen trigger, bypassing the
     * watermark. Returns the id the run will have.
     */
    enqueueManual(flowId: string, nodeId: string, email: EmailEnvelope): string {
        const flow = getFlow(flowId);
        if (!flow) throw new Error(`No flow ${flowId}`);
        const node = flow.nodes.find((n) => n.id === nodeId);
        if (!triggerConfig(node)) throw new Error(`No trigger ${nodeId} in ${flow.name}`);
        const runId = randomUUID();
        this.queue.push({runId, flow, startNodeId: nodeId, email, trigger: 'manual'});
        this.pump();
        return runId;
    }

    /**
     * Queue a run of a sub-flow on its own, from its Input, on `email` and
     * the slots it is given — as a test, as any run not started by a poll is.
     * Returns the id the run will have.
     */
    enqueueSubflow(flowId: string, email: EmailEnvelope, inputs: Record<string, unknown>): string {
        const flow = getFlow(flowId);
        if (!flow) throw new Error(`No flow ${flowId}`);
        const input = findInput(flow);
        if (!input) throw new Error(`“${flow.name}” has no Input, so it is no sub-flow to run on its own.`);
        const runId = randomUUID();
        this.queue.push({runId, flow, startNodeId: input.id, email, trigger: 'manual', inputs});
        this.pump();
        return runId;
    }

    /**
     * Queue a run that continues an earlier one from its pass `seq`: the passes
     * before it are carried over with the slots they filled, and that pass's node,
     * and the flow from it on, run again as the flow now is. A new run, like a test
     * run: the earlier one is left as it was, and a Send in it never sends.
     *
     * Everything that can be told from the trace and the flow is checked before
     * Outlook is asked for the email, which it may have to find again: the run
     * filed it, most likely, on its way to its end.
     */
    async continueRun(runId: string, seq: number): Promise<{ runId: string; rewound: Rewound }> {
        const continuation = this.windBack(runId, seq);
        const email = await outlook.refind(continuation.run.email);
        return {runId: this.enqueueContinuation(continuation, email), rewound: continuation.rewound};
    }

    /** The checks `continueRun` makes before it asks Outlook anything, and the run wound back. */
    windBack(runId: string, seq: number): Continuation {
        if (this.isRunPending(runId)) {
            throw new Error('That run is still in progress. Let it finish, or cancel it, before continuing it.');
        }
        const run = getRun(runId);
        if (!run) throw new Error(`There is no run "${runId}".`);
        const flow = getFlow(run.flowId);
        if (!flow) throw new Error(`“${run.flowName}”, the flow it ran in, has been deleted.`);
        const rewound = rewind(run, seq);
        const node = flow.nodes.find((n) => n.id === rewound.topNodeId);
        if (!node) {
            const what = rewound.inside ? 'the Sub-flow node it ran inside' : `${rewound.nodeName}, the node pass ${seq} ran`;
            throw new Error(`${what} is no longer in “${flow.name}”.`);
        }
        // Into a sub-flow: each one on the way still has the node the run goes in or picks up at.
        let caller: FlowNode = node;
        for (let resume = rewound.inside; resume; resume = resume.inside) {
            const subId = caller.config.kind === 'subflow' ? caller.config.flow : '';
            const sub = subId ? getFlow(subId) : null;
            if (!sub) throw new Error(`${caller.name} no longer runs the sub-flow pass ${seq} ran in.`);
            const next = sub.nodes.find((n) => n.id === resume?.nodeId);
            if (!next) throw new Error(`The node pass ${seq} ran, or a Sub-flow node on the way to it, is no longer in “${sub.name}”.`);
            caller = next;
        }
        const unfilled = requires(node).filter((name) => name !== EMAIL_SLOT.name && !(name in rewound.data));
        if (unfilled.length > 0) {
            throw new Error(
                `${node.name} reads ${unfilled.map((n) => `"${n}"`).join(', ')}, which the passes before pass ${seq} did not fill.`,
            );
        }
        return {run, flow, rewound};
    }

    /** Queue a run wound back by `windBack`, with its email as Outlook now has it. Returns the new run's id. */
    enqueueContinuation({run, flow, rewound}: Continuation, email: EmailEnvelope): string {
        // The trigger it came in by, for whether the AI monitor reviews it, if that trigger is still there.
        const trigger = flow.nodes.find((n) => n.id === run.path[0] && triggerConfig(n));
        const runId = randomUUID();
        this.queue.push({
            runId,
            flow,
            startNodeId: trigger?.id ?? rewound.nodeId,
            email,
            trigger: 'manual',
            continuing: rewound,
        });
        this.pump();
        return runId;
    }

    private stopTimerIfIdle(): void {
        if (this.flowIds.size > 0 || !this.timer) return;
        clearInterval(this.timer);
        this.timer = null;
    }

    /**
     * A polled email was marked seen when it was queued, so one dropped here is
     * never picked up again. Worth a line each: only a test run brings it back.
     */
    private dropQueued(which: (item: QueueItem) => boolean): void {
        for (const item of this.queue.filter(which)) {
            log.warn('watcher', `Dropped from the queue, not run: "${item.email.subject}"`, {detail: queuedDetail(item)});
        }
        this.queue = this.queue.filter((item) => !which(item));
    }

    /** Every trigger in the open workspace's flows, whether or not it names a mailbox yet. */
    private triggers(): WatchedTrigger[] {
        return listFlows().flatMap(triggersOf);
    }

    /** Those a poll reads: in a flow switched on, and naming a mailbox. */
    private watchedTriggers(): WatchedTrigger[] {
        return this.triggers().filter((t) => this.flowIds.has(t.flow.id) && namesMailbox(t));
    }

    private async poll(): Promise<void> {
        if (this.polling) return;
        this.polling = true;
        try {
            // Its folder gone, the workspace has no triggers to poll and no marks to drop.
            if (!currentWorkspace()) return;
            // Written back to the file read, though another workspace be open by the
            // time Outlook has answered. A workspace with no file yet picks its marks
            // up from the one all workspaces shared before each had its own.
            const marksFile = watermarkFile();
            const marks =
                readJson<Watermarks | null>(marksFile, null) ?? readJson<Watermarks>(sharedWatermarkFile(), {});
            let changed = false;

            const triggers = this.triggers();

            // A trigger the user has since deleted leaves its mark behind; dropped
            // here so the file tracks the canvas rather than growing with every edit.
            const live = new Set(triggers.map((t) => markKey(t.flow.id, t.node.id)));
            for (const key of Object.keys(marks)) {
                if (live.has(key)) continue;
                delete marks[key];
                changed = true;
            }

            for (const trigger of triggers) {
                const {flow, node, config} = trigger;
                if (!this.flowIds.has(flow.id) || !namesMailbox(trigger)) continue;
                const key = markKey(flow.id, node.id);

                const due = (this.lastPollPerTrigger.get(key) ?? 0) + config.pollSeconds * 1000;
                if (Date.now() < due) continue;
                this.lastPollPerTrigger.set(key, Date.now());

                let emails: EmailEnvelope[];
                try {
                    emails = await outlook.readScope(config, config.lookbackDays, config.maxPerPoll);
                    this.lastError = undefined;
                } catch (e) {
                    this.lastError = `${where(flow, node)}: ${errorMessage(e)}`;
                    log.error('watcher', `Poll failed at ${this.lastError}`);
                    continue;
                }
                // Switched off while Outlook answered: left unmarked, for when it is back on.
                if (!this.flowIds.has(flow.id)) continue;

                const mark: Watermark = marks[key] ?? {seen: [], primed: false};
                const keyedBy = keyedByFor(config);
                const idOf = (email: EmailEnvelope): string => mailKey(email, keyedBy);
                // Switching a trigger between one folder and several changes what its
                // marks are keys of, so none of the old ones would match.
                const rekeyed = mark.primed && mark.keyedBy !== keyedBy;
                // As does reading its mailbox through Gmail rather than Outlook, or back. What
                // came in since the newest email seen is still new, whichever it is read through.
                const source = outlook.isGmail(config.account) ? 'gmail' : undefined;
                const moved = mark.primed && mark.source !== source;
                const newest = emails.reduce((latest, e) => (e.receivedTime > latest ? e.receivedTime : latest), mark.newest ?? '');
                if (moved && !rekeyed && mark.newest !== undefined) {
                    const before = emails.filter((e) => e.receivedTime <= mark.newest!);
                    mark.seen = before.map(idOf).slice(-SEEN_LIMIT);
                    changed = true;
                    log.info(
                        'watcher',
                        `${where(flow, node)}: ${config.account} is now read through ${outlook.mailApp(config.account)}. The ${before.length} email(s) from before are marked seen and not run; ${emails.length - before.length} came in since`,
                        {detail: before.map((e) => `${e.receivedTime}  ${e.subject}`).join('\n') || undefined},
                    );
                }
                const seen = new Set(mark.seen);

                // The first poll (or one after re-keying) only records a baseline, so
                // switching a flow on doesn't run every email already there.
                if ((!mark.primed && !config.processBacklogOnStart) || rekeyed || (moved && mark.newest === undefined)) {
                    mark.seen = emails.map(idOf).slice(-SEEN_LIMIT);
                    mark.primed = true;
                    mark.keyedBy = keyedBy;
                    mark.source = source;
                    mark.newest = newest;
                    marks[key] = mark;
                    changed = true;
                    // The one poll that sees mail and starts nothing, on purpose — and
                    // the first place to look when an email already there never ran.
                    const why = rekeyed
                        ? `now ${keyedBy === 'message' ? 'watches more than one folder' : 'watches one folder'}`
                        : moved
                            ? `${config.account} is now read through ${outlook.mailApp(config.account)}`
                            : 'first look';
                    log.info(
                        'watcher',
                        `${where(flow, node)}: ${why}, so the ${emails.length} email(s) already there are marked seen and not run`,
                        {detail: emails.map((e) => `${e.receivedTime}  ${e.subject}`).join('\n') || undefined},
                    );
                    continue;
                }

                // Oldest first, so a backlog is processed in the order it arrived. Kept
                // to one run per key: a mailbox can hold two copies of one message.
                const fresh = emails
                    .filter((e) => {
                        const id = idOf(e);
                        if (seen.has(id)) return false;
                        seen.add(id);
                        return true;
                    })
                    .toReversed();
                if (fresh.length === 0) {
                    log.debug('watcher', `${where(flow, node)}: nothing new in ${emails.length} email(s)`);
                } else if (fresh.length >= config.maxPerPoll) {
                    // A poll reads only the newest few. When every one of them is new,
                    // older mail may have arrived behind them, where no later poll looks.
                    log.warn(
                        'watcher',
                        `${where(flow, node)}: all ${fresh.length} email(s) read were new, so more may have arrived than one poll takes. Raise Max / poll, or poll more often.`,
                    );
                }
                for (const email of fresh) {
                    log.info('watcher', `${where(flow, node)}: new email "${email.subject}" from ${email.senderEmail}`);
                    mark.seen.push(idOf(email));
                    this.queue.push({
                        runId: randomUUID(),
                        flow,
                        startNodeId: node.id,
                        email,
                        trigger: 'poll',
                    });
                }
                if (fresh.length > 0) {
                    mark.seen = mark.seen.slice(-SEEN_LIMIT);
                    changed = true;
                }
                if (mark.newest !== newest) changed = true;
                mark.primed = true;
                mark.keyedBy = keyedBy;
                mark.source = source;
                mark.newest = newest;
                marks[key] = mark;
            }

            // Persisted before the runs execute: a crash mid-run must not reprocess
            // the same email on the next launch.
            if (changed) writeJson(marksFile, marks);
            this.lastPollAt = new Date().toISOString();
            this.onStatus();
            this.pump();
        } finally {
            this.polling = false;
        }
    }

    // ── Execution ──────────────────────────────────────────────────────────

    /** How many runs may be under way at once: the Settings cap, clamped to its range. */
    private limit(): number {
        const {min, max} = CONCURRENT_RUNS_RANGE;
        const wanted = Math.trunc(getSettings().maxConcurrentRuns);
        return Number.isFinite(wanted) ? Math.min(max, Math.max(min, wanted)) : min;
    }

    /**
     * Start whatever the cap allows. Order is kept per flow: an item whose flow is
     * busy is skipped rather than holding up other flows behind it.
     */
    private pump(): void {
        let started = false;
        while (this.active.size < this.limit()) {
            const busy = new Set(this.active.values().map((run) => run.flowId));
            const next = this.queue.findIndex((item) => !busy.has(item.flow.id));
            // Everything left belongs to a flow that is running; its turn comes
            // when that run finishes and pumps again.
            if (next === -1) break;

            const item = this.queue[next];
            if (!item) break;
            this.queue.splice(next, 1);

            const controller = new AbortController();
            // Registered here rather than inside `execute`, so the next turn of
            // this loop counts the run and the cap holds.
            this.active.set(item.runId, {controller, flowId: item.flow.id});
            void this.execute(item, controller);
            started = true;
        }
        if (started) this.onStatus();
    }

    /** One run, start to finish. Never throws: the caller is nobody. */
    private async execute(item: QueueItem, controller: AbortController): Promise<void> {
        const runId = item.runId;
        const subject = `"${item.email.subject || '(no subject)'}"`;
        const test = item.trigger === 'manual' ? ' (test)' : '';
        const from = item.continuing;
        log.info(
            'run',
            from
                ? `Continued ${subject} in ${item.flow.name} from ${from.nodeName}, pass ${from.seq} of run ${from.runId}${test}`
                : `Started ${subject} in ${item.flow.name}${test}`,
            {runId},
        );
        // Read from the flow the run reads, so the run and its review agree on what the trigger said.
        const monitor = triggerConfig(item.flow.nodes.find((n) => n.id === item.startNodeId))?.monitor === true;
        if (monitor) log.info('monitor', `Watching ${subject}, to review it once it ends`, {runId});
        try {
            const run = await executeRun({
                runId,
                flow: item.flow,
                startNodeId: item.startNodeId,
                email: item.email,
                trigger: item.trigger,
                monitor,
                continuing: item.continuing,
                inputs: item.inputs,
                signal: controller.signal,
                onUpdate: (update) => this.onRun(update),
            });
            const tally = `${run.passes.length} pass(es)`;
            if (run.status === 'failed') {
                log.error('run', `Failed ${subject}: ${run.error ?? 'no reason recorded'}`, {
                    runId,
                    detail: tally,
                });
            } else {
                // A path that ran off an unconnected port still completes, and says
                // so in `error`; that sentence is worth keeping here too.
                log.info('run', `Finished ${subject}: ${run.disposition ?? 'completed'} · ${tally}`, {
                    runId,
                    detail: run.error,
                });
            }
            if (run.monitor) {
                const skip = controller.signal.aborted
                    ? 'the run was cancelled'
                    : run.passes.length === 0
                        ? 'the run never reached a node'
                        : undefined;
                this.review(run, item.flow, skip);
            }
        } catch (e) {
            this.lastError = errorMessage(e);
            log.error('run', `${subject} could not run: ${this.lastError}`, {runId});
        } finally {
            this.active.delete(runId);
            this.onStatus();
            this.pump();
        }
    }

    /**
     * The monitor's review of a run that has ended, started without waiting for it:
     * the run's slot and its flow's turn are already free for the next email.
     */
    private review(run: Run, flow: Flow, skip: string | undefined): void {
        const controller = new AbortController();
        this.reviews.set(run.id, controller);
        // Before the run says it is being reviewed, so the window never sees a
        // review with none under way, which is how it knows one cut off by a close.
        this.onStatus();
        void reviewRun({run, flow, skip, signal: controller.signal, onUpdate: (update) => this.onRun(update)}).finally(
            () => {
                // A dropped review is already out of the map, and another may since hold its id.
                if (this.reviews.get(run.id) !== controller) return;
                this.reviews.delete(run.id);
                this.onStatus();
            },
        );
    }
}
