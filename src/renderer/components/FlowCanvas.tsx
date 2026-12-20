import type { JSX, ReactNode, RefObject } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    Background,
    BackgroundVariant,
    BaseEdge,
    type Connection,
    ControlButton,
    Controls,
    type Edge,
    type EdgeChangeset,
    type EdgeProps,
    getBezierPath,
    getViewportForBounds,
    Handle,
    type InternalNode,
    MiniMap,
    type Node,
    type NodeChangeset,
    type NodeProps,
    Panel,
    Position,
    ReactFlow,
    useReactFlow,
} from '@xyflow/react';
import {
    type Available,
    connectNodes,
    type Flow,
    type FlowIssue,
    type FlowNode,
    folderLabel,
    hasInput,
    makeNode,
    mintNodeId,
    modelsInTurn,
    movePath,
    NODE_KIND_META,
    type NodeKind,
    type OfferedModel,
    outputPorts,
    provides,
    refName,
    requires,
    type SlotCheck,
    slotTypeLabel,
    toolNamed,
} from '@shared/flow';
import { estimateBox, type NodeBox, tidyLayout, type XY } from '@shared/layout';
import type { MonitorFinding, Pass, PassUnderWay } from '@shared/trace';
import type { OutlookDrag } from '@shared/ipc';
import { isGmail, useGoogle } from '../google';
import { activity } from '../activity';
import { type DataTokens, tint } from '../slotColors';
import { ContextMenu, type MenuItem } from './ContextMenu';
import { Elapsed } from './Elapsed';

/**
 * The canvas. The Flow is the only source of truth: React Flow's nodes are derived
 * from it every render, and every interaction becomes a Flow edit.
 */

export interface CanvasHighlight {
    /** Pass by node id, for the run currently being inspected. */
    passes: Map<string, Pass>;
    takenEdges: Set<string>;
    /** The pass the run is in the middle of, while it is under way. */
    current?: PassUnderWay;
    /** The AI monitor's findings about each node, once it has reviewed the run. */
    findings?: Map<string, MonitorFinding[]>;
}

interface NodeData extends Record<string, unknown> {
    flowNode: FlowNode;
    pass?: Pass;
    /** Set on the node the run is at now. A node visited before keeps its `pass` too. */
    working?: PassUnderWay;
    /** What the AI monitor's review of the run says about this node. */
    findings?: MonitorFinding[];
    /**
     * While an email is being dragged: `ready` on every trigger it could start a
     * run at, `over` on the one it would land on if let go now.
     */
    drop?: 'ready' | 'over';
    /** What `checkSlots` found wrong with the slots this node reads or fills. */
    issues: FlowIssue[];
    /** The slots every path here fills. Undefined when no trigger reaches the node. */
    available?: Available;
    tokens: DataTokens;
    /** A Sub-flow node's: the name of the flow it runs, when the workspace has it. */
    subflowName?: string;
}

interface EdgeData extends Record<string, unknown> {
    onRemove(edgeId: string): void;
}

/** What the AI monitor's review says about a node, in a line, each finding in full on hover. */
function MonitorNote({findings}: { findings: MonitorFinding[] }): JSX.Element {
    const asks = findings.filter((f) => f.severity !== 'note');
    const worst = findings.some((f) => f.severity === 'problem') ? 'problem' : asks.length > 0 ? 'suggestion' : 'note';
    const counted = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
    const line = worst === 'problem'
        ? `Monitor: ${counted(findings.filter((f) => f.severity === 'problem').length, 'problem')}`
        : `Monitor: ${asks.length > 0 ? counted(asks.length, 'suggestion') : counted(findings.length, 'note')}`;
    return (
        <div
            className={`node-monitor ${worst}`}
            title={findings.map((f) => [f.observed, f.suggestion].filter(Boolean).join('\n→ ')).join('\n\n')}
        >
            {line}
        </div>
    );
}

function NodeCard({data, selected}: NodeProps): JSX.Element {
    const {flowNode, pass, working, findings, drop, issues, available, tokens, subflowName} = data as NodeData;
    const reads = requires(flowNode);
    const meta = NODE_KIND_META[flowNode.kind];
    const ports = outputPorts(flowNode);

    const classes = ['node', `kind-${meta.token}`];
    if (selected) classes.push('selected');
    if (working) classes.push('working');
    else if (pass) classes.push(pass.status === 'error' ? 'failed' : 'visited');
    if (drop) classes.push(`drop-${drop}`);

    return (
        <div className={classes.join(' ')}>
            {hasInput(flowNode.kind) && <Handle type="target" position={Position.Left} id="in"/>}

            <div className="node-head">
                <span className="dot"/>
                <span className="kind">{meta.label}</span>
                {working ? (
                    <span className="seq">
                        #{working.seq} · <Elapsed from={working.startedAt}/>
                    </span>
                ) : (
                    pass && <span className="seq">#{pass.seq}</span>
                )}
            </div>

            <div className="node-title">{flowNode.name}</div>
            <div className="node-sub">{describe(flowNode, subflowName)}</div>

            {reads.length > 0 && (
                <div className="node-io">
                    <span className="io-label">reads</span>
                    {reads.map((name) => {
                        const type = available?.get(name);
                        // Unknown until a trigger reaches the node; missing once one does.
                        const missing = available !== undefined && !type;
                        return (
                            <span
                                key={name}
                                className={classNames('slot-chip', missing ? 'missing' : tint(tokens.get(name)))}
                                title={type ? slotTypeLabel(type) : missing ? 'Not filled on every path here' : undefined}
                            >
                                {name}
                            </span>
                        );
                    })}
                </div>
            )}

            {ports.length > 0 && (
                <div className="node-ports">
                    {ports.map((port) => (
                        <div
                            key={port.id}
                            className={`node-port ${port.tone}${pass?.outPort === port.id ? ' taken' : ''}`}
                        >
                            {port.label}
                            {provides(flowNode, port.id).map((slot) => (
                                <span
                                    key={slot.name}
                                    className={classNames('slot-chip adds', tint(tokens.get(slot.name)))}
                                    title={slotTypeLabel(slot.type)}
                                >
                                    + {slot.name}
                                </span>
                            ))}
                            <Handle
                                type="source"
                                position={Position.Right}
                                id={port.id}
                                className={classNames(
                                    tint(wireToken(flowNode, port.id, available, tokens)),
                                    pass?.outPort === port.id && 'taken-handle',
                                )}
                            />
                        </div>
                    ))}
                </div>
            )}

            {issues.map((issue) => (
                <div key={issue.message} className={`node-issue ${issue.severity}`}>
                    {issue.message}
                </div>
            ))}

            {working ? (
                <div className="node-note working">{activity(working)}</div>
            ) : (
                pass && <div className="node-note">{pass.summary}</div>
            )}

            {findings && findings.length > 0 && <MonitorNote findings={findings}/>}
        </div>
    );
}

/** The one-line subtitle on a node card: its configuration at a glance. `subflowName` is a Sub-flow node's flow's. */
function describe(node: FlowNode, subflowName?: string): string {
    const c = node.config;
    switch (c.kind) {
        case 'trigger.outlook':
            return c.account
                ? `${c.account} \\ ${folderLabel(c)} · every ${c.pollSeconds}s`
                : 'No mailbox selected yet';
        case 'categorizer':
            return `${c.categories.length} categor${c.categories.length === 1 ? 'y' : 'ies'} · ${modelsInTurn(c.models)[0]?.model ?? 'no model on'}`;
        case 'switch':
            return c.rules.length > 0
                ? `${c.rules.length} rule${c.rules.length === 1 ? '' : 's'} · no model${c.output ? ` · → ${c.output}` : ''}`
                : 'No rules yet: every email leaves by Otherwise';
        case 'extractor':
            return `→ ${c.output} · ${refName(c.schema) ?? 'no schema yet'}${c.includeAttachments ? ' · reads attachments' : ''}`;
        case 'processor':
            return c.skills.length > 0
                ? `skills: ${c.skills.join(', ')}`
                : 'No skill assigned — instruction only';
        case 'tool': {
            const named = toolNamed(c.tool);
            return named ? `${named.server}: ${named.tool} · no model${c.output ? ` · → ${c.output}` : ''}` : 'No tool picked yet';
        }
        case 'create-email': {
            if (!c.template.trim()) return 'No template yet';
            const from = `${c.template.trim()}${c.section.trim() ? ` [${c.section.trim()}]` : ''}`;
            return c.mode === 'new' ? `New email to ${c.to.trim() || 'no one yet'} · ${from} · drafts only` : `${from} · drafts only`;
        }
        case 'send':
            return `Sending: ${c.sending ? 'on' : 'off'} · ${c.drafts.length > 0 ? c.drafts.join(', ') : 'no drafts ticked'}`;
        case 'move-email':
            return movePath(c.path)
                ? `To ${movePath(c.path)} · no model${c.output ? ` · → ${c.output}` : ''}`
                : 'No folder yet';
        case 'subflow':
            if (!c.flow) return 'No sub-flow picked yet';
            return `Runs ${subflowName ?? 'a flow no longer here'}${c.output ? ` · → ${c.output}` : ''}`;
        case 'subflow.input': {
            const takes = c.inputs.map((input) => input.name).filter(Boolean);
            return `Takes the email${takes.length > 0 ? `, ${takes.join(', ')}` : ''}`;
        }
        case 'subflow.return':
            return c.slots.length > 0 ? `Hands back ${c.slots.join(', ')}` : 'Hands back nothing';
        case 'terminal':
            return c.disposition;
    }
}

/**
 * The colour token of what leaves `node` by `port`: the slot the port adds, or
 * else the newest one the node holds — what the step before handed on. Undefined
 * while no trigger reaches the node, when what it holds is not known.
 */
function wireToken(
    node: FlowNode,
    port: string,
    available: Available | undefined,
    tokens: DataTokens,
): string | undefined {
    const newest = provides(node, port).at(-1)?.name ?? (available && [...available.keys()].at(-1));
    return newest === undefined ? undefined : tokens.get(newest);
}

const classNames = (...names: (string | false | null | undefined)[]): string | undefined =>
    names.filter(Boolean).join(' ') || undefined;

/**
 * An edge with its cut button, drawn inside the edge's own group (not via
 * EdgeLabelRenderer) so one CSS hover rule covers both wire and button.
 */
function Wire({
                  id,
                  sourceX,
                  sourceY,
                  sourcePosition,
                  targetX,
                  targetY,
                  targetPosition,
                  markerEnd,
                  style,
                  interactionWidth,
                  data,
              }: EdgeProps): JSX.Element {
    const [path, midX, midY] = getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
    });
    const {onRemove} = data as EdgeData;

    return (
        <>
            <BaseEdge
                id={id}
                path={path}
                markerEnd={markerEnd}
                style={style}
                interactionWidth={interactionWidth}
            />
            <g
                className="edge-cut"
                transform={`translate(${midX} ${midY})`}
                // The click would otherwise land on the edge behind it and only select it.
                onClick={(e) => {
                    e.stopPropagation();
                    onRemove(id);
                }}
            >
                <title>Remove this connection</title>
                <circle r={9}/>
                <path d="M -3.4 -3.4 L 3.4 3.4 M 3.4 -3.4 L -3.4 3.4"/>
            </g>
        </>
    );
}

const nodeTypes = {card: NodeCard};
const edgeTypes = {wire: Wire};

/** How far the canvas zooms out and in. */
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
/** How long the cards take to slide to where a tidy puts them, the view following. */
const SLIDE_MS = 400;
/** How long Undo is offered after a tidy. */
const UNDO_MS = 10_000;

/** Eases a slide in and out, so the cards neither jump off nor stop dead. */
const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * A card's box as the canvas drew it: its measured size, and where its handles
 * sit. Estimated, like a card not drawn yet, until React Flow has measured it.
 */
function measuredBox(node: FlowNode, drawn: InternalNode | undefined): NodeBox {
    const guess = estimateBox(node);
    const width = drawn?.measured.width;
    const height = drawn?.measured.height;
    if (!drawn || !width || !height) return guess;
    const middle = (handle: { y: number; height: number }): number => handle.y + handle.height / 2;
    const into = drawn.internals.handleBounds?.target?.[0];
    const outOf = drawn.internals.handleBounds?.source ?? [];
    return {
        width,
        height,
        inY: into ? middle(into) : height / 2,
        outY: Object.fromEntries(
            outputPorts(node).map((port) => {
                const handle = outOf.find((h) => h.id === port.id);
                return [port.id, handle ? middle(handle) : (guess.outY[port.id] ?? height / 2)];
            }),
        ),
    };
}

/** Three cards wired one to two, for the tidy button. */
function TidyIcon(): JSX.Element {
    return (
        <svg viewBox="0 0 32 32" aria-hidden="true">
            <rect x="1" y="12" width="10" height="8" rx="1.5"/>
            <rect x="21" y="2" width="10" height="8" rx="1.5"/>
            <rect x="21" y="22" width="10" height="8" rx="1.5"/>
            <rect x="11" y="15" width="5" height="2"/>
            <rect x="15" y="5" width="2" height="22"/>
            <rect x="16" y="5" width="5" height="2"/>
            <rect x="16" y="25" width="5" height="2"/>
        </svg>
    );
}

/**
 * The zoom controls, with a button that tidies the canvas: every node placed
 * again along its wires (see `tidyLayout`), the view following them there. Undo
 * puts them back, for a while after. Inside React Flow, to read how big each
 * card was drawn and where its handles are.
 */
function TidyControls({flow, canvas, onArrange}: {
    flow: Flow;
    canvas: RefObject<HTMLDivElement | null>;
    onArrange(to: ReadonlyMap<string, XY>): void;
}): JSX.Element {
    const reactFlow = useReactFlow();
    /** Where the cards stood before the last tidy, while Undo is offered. */
    const [before, setBefore] = useState<{ flowId: string; at: ReadonlyMap<string, XY> } | null>(null);
    useEffect(() => {
        if (!before) return;
        const timer = setTimeout(() => setBefore(null), UNDO_MS);
        return () => clearTimeout(timer);
    }, [before]);

    /** Moves the cards to `to`, and the view to take in where they are going. */
    const move = (to: ReadonlyMap<string, XY>): void => {
        onArrange(to);
        const rect = {left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity};
        for (const node of flow.nodes) {
            const at = to.get(node.id) ?? node.position;
            const box = measuredBox(node, reactFlow.getInternalNode(node.id));
            rect.left = Math.min(rect.left, at.x);
            rect.top = Math.min(rect.top, at.y);
            rect.right = Math.max(rect.right, at.x + box.width);
            rect.bottom = Math.max(rect.bottom, at.y + box.height);
        }
        const pane = canvas.current;
        if (!pane || rect.left === Infinity) return;
        const bounds = {x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top};
        // As the Fit View button does: a 5% margin, and never closer in than full size.
        const view = getViewportForBounds(bounds, pane.clientWidth, pane.clientHeight, MIN_ZOOM, 1, '5%');
        void reactFlow.setViewport(view, {duration: SLIDE_MS});
    };

    const tidy = (): void => {
        const to = tidyLayout(flow, (node) => measuredBox(node, reactFlow.getInternalNode(node.id)));
        const moved = flow.nodes.some((n) => {
            const at = to.get(n.id);
            return at && (at.x !== n.position.x || at.y !== n.position.y);
        });
        if (!moved) return;
        setBefore({flowId: flow.id, at: new Map(flow.nodes.map((n) => [n.id, n.position]))});
        move(to);
    };

    const undo = (): void => {
        if (!before) return;
        setBefore(null);
        // A node added since stays where it was put; one removed is not brought back.
        move(new Map([...before.at].filter(([id]) => flow.nodes.some((n) => n.id === id))));
    };

    return (
        <>
            <Controls showInteractive={false}>
                <ControlButton
                    onClick={tidy}
                    disabled={flow.nodes.length < 2}
                    title="Tidy up: line the nodes up along their wires"
                    aria-label="Tidy up the layout"
                >
                    <TidyIcon/>
                </ControlButton>
            </Controls>
            {before?.flowId === flow.id && (
                <Panel position="bottom-center" className="tidy-note">
                    <span>Tidied the layout.</span>
                    <button onClick={undo}>Undo</button>
                </Panel>
            )}
        </>
    );
}

/**
 * React Flow takes plain colour strings rather than CSS variables, so read the
 * token off the document. Called during render, after the theme attribute is
 * set, so these follow a theme switch.
 */
function cssVar(name: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

interface Props {
    flow: Flow;
    selectedNodeId: string | null;
    highlight: CanvasHighlight | null;
    slots: SlotCheck | null;
    /** Each slot's colour, which its wires, handles and chips take. */
    tokens: DataTokens;
    /** The workspace's other flows' names, by id, for a Sub-flow node's card. */
    flowNames: ReadonlyMap<string, string>;
    /** The nodes the selected run visited, when it has ended and so can be continued from one of them. */
    continuable: ReadonlySet<string> | null;
    /** Drawn over the top of the canvas: on a sub-flow's, which run its lit-up path is. */
    overlay?: ReactNode;

    onChange(flow: Flow): void;

    onSelect(nodeId: string | null): void;

    /** Something dragged in from outside the app — an email out of Outlook — was dropped on a trigger. */
    onRunOutlookDrag(nodeId: string, drag: OutlookDrag): void;

    /** A trigger was asked to run the email selected in Outlook — the Mac's stand-in for a drag. */
    onRunOutlookSelected(nodeId: string): void;

    /** The selected run was asked to continue from this node. */
    onContinueRun(nodeId: string): void;

    /** A Sub-flow node was asked to open the sub-flow it runs. */
    onOpenSubflow(nodeId: string): void;
}

/** What the node palette puts on a drag: the kind of node to place. */
export const NODE_DRAG_TYPE = 'application/flow-node';

export function FlowCanvas({
                               flow,
                               selectedNodeId,
                               highlight,
                               slots,
                               tokens,
                               flowNames,
                               onChange,
                               onSelect,
                               onRunOutlookDrag,
                               onRunOutlookSelected,
                               continuable,
                               onContinueRun,
                               onOpenSubflow,
                               overlay,
                           }: Props): JSX.Element {
    const wrapper = useRef<HTMLDivElement>(null);
    /**
     * The models the agents offer, which a dropped node starts on the first of when
     * Claude Code is not installed. Null until they answer, when it starts on Opus.
     */
    const offered = useRef<OfferedModel[] | null>(null);
    useEffect(() => {
        void window.api.agents
            .models()
            .then((list) => (offered.current = list))
            .catch(() => undefined);
    }, []);
    const google = useGoogle();
    /** The trigger a dragged email is over. Only read while `mailDrag` holds. */
    const [dropTarget, setDropTarget] = useState<string | null>(null);
    /** Something from outside the app is being dragged over the canvas — an email out of Outlook, most likely. */
    const [mailDrag, setMailDrag] = useState(false);
    /** The node right-clicked, and where. */
    const [menu, setMenu] = useState<{ node: FlowNode; x: number; y: number } | null>(null);
    /** What right-clicking a node offers: a trigger runs an email, and a node the selected run visited continues it. */
    const menuItems = (node: FlowNode): MenuItem[] => [
        // Only of a mailbox Outlook has: Gmail has no selected email to ask for.
        ...(node.config.kind === 'trigger.outlook' && !isGmail(google, node.config.account)
            ? [{label: 'Run the email selected in Outlook', onSelect: () => onRunOutlookSelected(node.id)}]
            : []),
        ...(node.config.kind === 'subflow' && node.config.flow
            ? [{label: 'Open sub-flow', onSelect: () => onOpenSubflow(node.id)}]
            : []),
        ...(continuable?.has(node.id)
            ? [
                {
                    label: 'Continue the selected run from here',
                    separator: node.kind === 'trigger.outlook' || node.kind === 'subflow',
                    onSelect: () => onContinueRun(node.id),
                },
            ]
            : []),
    ];
    /**
     * Each card's last measured size, handed back on every rebuilt node. React Flow
     * hides a node without one, which blanked the canvas on every frame of a drag,
     * and the minimap leaves it out. State, so a new size rebuilds the nodes.
     */
    const [measured, setMeasured] = useState<ReadonlyMap<string, { width: number; height: number }>>(
        () => new Map(),
    );
    /**
     * Where each card is drawn while it slides to where a tidy put it: the flow
     * holds the new place from the start, so this is only what is on screen.
     * Empty when nothing is sliding.
     */
    const [sliding, setSliding] = useState<ReadonlyMap<string, XY>>(() => new Map());
    const slideFrame = useRef(0);
    const slidingNow = useRef(sliding);
    slidingNow.current = sliding;
    const stopSliding = useCallback(() => {
        cancelAnimationFrame(slideFrame.current);
        setSliding((now) => (now.size === 0 ? now : new Map()));
    }, []);
    useEffect(() => () => cancelAnimationFrame(slideFrame.current), []);

    /** Moves every card `to` names in one edit, and slides each there from where it is drawn. */
    const arrange = useCallback(
        (to: ReadonlyMap<string, XY>) => {
            const from = new Map(flow.nodes.map((n) => [n.id, slidingNow.current.get(n.id) ?? n.position]));
            onChange({...flow, nodes: flow.nodes.map((n) => ({...n, position: to.get(n.id) ?? n.position}))});
            cancelAnimationFrame(slideFrame.current);
            if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
                setSliding(new Map());
                return;
            }
            const frame = (t: number): ReadonlyMap<string, XY> => {
                const e = easeInOut(t);
                return new Map([...to].map(([id, end]) => {
                    const start = from.get(id) ?? end;
                    return [id, {x: start.x + (end.x - start.x) * e, y: start.y + (end.y - start.y) * e}];
                }));
            };
            setSliding(frame(0));
            const began = performance.now();
            const step = (now: number): void => {
                const t = (now - began) / SLIDE_MS;
                if (t >= 1) {
                    setSliding(new Map());
                    return;
                }
                setSliding(frame(t));
                slideFrame.current = requestAnimationFrame(step);
            };
            slideFrame.current = requestAnimationFrame(step);
        },
        [flow, onChange],
    );

    const rfNodes: Node[] = useMemo(
        () =>
            flow.nodes.map((n) => {
                let drop: NodeData['drop'];
                if (mailDrag && n.kind === 'trigger.outlook') drop = n.id === dropTarget ? 'over' : 'ready';
                return {
                    id: n.id,
                    type: 'card',
                    position: sliding.get(n.id) ?? n.position,
                    measured: measured.get(n.id),
                    selected: n.id === selectedNodeId,
                    data: {
                        flowNode: n,
                        pass: highlight?.passes.get(n.id),
                        working: highlight?.current?.nodeId === n.id ? highlight.current : undefined,
                        findings: highlight?.findings?.get(n.id),
                        drop,
                        issues: slots?.issues.filter((issue) => issue.nodeId === n.id) ?? [],
                        available: slots?.available.get(n.id),
                        tokens,
                        subflowName: n.config.kind === 'subflow' ? flowNames.get(n.config.flow) : undefined,
                    } satisfies NodeData,
                };
            }),
        [flow.nodes, measured, sliding, selectedNodeId, highlight, mailDrag, dropTarget, slots, tokens, flowNames],
    );

    const removeEdge = useCallback(
        (edgeId: string) => onChange({...flow, edges: flow.edges.filter((e) => e.id !== edgeId)}),
        [flow, onChange],
    );

    const rfEdges: Edge[] = useMemo(() => {
        const byId = new Map(flow.nodes.map((n) => [n.id, n]));
        return flow.edges.map((e) => {
            const source = byId.get(e.source);
            return {
                id: e.id,
                type: 'wire',
                source: e.source,
                sourceHandle: e.sourceHandle,
                target: e.target,
                targetHandle: 'in',
                className: classNames(
                    source && tint(wireToken(source, e.sourceHandle, slots?.available.get(e.source), tokens)),
                    highlight && (highlight.takenEdges.has(e.id) ? 'taken' : 'untaken'),
                ),
                data: {onRemove: removeEdge} satisfies EdgeData,
            };
        });
    }, [flow.nodes, flow.edges, highlight, removeEdge, slots, tokens]);

    const onNodesChange = useCallback(
        (changes: NodeChangeset) => {
            let nodes = flow.nodes;
            let edges = flow.edges;
            let touched = false;
            const sized = new Map<string, { width: number; height: number }>();

            for (const change of changes) {
                if (change.type === 'dimensions' && change.dimensions) {
                    sized.set(change.id, change.dimensions);
                } else if (change.type === 'position' && change.position) {
                    // A card picked up mid-slide stays under the pointer.
                    stopSliding();
                    const {position} = change;
                    nodes = nodes.map((n) => (n.id === change.id ? {...n, position} : n));
                    touched = true;
                } else if (change.type === 'remove') {
                    nodes = nodes.filter((n) => n.id !== change.id);
                    edges = edges.filter((e) => e.source !== change.id && e.target !== change.id);
                    touched = true;
                    if (selectedNodeId === change.id) onSelect(null);
                }
            }
            if (sized.size > 0) {
                // Unchanged sizes keep the same map, so a re-report rebuilds nothing.
                setMeasured((prev) =>
                    [...sized].every(([id, size]) => prev.get(id)?.width === size.width && prev.get(id)?.height === size.height)
                        ? prev
                        : new Map([...prev, ...sized]),
                );
            }
            if (touched) onChange({...flow, nodes, edges});
        },
        [flow, onChange, onSelect, selectedNodeId, stopSliding],
    );

    const onEdgesChange = useCallback(
        (changes: EdgeChangeset) => {
            const removed = new Set(
                changes.getByType('remove').map((c) => c.id),
            );
            if (removed.size === 0) return;
            onChange({...flow, edges: flow.edges.filter((e) => !removed.has(e.id))});
        },
        [flow, onChange],
    );

    const onConnect = useCallback(
        (connection: Connection) => {
            if (!connection.source || !connection.target || !connection.sourceHandle) return;
            if (connection.source === connection.target) return;
            onChange(connectNodes(flow, connection.source, connection.sourceHandle, connection.target));
        },
        [flow, onChange],
    );

    /** The trigger under a drag, found by element rather than coordinates to avoid pan/zoom maths. */
    const triggerAt = useCallback(
        (target: EventTarget): string | null => {
            const id =
                target instanceof Element ? target.closest('.react-flow__node')?.getAttribute('data-id') : null;
            return id && flow.nodes.some((n) => n.id === id && n.kind === 'trigger.outlook') ? id : null;
        },
        [flow.nodes],
    );

    const onDragOver = useCallback(
        (event: React.DragEvent) => {
            event.preventDefault();
            const {types} = event.dataTransfer;
            if (types.includes(NODE_DRAG_TYPE)) {
                event.dataTransfer.dropEffect = 'move';
                return;
            }
            // From outside the app, e.g. an Outlook email. Only a trigger accepts it.
            // Never 'move': Outlook would take the email out of the mailbox.
            setMailDrag(true);
            const id = triggerAt(event.target);
            setDropTarget(id);
            event.dataTransfer.dropEffect = id ? 'copy' : 'none';
        },
        [triggerAt],
    );

    const onDrop = useCallback(
        (event: React.DragEvent) => {
            event.preventDefault();
            const {dataTransfer} = event;
            if (!dataTransfer.types.includes(NODE_DRAG_TYPE)) {
                setDropTarget(null);
                setMailDrag(false);
                const id = triggerAt(event.target);
                if (!id) return;
                onRunOutlookDrag(id, {
                    text: dataTransfer.getData('text/plain'),
                    fileNames: [...dataTransfer.files].map((file) => file.name),
                    types: [...dataTransfer.types],
                });
                return;
            }
            const kind = dataTransfer.getData(NODE_DRAG_TYPE) as NodeKind;
            if (!kind || !NODE_KIND_META[kind]) return;
            const bounds = wrapper.current?.getBoundingClientRect();
            if (!bounds) return;

            // Approximate placement: the node is immediately draggable, and skipping
            // the viewport transform keeps this free of a provider wrapper.
            const id = mintNodeId(flow, kind);
            const node = makeNode(
                kind,
                id,
                {x: event.clientX - bounds.left - 116, y: event.clientY - bounds.top - 40},
                offered.current,
            );
            onChange({...flow, nodes: [...flow.nodes, node]});
            onSelect(id);
        },
        [flow, onChange, onSelect, onRunOutlookDrag, triggerAt],
    );

    return (
        <div className={`canvas-wrap${mailDrag ? ' email-drag' : ''}`} ref={wrapper}>
            <ReactFlow
                nodes={rfNodes}
                edges={rfEdges}
                nodeTypes={nodeTypes}
                edgeTypes={edgeTypes}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                onNodeClick={(_e, node) => onSelect(node.id)}
                onNodeDoubleClick={(_e, node) => {
                    if ((node.data as NodeData).flowNode.kind === 'subflow') onOpenSubflow(node.id);
                }}
                onNodeContextMenu={(e, node) => {
                    const {flowNode} = node.data as NodeData;
                    if (menuItems(flowNode).length === 0) return;
                    e.preventDefault();
                    setMenu({node: flowNode, x: e.clientX, y: e.clientY});
                }}
                onPaneClick={() => onSelect(null)}
                onDrop={onDrop}
                onDragOver={onDragOver}
                // Moving from an element onto its child also fires a leave; only
                // leaving the canvas altogether clears the target.
                onDragLeave={(e) => {
                    if (e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) return;
                    setDropTarget(null);
                    setMailDrag(false);
                }}
                fitView
                fitViewOptions={{maxZoom: 1}}
                minZoom={MIN_ZOOM}
                maxZoom={MAX_ZOOM}
                // Delete alongside Backspace, for whichever key the keyboard has. React
                // Flow ignores both while a field has focus, so the inspector is safe.
                deleteKeyCode={['Backspace', 'Delete']}
                // A wire is thin; this is the invisible width that catches the pointer.
                defaultEdgeOptions={{animated: false, interactionWidth: 24}}
            >
                <Background variant={BackgroundVariant.Dots} gap={22} size={1} color={cssVar('--grid')}/>
                <TidyControls flow={flow} canvas={wrapper} onArrange={arrange}/>
                <MiniMap
                    pannable
                    zoomable
                    maskColor={cssVar('--scrim')}
                    nodeColor={(n) => cssVar(`--k-${NODE_KIND_META[(n.data as NodeData).flowNode.kind].token}`)}
                />
            </ReactFlow>

            {overlay}

            {menu && (
                <ContextMenu
                    x={menu.x}
                    y={menu.y}
                    label={menu.node.name}
                    items={menuItems(menu.node)}
                    onClose={() => setMenu(null)}
                />
            )}

            {flow.nodes.length === 0 && (
                <div className="canvas-empty">
                    <div className="empty">
                        Nothing on the canvas yet. Drag a <b>Mailbox Trigger</b> in from the left to
                        say which mailbox this flow watches — a flow can hold several, or none at all.
                    </div>
                </div>
            )}
        </div>
    );
}
