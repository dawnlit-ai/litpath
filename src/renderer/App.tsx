import type { JSX } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    callersOf,
    checkSlots,
    findTriggers,
    type Flow,
    type FlowNode,
    isSubflow,
    NODE_KIND_META,
    NODE_KINDS,
    type Schemas,
    schemaUsers,
    syncCalls,
    triggerConfig,
} from '@shared/flow';
import type { RunFocus, SchemaSummary } from '@shared/ipc';
import { type EmailEnvelope, type Run, type RunSummary, subflowCalls, toSummary } from '@shared/trace';
import type { LogEntry } from '@shared/log';
import type { EngineStatus, SkillSummary } from '@shared/settings';
import { errorMessage } from '@shared/util';
import { ConfirmDialog, type Question } from './components/ConfirmDialog';
import { ConsolePanel, type ConsoleView, DEFAULT_CONSOLE_VIEW } from './components/ConsolePanel';
import { type CanvasHighlight, FlowCanvas, NODE_DRAG_TYPE } from './components/FlowCanvas';
import { Inspector, type SchemaShelf } from './components/Inspector';
import { Pane } from './components/Pane';
import { RenameFlowDialog } from './components/RenameFlowDialog';
import { RunsPanel } from './components/RunsPanel';
import { SettingsButton } from './components/SettingsButton';
import type { Library } from './components/SkillLibrary';
import { SubflowTestDialog } from './components/SubflowTestDialog';
import { TestRunDialog } from './components/TestRunDialog';
import { ThemeButton } from './components/ThemeButton';
import { WindowControls } from './components/WindowControls';
import { useErrorBanner } from './errorBanner';
import { time } from './format';
import { dataTokens } from './slotColors';

/** Matches what main keeps, so the window never holds lines main has let go. */
const LOG_LIMIT = 2_000;

/**
 * Entries in `seq` order, each once. A push normally lands past the end; only the
 * list fetched at boot can overlap pushes that arrived while it was on its way.
 */
function mergeLog(current: LogEntry[], incoming: LogEntry[]): LogEntry[] {
    const last = current.at(-1)?.seq ?? 0;
    const merged = incoming.every((e) => e.seq > last)
        ? [...current, ...incoming]
        : [...new Map([...current, ...incoming].map((e) => [e.seq, e])).values()].sort((a, b) => a.seq - b.seq);
    return merged.length > LOG_LIMIT ? merged.slice(-LOG_LIMIT) : merged;
}

const isProblem = (entry: LogEntry): boolean => entry.level === 'warn' || entry.level === 'error';

interface Props {
    /** The flow this window was opened for. Another arrives on `on.openFlow`. */
    initialFlowId: string;
    /** The run it was opened to show, if any. */
    initialFocus?: RunFocus;
}

export function App({initialFlowId, initialFocus}: Props): JSX.Element {
    const [flow, setFlow] = useState<Flow | null>(null);
    /** The open flow's file, for the rename dialog and the topbar's tooltip. */
    const [file, setFile] = useState<string | null>(null);
    /** What the open workspace is called, for the skill list. */
    const [workspaceName, setWorkspaceName] = useState('');
    const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
    const [skills, setSkills] = useState<SkillSummary[]>([]);
    /** The workspace's named schemas, shared by every flow in it. */
    const [schemaList, setSchemaList] = useState<SchemaSummary[]>([]);
    /** The workspace's other flows, for saying which of them an edit to a named schema reaches. */
    const [others, setOthers] = useState<Flow[]>([]);
    const [runs, setRuns] = useState<RunSummary[]>([]);
    const [selectedRun, setSelectedRun] = useState<Run | null>(null);
    const [status, setStatus] = useState<EngineStatus | null>(null);
    const [testing, setTesting] = useState(false);
    /** The dialog that runs a sub-flow on its own, open on a run and pass through it if it was asked from one. */
    const [subflowTest, setSubflowTest] = useState<{ initial?: RunFocus } | null>(null);
    /** Open while the flow is being renamed. */
    const [renaming, setRenaming] = useState(false);
    /** The question ConfirmDialog is showing, if any, and who awaits the answer. */
    const [question, setQuestion] = useState<Question | null>(null);
    const answering = useRef<((ok: boolean) => void) | null>(null);
    const [dockCollapsed, setDockCollapsed] = useState(false);
    const [dockTab, setDockTab] = useState<'runs' | 'console'>('runs');
    /**
     * On a sub-flow's canvas, which of the selected run's passes through it is
     * shown, by its Sub-flow node's pass: for a run that ran it more than once.
     * Kept with the run's id, so it lapses once another run is selected.
     */
    const [callFocus, setCallFocus] = useState<RunFocus | null>(null);
    const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
    const [consoleView, setConsoleView] = useState<ConsoleView>(DEFAULT_CONSOLE_VIEW);
    /** Warnings and errors logged since the console was last on screen. */
    const [unseenProblems, setUnseenProblems] = useState(0);
    /** Read by the push listener, which is subscribed once and would see stale state. */
    const consoleOnScreen = useRef(false);
    consoleOnScreen.current = dockTab === 'console' && !dockCollapsed;
    const {error, attempt, report: setError} = useErrorBanner();

    const flowId = flow?.id ?? null;
    /** The workspace's, shared by every flow in it. */
    const refreshSkills = useCallback(async () => {
        setSkills(await window.api.skills.list());
    }, []);

    /** The workspace's too. */
    const refreshSchemas = useCallback(async () => {
        setSchemaList(await window.api.schemas.list());
    }, []);

    useEffect(() => {
        void refreshSkills();
        void refreshSchemas();
    }, [refreshSkills, refreshSchemas]);
    // Main watches the skills and schemas folders and says when they change; this
    // catches one it could not watch, such as a folder made since.
    useEffect(() => {
        const refresh = (): void => {
            void refreshSkills();
            void refreshSchemas();
        };
        window.addEventListener('focus', refresh);
        return () => window.removeEventListener('focus', refresh);
    }, [refreshSkills, refreshSchemas]);

    const refreshRuns = useCallback(() => {
        void window.api.runs.list(100).then(setRuns);
    }, []);

    /** Read a flow and its directory. If it has been deleted, swap this window for the start page. */
    const readFlow = useCallback(async (wantedId: string) => {
        const entries = await window.api.flows.entries();
        const found = entries.find((entry) => entry.flow.id === wantedId);
        if (!found) {
            await window.api.window.showWelcome();
            void window.api.window.close();
            return;
        }
        setFlow(found.flow);
        setFile(found.file);
        setOthers(entries.flatMap((entry) => (entry.flow.id === wantedId ? [] : [entry.flow])));
    }, []);

    // ── Boot ───────────────────────────────────────────────────────────────

    /** Selects the run `focus` names, and which of its passes through this sub-flow to show, in the Runs tab. */
    const focusRun = useCallback(
        async (focus: RunFocus) => {
            const run = await window.api.runs.get(focus.runId);
            if (!run) {
                setError('That run is no longer stored — it was deleted.');
                return;
            }
            setSelectedRun(run);
            setCallFocus(focus);
            setDockTab('runs');
            setDockCollapsed(false);
        },
        [setError],
    );

    useEffect(() => {
        void (async () => {
            setStatus(await window.api.engine.status());
            void window.api.workspace.current().then((open) => setWorkspaceName(open?.name ?? ''));
            await readFlow(initialFlowId);
            refreshRuns();
            if (initialFocus) await focusRun(initialFocus);
        })();
    }, [initialFlowId, initialFocus, readFlow, refreshRuns, focusRun]);

    // Subscribed before the list is asked for, so nothing logged in between is lost;
    // mergeLog drops whatever arrives both ways.
    useEffect(() => {
        const off = window.api.on.logged((entry) => {
            setLogEntries((prev) => mergeLog(prev, [entry]));
            if (isProblem(entry) && !consoleOnScreen.current) setUnseenProblems((n) => n + 1);
        });
        void window.api.log.list().then((listed) => {
            setLogEntries((prev) => mergeLog(prev, listed));
            // What went wrong before the window opened — a port already taken — counts too.
            if (!consoleOnScreen.current) setUnseenProblems(listed.filter(isProblem).length);
        });
        return off;
    }, []);

    // Live updates. An open run stays open and keeps filling in; otherwise the
    // newest becomes the one on screen, so a flow shows its work without a click.
    // A run already listed keeps its row: two under way at once would otherwise
    // swap places with every update.
    useEffect(() => {
        const offRun = window.api.on.runUpdated((run) => {
            const summary = toSummary(run);
            setRuns((prev) =>
                prev.some((r) => r.id === run.id)
                    ? prev.map((r) => (r.id === run.id ? summary : r))
                    : [summary, ...prev],
            );
            setSelectedRun((current) => (!current || current.id === run.id ? run : current));
        });
        const offStatus = window.api.on.engineStatus((next) => setStatus(next));
        return () => {
            offRun();
            offStatus();
        };
    }, []);

    // ── Flow editing ───────────────────────────────────────────────────────

    // Every edit saves itself; there is no unsaved state to ask about.
    const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** The flow a queued write would put on disk, or null once one has. */
    const queued = useRef<Flow | null>(null);
    /** Read by a save's reply, which may arrive after this window moved on. */
    const shownId = useRef<string | null>(null);
    shownId.current = flow?.id ?? null;

    /**
     * Main refuses a save made before someone else wrote the flow. Then the edit
     * is dropped with a message, and the canvas shows the flow as it now stands
     * (or closes if it was deleted).
     */
    const writeFlow = useCallback(
        (next: Flow) => {
            if (saveTimer.current) clearTimeout(saveTimer.current);
            saveTimer.current = null;
            queued.current = null;
            void window.api.flows.save(next).then(
                (outcome) => {
                    if ('saved' in outcome) return;
                    // An edit queued since was made to the same overtaken version.
                    if (queued.current?.id === next.id && queued.current.updatedAt === next.updatedAt) {
                        if (saveTimer.current) clearTimeout(saveTimer.current);
                        saveTimer.current = null;
                        queued.current = null;
                    }
                    setError(
                        'This flow was changed somewhere else — by an agent, or in another window — after your last edit was made, so that edit was not saved. The canvas now shows the flow as it stands.',
                    );
                    if (shownId.current === next.id) void readFlow(next.id);
                },
                (e: Error) => {
                    setError(e.message);
                    // Left queued unless a newer edit already took its place, so the next
                    // write — or leaving the flow — tries again.
                    queued.current ??= next;
                },
            );
        },
        [readFlow, setError],
    );

    /** Write the flow's queued edits now, rather than when the timer says so. */
    const flushSave = useCallback(() => {
        if (queued.current) writeFlow(queued.current);
    }, [writeFlow]);

    /** Flush on blur, so another window reading this flow off disk sees what is on the canvas. */
    useEffect(() => {
        window.addEventListener('blur', flushSave);
        return () => window.removeEventListener('blur', flushSave);
    }, [flushSave]);

    /**
     * Another writer (an agent, the welcome window) changed the workspace. Flush
     * our queued edit first, which is refused if they wrote this flow, then re-read.
     */
    useEffect(
        () =>
            window.api.on.workspaceChanged((change) => {
                if (change.skills) void refreshSkills();
                if (change.schemas) void refreshSchemas();
                if (!change.flows || !flowId) return;
                flushSave();
                void readFlow(flowId);
            }),
        [flowId, flushSave, readFlow, refreshSkills, refreshSchemas],
    );

    /** The welcome window picked another flow, and this is the window to show it. */
    useEffect(
        () =>
            window.api.on.openFlow((nextId, focus) => {
                if (nextId === flowId) {
                    if (focus) void focusRun(focus);
                    return;
                }
                // The hash is what this window was opened with and what a reload reads,
                // so it follows the flow rather than naming the one it started on.
                history.replaceState(null, '', `#flow=${encodeURIComponent(nextId)}`);
                flushSave();
                setSelectedNodeId(null);
                setSelectedRun(null);
                void readFlow(nextId).then(() => focus && focusRun(focus));
            }),
        [flowId, flushSave, readFlow, focusRun],
    );

    const updateFlow = useCallback(
        (next: Flow) => {
            setFlow(next);
            queued.current = next;
            // Debounced: dragging fires a change per frame, and each save is a file write.
            if (saveTimer.current) clearTimeout(saveTimer.current);
            saveTimer.current = setTimeout(() => writeFlow(next), 400);
        },
        [writeFlow],
    );

    const selectedNode = useMemo(
        () => flow?.nodes.find((n) => n.id === selectedNodeId) ?? null,
        [flow, selectedNodeId],
    );

    /** The named schemas a node can pick, by name. */
    const schemas: Schemas = useMemo(
        () => Object.fromEntries(schemaList.flatMap((s) => (s.schema ? [[s.name, s.schema]] : []))),
        [schemaList],
    );

    /**
     * Which slots reach each node, and what falls short — redrawn with every edit.
     * With the workspace's other flows, so a Sub-flow node is checked against the
     * sub-flow it runs.
     */
    const slots = useMemo(() => (flow ? checkSlots(flow, schemas, [flow, ...others]) : null), [flow, schemas, others]);
    /**
     * Keeps each Sub-flow node's ports in step with its sub-flow as this window
     * last read it: main does so whenever a sub-flow is saved, but not for a flow
     * file changed outside the app, and a Return gone from the sub-flow keeps its
     * port only while a wire leaves it.
     */
    useEffect(() => {
        if (!flow) return;
        const next = syncCalls(flow, [flow, ...others], schemas);
        if (next !== flow) updateFlow(next);
    }, [flow, others, schemas, updateFlow]);
    /** Each other flow's name, for a Sub-flow node's card to say which it runs. */
    const flowNames = useMemo(() => new Map(others.map((other) => [other.id, other.name])), [others]);
    /** Each slot's colour, shared by the canvas and the inspector. */
    const tokens = useMemo(() => dataTokens(flow?.nodes ?? []), [flow]);

    const updateNode = useCallback(
        (node: FlowNode) => {
            if (!flow) return;
            updateFlow({...flow, nodes: flow.nodes.map((n) => (n.id === node.id ? node : n))});
        },
        [flow, updateFlow],
    );

    const deleteNode = useCallback(
        (nodeId: string) => {
            if (!flow) return;
            updateFlow({
                ...flow,
                nodes: flow.nodes.filter((n) => n.id !== nodeId),
                edges: flow.edges.filter((e) => e.source !== nodeId && e.target !== nodeId),
            });
            setSelectedNodeId(null);
        },
        [flow, updateFlow],
    );

    // ── Run highlighting ───────────────────────────────────────────────────

    /**
     * On a sub-flow's canvas, the selected run's passes through it — it started in
     * another flow — and the one shown: the one asked for, or else the last.
     */
    const calls = useMemo(
        () => (selectedRun && flow && selectedRun.flowId !== flow.id && isSubflow(flow) ? subflowCalls(selectedRun, flow.id) : []),
        [selectedRun, flow],
    );
    const shownCall =
        calls.find((c) => callFocus?.runId === selectedRun?.id && c.pass.seq === callFocus?.seq) ?? calls.at(-1);

    const highlight: CanvasHighlight | null = useMemo(() => {
        if (!selectedRun || !flow) return null;
        /** The monitor's findings about nodes of `flowId`, or of the run's own flow when it is undefined. */
        const findingsIn = (flowId: string | undefined) =>
            Map.groupBy(
                (selectedRun.monitor?.findings ?? []).filter((f) => f.nodeId !== null && f.flowId === flowId),
                (f) => f.nodeId as string,
            );
        if (selectedRun.flowId !== flow.id) {
            if (!shownCall) return null;
            const {pass} = shownCall;
            return {
                passes: new Map((pass.children ?? []).map((p) => [p.nodeId, p])),
                takenEdges: new Set(pass.edgePath ?? []),
                current: 'status' in pass ? undefined : pass.current,
                findings: findingsIn(flow.id),
            };
        }
        return {
            passes: new Map(selectedRun.passes.map((p) => [p.nodeId, p])),
            takenEdges: new Set(selectedRun.edgePath),
            current: selectedRun.current,
            findings: findingsIn(undefined),
        };
    }, [selectedRun, flow, shownCall]);

    /**
     * Opens the sub-flow a Sub-flow node runs, on a canvas of its own, showing the
     * selected run's pass through it when the run made one at `nodeId`.
     */
    const openSubflow = (subId: string, nodeId?: string | null): void => {
        const at = nodeId ? (highlight?.passes.get(nodeId) ?? (highlight?.current?.nodeId === nodeId ? highlight.current : undefined)) : undefined;
        const focus = selectedRun && at?.subflow?.flowId === subId ? {runId: selectedRun.id, seq: at.seq} : undefined;
        void window.api.window.openFlow(subId, 'new', focus);
    };

    /**
     * The pass the selected run can be continued from at each node it visited, on
     * this flow's canvas, once it has ended. A node visited twice offers its last
     * visit, the one its card shows; the runs panel offers every pass.
     */
    const continuable: ReadonlyMap<string, number> | null = useMemo(() => {
        if (!highlight || !selectedRun || selectedRun.status === 'running') return null;
        // On a sub-flow's canvas, the passes of the one pass through it shown.
        if (selectedRun.flowId !== flow?.id) {
            return shownCall ? new Map((shownCall.pass.children ?? []).map((p) => [p.nodeId, p.seq])) : null;
        }
        return new Map(selectedRun.passes.map((p) => [p.nodeId, p.seq]));
    }, [highlight, selectedRun, flow, shownCall]);
    const continuableNodes = useMemo(() => continuable && new Set(continuable.keys()), [continuable]);

    // ── Actions ────────────────────────────────────────────────────────────

    /** `window.confirm` via ConfirmDialog; Electron's native box leaves the page unable to take focus. */
    const ask = (next: Question): Promise<boolean> =>
        new Promise((resolve) => {
            answering.current = resolve;
            setQuestion(next);
        });

    const answer = (ok: boolean): void => {
        setQuestion(null);
        answering.current?.(ok);
        answering.current = null;
    };

    /** This flow only. Queued edits go out first: the watcher reads the flow off disk. */
    const toggleWatching = (): Promise<void> =>
        attempt(async () => {
            if (!flow) return;
            flushSave();
            const on = status?.flowIds.includes(flow.id) === true;
            setStatus(await (on ? window.api.engine.stop(flow.id) : window.api.engine.start(flow.id)));
        });

    /**
     * Through main rather than a canvas save, so the welcome window hears of it.
     * Queued edits go out first.
     */
    const renameFlow = (name: string, fileName: string | null): Promise<void> =>
        attempt(async () => {
            if (!flow) return;
            flushSave();
            if (name !== flow.name) setFlow(await window.api.flows.rename(flow.id, name));
            if (fileName !== null) setFile((await window.api.flows.setFileName(flow.id, fileName)).file);
        });

    /** Null once `act` went through, or why it did not, for the schema window to say in its own banner. */
    const failure = async (act: () => Promise<unknown>): Promise<string | null> => {
        try {
            await act();
            return null;
        } catch (e) {
            return errorMessage(e);
        }
    };

    /** One just written, listed at once, so a node about to pick it never names one the canvas lacks. */
    const listSchema = (made: SchemaSummary): void =>
        setSchemaList((list) =>
            [...list.filter((s) => s.name !== made.name), made].toSorted((a, b) => a.name.localeCompare(b.name)),
        );

    /**
     * Renaming a named schema rewrites every flow that names it, this one perhaps
     * among them. This window's own edits go out first, and it reads the
     * flow and the schemas again after.
     */
    const renameSchema = async (from: string, to: string): Promise<string | null> => {
        if (!flow) return 'No flow is open.';
        flushSave();
        const failed = await failure(() => window.api.schemas.rename(from, to));
        await Promise.all([refreshSchemas(), readFlow(flow.id)]);
        return failed;
    };

    /** Brings a tab of the dock up, unfolding the dock if it was folded away. */
    const showDock = (tab: 'runs' | 'console'): void => {
        setDockTab(tab);
        setDockCollapsed(false);
        if (tab === 'console') setUnseenProblems(0);
    };

    const clearLog = (): void => {
        void window.api.log.clear().then(() => setLogEntries([]));
    };

    /** A console line names the run it is about; this shows that run's trace. */
    const openRunFromLog = async (runId: string): Promise<void> => {
        const run = await window.api.runs.get(runId);
        if (!run) {
            setError('That run is no longer stored — it was deleted after it was logged.');
            return;
        }
        setSelectedRun(run);
        showDock('runs');
    };

    const clearRuns = async (): Promise<void> => {
        const ok = await ask({
            title: 'Clear runs',
            message: 'Delete every stored run? Their traces and saved files go too.',
            confirmLabel: 'Delete',
        });
        if (!ok) return;
        await attempt(async () => {
            await window.api.runs.clear();
            setRuns([]);
            setSelectedRun(null);
        });
    };

    const removeRun = async (id: string): Promise<void> => {
        const subject = runs.find((r) => r.id === id)?.subject || '(no subject)';
        const ok = await ask({
            title: 'Delete run',
            message: `Delete the run of “${subject}”? Its trace and saved files go too.`,
            confirmLabel: 'Delete',
        });
        if (!ok) return;
        await attempt(async () => {
            await window.api.runs.remove(id);
            setRuns((prev) => prev.filter((r) => r.id !== id));
            setSelectedRun((current) => (current?.id === id ? null : current));
        });
    };

    /**
     * Test one email from the named trigger. Queued edits go out first, since the
     * engine reads the flow from disk.
     */
    const runEmail = (nodeId: string, email: EmailEnvelope): void => {
        if (!flow) return;
        flushSave();
        setSelectedRun(null);
        showDock('runs');
        void window.api.engine.testRun(flow.id, nodeId, email).catch((e: Error) => setError(e.message));
    };

    /**
     * This sub-flow on its own, from its Input, on the email of the run
     * `fromRunId` and the inputs given. Queued edits go out first, as for a test run.
     */
    const runSubflow = (fromRunId: string, inputs: Record<string, unknown>): void => {
        if (!flow) return;
        flushSave();
        setSelectedRun(null);
        showDock('runs');
        void window.api.engine.testSubflow(flow.id, fromRunId, inputs).catch((e: Error) => setError(e.message));
    };

    /** A run's email through its flow again, from its trigger. Queued edits go out first, as for a test run. */
    const rerun = (runId: string): void => {
        flushSave();
        setSelectedRun(null);
        void window.api.runs.rerun(runId).catch((e: Error) => setError(e.message));
    };

    /**
     * A run wound back to just before its pass `seq`, and the flow run on from
     * that pass's node as a new run. Queued edits go out first: the fix being tried
     * is most likely one just made.
     */
    const continueRun = (runId: string, seq: number): void => {
        flushSave();
        setSelectedRun(null);
        showDock('runs');
        void window.api.runs.continueFrom(runId, seq).catch((e: Error) => setError(e.message));
    };

    /**
     * An email taken from Outlook — dragged out of it, or selected in it: found in
     * the trigger's mailbox first, then run like any other.
     */
    const runFromOutlook = (nodeId: string, take: (account: string) => Promise<EmailEnvelope>): void => {
        const trigger = flow?.nodes.find((n) => n.id === nodeId);
        const account = triggerConfig(trigger)?.account ?? '';
        if (!account) {
            setError(`Choose a mailbox on “${trigger?.name ?? 'the trigger'}” first — the email is looked for there.`);
            return;
        }
        void take(account).then(
            (email) => runEmail(nodeId, email),
            (e: Error) => setError(e.message),
        );
    };

    if (!flow) {
        return <div className="empty loading">Loading…</div>;
    }

    const watching = status?.flowIds.includes(flow.id) === true;
    /** The flows that run this one, when it is a sub-flow, by name. */
    const runBy = [...new Set(callersOf(others, flow.id).map(({flow: caller}) => `“${caller.name}”`))];

    /** On a sub-flow's canvas, what the selected run's lit-up path is: which run, and which of its passes through it. */
    let runNote: JSX.Element | undefined;
    if (selectedRun && selectedRun.flowId !== flow.id && isSubflow(flow)) {
        const run = selectedRun;
        runNote = shownCall ? (
            <div className="canvas-note">
                <span>
                    Run of “{run.flowName}”, {time(run.startedAt)}, through {shownCall.pass.nodeName} (pass{' '}
                    {shownCall.pass.seq})
                </span>
                {calls.length > 1 && (
                    <select
                        className="compact"
                        aria-label="Which pass through this sub-flow"
                        value={shownCall.pass.seq}
                        onChange={(e) => setCallFocus({runId: run.id, seq: Number(e.target.value)})}
                    >
                        {calls.map((c) => (
                            <option key={c.pass.seq} value={c.pass.seq}>
                                pass {c.pass.seq} · {[run.flowName, ...c.within.map((p) => p.nodeName), c.pass.nodeName].join(' › ')}
                            </option>
                        ))}
                    </select>
                )}
                <button
                    className="compact"
                    title="Run only this sub-flow, on this run's email, given what it was given here"
                    onClick={() => setSubflowTest({initial: {runId: run.id, seq: shownCall.pass.seq}})}
                >
                    Run on its own…
                </button>
                <button
                    className="compact"
                    title={`Open “${run.flowName}”, where this run started, showing it`}
                    onClick={() => void window.api.window.openFlow(run.flowId, 'new', {runId: run.id})}
                >
                    Open {run.flowName}
                </button>
            </div>
        ) : (
            <div className="canvas-note quiet">The selected run didn’t run this sub-flow.</div>
        );
    }
    const mailboxes = status?.watching.filter((w) => w.flowId === flow.id).length ?? 0;
    const library: Library = {workspaceName, skills, onRefresh: refreshSkills};
    const shelf: SchemaShelf = {
        schemas,
        users: (name) => ({
            here: schemaUsers(flow, schemas, name).length,
            elsewhere: others.filter((other) => schemaUsers(other, schemas, name).length > 0).map((other) => other.name),
        }),
        create: (name, schema) => failure(async () => listSchema(await window.api.schemas.create(name, schema))),
        save: (name, schema) => failure(async () => listSchema(await window.api.schemas.save(name, schema))),
        rename: renameSchema,
    };

    return (
        <div className="app">
            <div className="topbar">
                <button
                    className="ghost"
                    title="Back to your flows — the list, and everything you can do to one"
                    onClick={() => void window.api.window.showWelcome()}
                >
                    ☰ Flows
                </button>
                <button
                    className="flow-name"
                    title={file ? `Rename this flow · ${file}` : 'Rename this flow'}
                    onClick={() => setRenaming(true)}
                >
                    {flow.name}
                </button>

                {isSubflow(flow) ? (
                    <button
                        title="Run only this sub-flow, on the email and inputs of an earlier run that went through it"
                        onClick={() => setSubflowTest({})}
                    >
                        Test run…
                    </button>
                ) : (
                    <button onClick={() => setTesting(true)}>Test run…</button>
                )}
                <ThemeButton/>

                <span className="spacer"/>

                {status?.lastError && (
                    <span className="badge err link" title="Open the console" onClick={() => showDock('console')}>
                        {status.lastError}
                    </span>
                )}
                {isSubflow(flow) ? (
                    <span className="status-pill"
                          title="It starts at an Input: other flows run it through a Sub-flow node, and it is never watched itself">
                        {runBy.length > 0 ? `Sub-flow · run by ${runBy.join(', ')}` : 'Sub-flow · run by no flow yet'}
                    </span>
                ) : (
                    <>
                        <span className="status-pill">
                            <span className={`dot ${watching ? 'live' : ''}`}/>
                            {watching ? `Watching ${mailboxes} mailbox(es)` : 'Not watching'}
                        </span>
                        <button className={watching ? '' : 'primary'} onClick={() => void toggleWatching()}>
                            {watching ? 'Stop' : 'Start watching'}
                        </button>
                    </>
                )}

                <SettingsButton/>
                <WindowControls/>
            </div>

            {error && <div className="err-banner inset">{error}</div>}

            <div className="body">
                <Pane className="side" name="palette" edge="right" label="Resize the node list">
                    <div className="section-title">Drag onto the canvas</div>
                    {NODE_KINDS.map((kind) => {
                        const meta = NODE_KIND_META[kind];
                        return (
                            <div
                                key={kind}
                                className={`palette-item kind-${meta.token}`}
                                draggable
                                onDragStart={(e) => {
                                    e.dataTransfer.setData(NODE_DRAG_TYPE, kind);
                                    e.dataTransfer.effectAllowed = 'move';
                                }}
                            >
                                <strong>{meta.label}</strong>
                                <span>{meta.blurb}</span>
                            </div>
                        );
                    })}
                </Pane>

                <div className="center">
                    <FlowCanvas
                        flow={flow}
                        selectedNodeId={selectedNodeId}
                        highlight={highlight}
                        slots={slots}
                        tokens={tokens}
                        flowNames={flowNames}
                        onChange={updateFlow}
                        onSelect={setSelectedNodeId}
                        onRunOutlookDrag={(nodeId, drag) =>
                            runFromOutlook(nodeId, (account) => window.api.outlook.dragged(account, drag))
                        }
                        onRunOutlookSelected={(nodeId) => runFromOutlook(nodeId, window.api.outlook.selected)}
                        continuable={continuableNodes}
                        onContinueRun={(nodeId) => {
                            const seq = continuable?.get(nodeId);
                            if (selectedRun && seq !== undefined) continueRun(selectedRun.id, seq);
                        }}
                        onOpenSubflow={(nodeId) => {
                            const node = flow.nodes.find((n) => n.id === nodeId);
                            if (node?.config.kind === 'subflow' && node.config.flow) openSubflow(node.config.flow, nodeId);
                        }}
                        overlay={runNote}
                    />
                    <Pane
                        className={`dock${dockCollapsed ? ' collapsed' : ''}`}
                        name="dock"
                        edge="top"
                        label="Resize the runs and console"
                        resizable={!dockCollapsed}
                    >
                        <div className="dock-tabs">
                            <button
                                className={dockTab === 'runs' && !dockCollapsed ? 'active' : ''}
                                onClick={() => showDock('runs')}
                            >
                                Runs <span className="badge">{runs.length}</span>
                            </button>
                            <button
                                className={dockTab === 'console' && !dockCollapsed ? 'active' : ''}
                                onClick={() => showDock('console')}
                            >
                                Console
                                {unseenProblems > 0 && (
                                    <span className="badge err" title="Warnings and errors you have not seen">
                                        {unseenProblems}
                                    </span>
                                )}
                            </button>
                            <span className="spacer"/>
                            <button
                                className="ghost"
                                onClick={() => (dockCollapsed ? showDock(dockTab) : setDockCollapsed(true))}
                            >
                                {dockCollapsed ? '▴ Show' : '▾'}
                            </button>
                        </div>
                        {!dockCollapsed && dockTab === 'runs' && (
                            <RunsPanel
                                runs={runs}
                                selected={selectedRun}
                                reviewing={status?.reviewingRunIds ?? []}
                                onSelect={(id) => void window.api.runs.get(id).then(setSelectedRun)}
                                onClear={() => void clearRuns()}
                                onReveal={() => void attempt(() => window.api.runs.revealFolder())}
                                onCancel={(runId) => void window.api.engine.cancel(runId)}
                                onRemove={(runId) => void removeRun(runId)}
                                onRerun={rerun}
                                onContinue={continueRun}
                                onOpenSubflow={(subId, runId, seq) =>
                                    void window.api.window.openFlow(subId, 'new', {runId, seq})
                                }
                            />
                        )}
                        {!dockCollapsed && dockTab === 'console' && (
                            <ConsolePanel
                                entries={logEntries}
                                view={consoleView}
                                onView={setConsoleView}
                                onClear={clearLog}
                                onReveal={() => void attempt(() => window.api.log.revealFolder())}
                                onOpenRun={(runId) => void openRunFromLog(runId)}
                            />
                        )}
                    </Pane>
                </div>

                <Pane className="side right" name="inspector" edge="left" label="Resize the inspector">
                    <div className="side-body">
                        <Inspector
                            node={selectedNode}
                            library={library}
                            available={selectedNode ? slots?.available.get(selectedNode.id) : undefined}
                            issues={slots?.issues.filter((issue) => issue.nodeId === selectedNode?.id) ?? []}
                            tokens={tokens}
                            onChange={updateNode}
                            shelf={shelf}
                            accounts={[...new Set(findTriggers(flow).map((n) => triggerConfig(n)?.account ?? '').filter(Boolean))]}
                            flows={{flow, others, open: (id) => openSubflow(id, selectedNodeId)}}
                            onDelete={deleteNode}
                        />
                    </div>
                </Pane>
            </div>

            {renaming && (
                <RenameFlowDialog
                    name={flow.name}
                    file={file ?? ''}
                    onCancel={() => setRenaming(false)}
                    onConfirm={(result) => {
                        setRenaming(false);
                        void renameFlow(result.name, result.fileName);
                    }}
                />
            )}

            {question && (
                <ConfirmDialog {...question} onCancel={() => answer(false)} onConfirm={() => answer(true)}/>
            )}

            {subflowTest && (
                <SubflowTestDialog
                    flow={flow}
                    runs={runs}
                    initial={subflowTest.initial}
                    onClose={() => setSubflowTest(null)}
                    onRun={(fromRunId, inputs) => {
                        setSubflowTest(null);
                        runSubflow(fromRunId, inputs);
                    }}
                />
            )}

            {testing && (
                <TestRunDialog
                    flow={flow}
                    onClose={() => setTesting(false)}
                    onRun={(nodeId, email) => {
                        setTesting(false);
                        runEmail(nodeId, email);
                    }}
                />
            )}
        </div>
    );
}
