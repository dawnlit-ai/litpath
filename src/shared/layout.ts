import { type Flow, type FlowNode, hasInput, outputPorts, type PortTone } from './flow';

/**
 * Tidying a canvas: every node placed again, left to right in columns along its
 * wires, as a layered drawing (Sugiyama's method, cut down to what a flow
 * needs). A run reads left to right, so each node sits a column after every
 * node that leads to it; the nodes of a column are ordered so few wires cross,
 * each port's wire leaving above the next port's; and then set at the heights
 * that keep wires straightest, the main path (a step's first, "flow" port)
 * before the error ports, with every card moved out of the way of the wires
 * that pass its column on their way further — to a shared Failed, say — so no
 * wire hides behind a card. Flows that share no wire are stacked one under
 * another, and nodes with no wire at all are set in a row underneath.
 */

export interface XY {
    x: number;
    y: number;
}

/** How big a card is, and where its wires meet it, measured down from its top. */
export interface NodeBox {
    width: number;
    height: number;
    /** Where the wire in meets the card. */
    inY: number;
    /** Where each output port's wire leaves, by port id. */
    outY: Readonly<Record<string, number>>;
}

/** About what the canvas draws a card as, for when nothing has measured it. */
export function estimateBox(node: FlowNode): NodeBox {
    const ports = outputPorts(node);
    const head = 78;
    const row = 27;
    const height = head + ports.length * row + 8;
    return {
        width: 232,
        height,
        inY: height / 2,
        outY: Object.fromEntries(ports.map((port, i) => [port.id, head + i * row + row / 2])),
    };
}

/** Between columns: room for a wire to bend. */
const COLUMN_GAP = 110;
/** Between two cards in a column. */
const ROW_GAP = 36;
/**
 * A wire that skips a column keeps a lane through it, where it runs: this
 * thick, this clear of the cards beside it, and held to its wire this hard.
 */
const LANE = 10;
const LANE_GAP = 16;
const LANE_PULL = 100;
/** Between flows that share no wire, and between the rows of unwired nodes. */
const PART_GAP = 90;

/** How strongly a wire pulls its two ends level: the main path most. */
const PULL: Record<PortTone, number> = {flow: 3, match: 2, fallback: 1, error: 1};

/** A wire between two nodes, by their places in `flow.nodes`. */
interface Wire {
    from: number;
    to: number;
    port: string;
    /** The port's place among its node's ports, top first. */
    rank: number;
    pull: number;
    /** Runs back against the drawing's direction: a loop. Left out of the layout. */
    back: boolean;
}

/** A node, or the lane a wire keeps through a column it skips. */
interface Vertex {
    /** A lane's grows to the height its wire falls or climbs across the column. */
    box: NodeBox;
    /** The node's place in `flow.nodes`. */
    node?: number;
    /** A lane's wire. */
    lane?: Span;
    layer: number;
    y: number;
}

/** A wire from card to card, by vertex, however many columns it skips. */
interface Span {
    from: number;
    to: number;
    port: string;
    pull: number;
}

/** One column's step of a wire, for ordering the columns. */
interface Segment {
    from: number;
    to: number;
    port: string;
    rank: number;
}

/**
 * Where tidying puts each node of `flow`, by id: the top-left of its card.
 * `measure` gives each card's size and where its wires meet it; the whole
 * drawing keeps the top-left corner the nodes had.
 */
export function tidyLayout(flow: Flow, measure: (node: FlowNode) => NodeBox = estimateBox): Map<string, XY> {
    const {nodes} = flow;
    const placed = new Map<string, XY>();
    if (nodes.length === 0) return placed;

    const index = new Map(nodes.map((node, i) => [node.id, i]));
    const ports = nodes.map((node) => outputPorts(node));
    const boxes = nodes.map((node) => measure(node));

    const outs: Wire[][] = nodes.map(() => []);
    const ins: Wire[][] = nodes.map(() => []);
    for (const edge of flow.edges) {
        const from = index.get(edge.source);
        const to = index.get(edge.target);
        if (from === undefined || to === undefined || from === to) continue;
        const rank = ports[from]!.findIndex((port) => port.id === edge.sourceHandle);
        const tone = ports[from]![rank]?.tone ?? 'fallback';
        const wire = {
            from,
            to,
            port: edge.sourceHandle,
            rank: rank < 0 ? ports[from]!.length : rank,
            pull: PULL[tone],
            back: false
        };
        outs[from]!.push(wire);
        ins[to]!.push(wire);
    }
    for (const list of outs) list.sort((a, b) => a.rank - b.rank);

    const parts = connectedParts(nodes.length, outs);
    const corner = {
        x: Math.min(...nodes.map((n) => n.position.x)),
        y: Math.min(...nodes.map((n) => n.position.y)),
    };
    const topFirst = (a: number, b: number): number =>
        nodes[a]!.position.y - nodes[b]!.position.y || nodes[a]!.position.x - nodes[b]!.position.x;

    // Each flow, in the order they stood down the canvas, one under the next.
    let top = 0;
    let widest = 0;
    const loose: number[] = [];
    for (const part of parts.map((p) => p.sort(topFirst)).sort((a, b) => topFirst(a[0]!, b[0]!))) {
        if (part.length === 1 && outs[part[0]!]!.length === 0 && ins[part[0]!]!.length === 0) {
            loose.push(part[0]!);
            continue;
        }
        const drawn = layoutPart(part, nodes, boxes, outs, ins, topFirst);
        for (const [i, at] of drawn.at) placed.set(nodes[i]!.id, {x: corner.x + at.x, y: corner.y + top + at.y});
        top += drawn.height + PART_GAP;
        widest = Math.max(widest, drawn.width);
    }

    // The unwired nodes, in rows as wide as the widest flow, four cards at the least.
    const rowWidth = Math.max(widest, 4 * (232 + COLUMN_GAP));
    let x = 0;
    let rowHeight = 0;
    for (const i of loose.sort(topFirst)) {
        const box = boxes[i]!;
        if (x > 0 && x + box.width > rowWidth) {
            top += rowHeight + PART_GAP;
            x = 0;
            rowHeight = 0;
        }
        placed.set(nodes[i]!.id, {x: corner.x + x, y: corner.y + top});
        x += box.width + COLUMN_GAP;
        rowHeight = Math.max(rowHeight, box.height);
    }

    for (const [id, at] of placed) placed.set(id, {x: Math.round(at.x), y: Math.round(at.y)});
    return placed;
}

/** The nodes, by place, of each group joined by wires, whichever way they run. */
function connectedParts(count: number, outs: Wire[][]): number[][] {
    const root = Array.from({length: count}, (_, i) => i);
    const find = (i: number): number => {
        while (root[i] !== i) i = root[i] = root[root[i]!]!;
        return i;
    };
    for (const list of outs) for (const wire of list) root[find(wire.from)] = find(wire.to);
    const parts = new Map<number, number[]>();
    for (let i = 0; i < count; i++) {
        const r = find(i);
        parts.set(r, [...(parts.get(r) ?? []), i]);
    }
    return [...parts.values()];
}

/** One group of wired-together nodes, laid out from (0, 0): each node's top-left, and the drawing's size. */
function layoutPart(
    part: number[],
    nodes: readonly FlowNode[],
    boxes: readonly NodeBox[],
    outs: Wire[][],
    ins: Wire[][],
    topFirst: (a: number, b: number) => number,
): { at: Map<number, XY>; width: number; height: number } {
    // Where the drawing starts: where runs start, then whatever nothing leads to,
    // then (for a group that is all loop) wherever stood leftmost.
    const starts = part.filter((i) => !hasInput(nodes[i]!.kind)).sort(topFirst);
    const sources = part.filter((i) => hasInput(nodes[i]!.kind) && ins[i]!.length === 0).sort(topFirst);
    const rest = [...part].sort((a, b) => nodes[a]!.position.x - nodes[b]!.position.x || topFirst(a, b));

    // A walk along the wires, each port's before the next one's: a wire back to a
    // node still being walked closes a loop, and is drawn but not laid out by.
    const state = new Map<number, 'walking' | 'walked'>();
    const finished: number[] = [];
    const fromStart = new Set<number>();
    const walk = (i: number, startReached: boolean): void => {
        state.set(i, 'walking');
        if (startReached) fromStart.add(i);
        for (const wire of outs[i]!) {
            const seen = state.get(wire.to);
            if (seen === 'walking') wire.back = true;
            else if (!seen) walk(wire.to, startReached);
        }
        state.set(i, 'walked');
        finished.push(i);
    };
    for (const i of starts) if (!state.has(i)) walk(i, true);
    for (const i of [...sources, ...rest]) if (!state.has(i)) walk(i, false);

    // Columns: each node one after the furthest node that leads to it. A node no
    // start leads to sits instead just before the first node it leads to, so a
    // stray branch waits beside where it joins rather than out at the left.
    const layer = new Map<number, number>(part.map((i) => [i, 0]));
    for (const i of [...finished].reverse()) {
        for (const wire of outs[i]!) {
            if (!wire.back) layer.set(wire.to, Math.max(layer.get(wire.to)!, layer.get(i)! + 1));
        }
    }
    for (const i of finished) {
        if (fromStart.has(i)) continue;
        const next = outs[i]!.filter((wire) => !wire.back).map((wire) => layer.get(wire.to)!);
        if (next.length > 0) layer.set(i, Math.min(...next) - 1);
    }

    // Vertices: the nodes, and a lane in each column a wire skips.
    const vertices: Vertex[] = [];
    const segmentsOut: Segment[][] = [];
    const segmentsIn: Segment[][] = [];
    const add = (vertex: Vertex): number => {
        segmentsOut.push([]);
        segmentsIn.push([]);
        return vertices.push(vertex) - 1;
    };
    const link = (segment: Segment): void => {
        segmentsOut[segment.from]!.push(segment);
        segmentsIn[segment.to]!.push(segment);
    };
    const vertexOf = new Map(part.map((i) => [i, add({box: boxes[i]!, node: i, layer: layer.get(i)!, y: 0})]));
    const spans: Span[] = [];
    for (const i of part) {
        for (const wire of outs[i]!) {
            if (wire.back) continue;
            // A wire that skips columns pulls its ends only lightly: the short wires
            // set the drawing's shape, and the long ones are kept clear of cards.
            const skips = layer.get(wire.to)! - layer.get(i)! > 1;
            const span = {
                from: vertexOf.get(i)!,
                to: vertexOf.get(wire.to)!,
                port: wire.port,
                pull: wire.pull * (skips ? 0.25 : 1)
            };
            spans.push(span);
            let from = span.from;
            let {port, rank} = wire;
            for (let l = layer.get(i)! + 1; l < layer.get(wire.to)!; l++) {
                const box = {width: 0, height: LANE, inY: LANE / 2, outY: {}};
                const through = add({box, lane: span, layer: l, y: 0});
                link({from, to: through, port, rank});
                from = through;
                port = '';
                rank = 0;
            }
            link({from, to: span.to, port, rank});
        }
    }
    const portCount = (v: number): number => {
        const node = vertices[v]!.node;
        return node === undefined ? 1 : Math.max(1, outputPorts(nodes[node]!).length);
    };

    // The first order down each column: as the walk along the wires meets them.
    const depth = Math.max(...vertices.map((v) => v.layer)) + 1;
    let columns: number[][] = Array.from({length: depth}, () => []);
    const met = new Set<number>();
    const meet = (v: number): void => {
        met.add(v);
        columns[vertices[v]!.layer]!.push(v);
        for (const segment of segmentsOut[v]!) if (!met.has(segment.to)) meet(segment.to);
    };
    for (const i of [...starts, ...sources, ...rest]) if (!met.has(vertexOf.get(i)!)) meet(vertexOf.get(i)!);
    for (let v = 0; v < vertices.length; v++) if (!met.has(v)) meet(v);
    columns = fewestCrossings(columns, segmentsOut, segmentsIn, portCount);

    // Across: each column as wide as its widest card.
    const widths = columns.map((column) => Math.max(0, ...column.map((v) => vertices[v]!.box.width)));
    const left: number[] = [0];
    for (let l = 1; l < columns.length; l++) left.push(left[l - 1]! + widths[l - 1]! + COLUMN_GAP);

    placeHeights(columns, vertices, spans, left, widths);

    const cards = vertices.filter((v) => v.node !== undefined);
    const top = Math.min(...cards.map((v) => v.y));
    const at = new Map(cards.map((v) => [v.node!, {x: left[v.layer]!, y: v.y - top}]));
    return {
        at,
        width: left.at(-1)! + widths.at(-1)!,
        height: Math.max(...cards.map((v) => v.y + v.box.height)) - top,
    };
}

/** Where a wire leaves by `port`: a lane's, or a port the card did not report, from its middle. */
const outY = (box: NodeBox, port: string): number => box.outY[port] ?? box.height / 2;

/**
 * Reorders each column so fewer wires cross: each node moved to the average
 * place of the nodes it is wired to in the column before, then the column
 * after, and over again, keeping the order that crossed least. A wire leaves
 * from its port, so a node's first port's wire counts as above its last's.
 */
function fewestCrossings(
    columns: number[][],
    segmentsOut: readonly Segment[][],
    segmentsIn: readonly Segment[][],
    portCount: (v: number) => number,
): number[][] {
    const place = new Map<number, number>();
    const portPlace = (segment: Segment): number =>
        place.get(segment.from)! + (segment.rank + 1) / (portCount(segment.from) + 1) - 0.5;

    const crossings = (): number => {
        let count = 0;
        for (const column of columns) {
            const wires = column.flatMap((v) => segmentsOut[v]!.map((s) => [portPlace(s), place.get(s.to)!] as const));
            for (let a = 0; a < wires.length; a++) {
                for (let b = a + 1; b < wires.length; b++) {
                    const [fromA, toA] = wires[a]!;
                    const [fromB, toB] = wires[b]!;
                    if ((fromA - fromB) * (toA - toB) < 0) count++;
                }
            }
        }
        return count;
    };
    const reorder = (column: number[], key: (v: number) => number | undefined): number[] => {
        const keyed = column.map((v, i) => ({v, key: key(v) ?? i}));
        return keyed.sort((a, b) => a.key - b.key).map((k) => k.v);
    };
    const mean = (values: number[]): number | undefined =>
        values.length === 0 ? undefined : values.reduce((sum, value) => sum + value, 0) / values.length;

    for (const column of columns) column.forEach((v, i) => place.set(v, i));
    let best = columns.map((column) => [...column]);
    let fewest = crossings();
    for (let round = 0; round < 12 && fewest > 0; round++) {
        for (let l = 1; l < columns.length; l++) {
            columns[l] = reorder(columns[l]!, (v) => mean(segmentsIn[v]!.map(portPlace)));
            columns[l]!.forEach((v, i) => place.set(v, i));
        }
        for (let l = columns.length - 2; l >= 0; l--) {
            columns[l] = reorder(columns[l]!, (v) => mean(segmentsOut[v]!.map((s) => place.get(s.to)!)));
            columns[l]!.forEach((v, i) => place.set(v, i));
        }
        const count = crossings();
        if (count < fewest) {
            fewest = count;
            best = columns.map((column) => [...column]);
        }
    }
    return best;
}

/**
 * How high a wire is as it passes `x`. React Flow draws a wire from a port on a
 * card's right to the next card's left as a bezier curve whose two handles
 * reach half the way across, level with the ends.
 */
function curveY(sx: number, sy: number, tx: number, ty: number, x: number): number {
    const dx = tx - sx;
    if (dx <= 0 || x <= sx) return sy;
    if (x >= tx) return ty;
    // x runs one way along the curve, so halving finds where it reaches `x`.
    let low = 0;
    let high = 1;
    for (let k = 0; k < 30; k++) {
        const t = (low + high) / 2;
        if (dx * (1.5 * t * (1 - t) + t * t * t) < x - sx) low = t;
        else high = t;
    }
    const t = (low + high) / 2;
    return sy + (ty - sy) * t * t * (3 - 2 * t);
}

/**
 * Sets each vertex's `y`: each card as level with the cards it is wired to as
 * the rest of its column allows, and out of the way of the wires that pass
 * through the column. Column by column, left to right and then back, each card
 * asks for where its wires would run flat, the stronger wires asking harder;
 * each lane asks, much harder, for where its wire's curve crosses the column;
 * and the column is packed as near to that as it fits without overlapping.
 */
function placeHeights(
    columns: number[][],
    vertices: Vertex[],
    spans: readonly Span[],
    left: readonly number[],
    widths: readonly number[],
): void {
    const spansIn: Span[][] = vertices.map(() => []);
    const spansOut: Span[][] = vertices.map(() => []);
    for (const span of spans) {
        spansOut[span.from]!.push(span);
        spansIn[span.to]!.push(span);
    }
    // Lanes may overlap one another: only a card needs keeping clear.
    const gap = (above: Vertex, below: Vertex): number => {
        if (above.lane && below.lane) return -above.box.height;
        return above.node !== undefined && below.node !== undefined ? ROW_GAP : LANE_GAP;
    };

    type Ask = { y: number; pull: number };
    const average = (asks: Ask[]): Ask | null => {
        const pull = asks.reduce((sum, ask) => sum + ask.pull, 0);
        return pull === 0 ? null : {y: asks.reduce((sum, ask) => sum + ask.y * ask.pull, 0) / pull, pull};
    };
    const fromLeft = (me: number): Ask | null =>
        average(spansIn[me]!.map((span) => {
            const from = vertices[span.from]!;
            return {y: from.y + outY(from.box, span.port) - vertices[me]!.box.inY, pull: span.pull};
        }));
    const fromRight = (me: number): Ask | null =>
        average(spansOut[me]!.map((span) => {
            const to = vertices[span.to]!;
            return {y: to.y + to.box.inY - outY(vertices[me]!.box, span.port), pull: span.pull};
        }));
    /** Where a lane's wire crosses its column, which the lane grows to cover. */
    const laneAsk = (vertex: Vertex): Ask => {
        const span = vertex.lane!;
        const from = vertices[span.from]!;
        const to = vertices[span.to]!;
        const at = (x: number): number =>
            curveY(
                left[from.layer]! + from.box.width,
                from.y + outY(from.box, span.port),
                left[to.layer]!,
                to.y + to.box.inY,
                x,
            );
        const enters = at(left[vertex.layer]!);
        const leaves = at(left[vertex.layer]! + widths[vertex.layer]!);
        vertex.box = {...vertex.box, height: Math.abs(leaves - enters) + LANE};
        return {y: Math.min(enters, leaves) - LANE / 2, pull: LANE_PULL};
    };

    const settle = (l: number, cardAsk: (v: number) => Ask | null): void => {
        const asks = new Map(columns[l]!.map((v) => {
            const vertex = vertices[v]!;
            return [v, vertex.lane ? laneAsk(vertex) : cardAsk(v) ?? {y: vertex.y, pull: 0.001}];
        }));
        // The cards keep their order; each lane goes between them where its wire
        // actually runs, passing a card on whichever side is nearer.
        const middle = (v: number): number => asks.get(v)!.y + vertices[v]!.box.height / 2;
        const cards = columns[l]!.filter((v) => !vertices[v]!.lane);
        const lanes = columns[l]!.filter((v) => vertices[v]!.lane).sort((a, b) => middle(a) - middle(b));
        const column: number[] = [];
        for (const card of cards) {
            while (lanes.length > 0 && middle(lanes[0]!) < middle(card)) column.push(lanes.shift()!);
            column.push(card);
        }
        column.push(...lanes);
        columns[l] = column;
        const tops = packNear(
            column.map((v) => asks.get(v)!.y),
            column.map((v) => asks.get(v)!.pull),
            column.map((v) => vertices[v]!.box.height),
            column.slice(1).map((v, i) => gap(vertices[column[i]!]!, vertices[v]!)),
        );
        column.forEach((v, i) => (vertices[v]!.y = tops[i]!));
    };

    for (let l = 0; l < columns.length; l++) settle(l, () => null);
    for (let round = 0; round < 10; round++) {
        for (let l = 1; l < columns.length; l++) settle(l, fromLeft);
        for (let l = columns.length - 2; l >= 0; l--) settle(l, fromRight);
    }
    for (let l = 1; l < columns.length; l++) settle(l, fromLeft);
    // Moving one card bends the wires of others: nudge the cards, each wanting to
    // stay where it is, until the lanes are clear.
    for (let round = 0; round < 6; round++) {
        for (let l = 0; l < columns.length; l++) settle(l, (v) => ({y: vertices[v]!.y, pull: 1}));
    }
}

/**
 * Tops for boxes stacked in this order, each `gaps` clear of the one above, as
 * near the tops they want as that allows: the least-squares answer, each want
 * weighted by its pull. Measured from where each box would sit packed tight,
 * the boxes' tops can only go down the column, which pooling adjacent wants
 * that disagree (the pool-adjacent-violators algorithm) solves exactly.
 */
function packNear(wanted: number[], pulls: number[], heights: number[], gaps: number[]): number[] {
    const tight: number[] = [0];
    for (let i = 1; i < wanted.length; i++) tight.push(tight[i - 1]! + heights[i - 1]! + gaps[i - 1]!);

    const pools: { sum: number; pull: number; count: number }[] = [];
    for (let i = 0; i < wanted.length; i++) {
        let pool = {sum: (wanted[i]! - tight[i]!) * pulls[i]!, pull: pulls[i]!, count: 1};
        while (pools.length > 0) {
            const last = pools.at(-1)!;
            if (last.sum / last.pull <= pool.sum / pool.pull) break;
            pools.pop();
            pool = {sum: last.sum + pool.sum, pull: last.pull + pool.pull, count: last.count + pool.count};
        }
        pools.push(pool);
    }

    const tops: number[] = [];
    for (const pool of pools) for (let k = 0; k < pool.count; k++) tops.push(pool.sum / pool.pull + tight[tops.length]!);
    return tops;
}
