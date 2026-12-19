import { cpSync, existsSync } from 'node:fs';
import { type ContinuedFrom, everyPass, type Pass, type Run } from '@shared/trace';
import { runFilesDir } from '../paths';

/**
 * A finished run wound back to just before one of its passes: what a run that
 * continues it from there starts with. The passes before that one are kept as
 * they ran, with the slots they filled; from that pass's node on, the flow runs
 * again as it now is. The run wound back is left as it was.
 *
 * A pass inside a sub-flow is wound back to as well: the run's own flow picks up
 * at the Sub-flow node that ran it, which goes back into its sub-flow, keeping
 * the sub-flow's passes before that one, and picks up there — `inside` says
 * where, as deep as the sub-flows go.
 */
export interface Rewound extends ContinuedFrom {
    /** The node of the run's own flow it picks up at: the pass's, or the Sub-flow node's it ran inside. */
    topNodeId: string;
    /** The passes before the one wound back to, as they ran, in the run's own flow. */
    passes: Pass[];
    path: string[];
    edgePath: string[];
    /** Every slot those passes filled. */
    data: Record<string, unknown>;
    /** Where in a sub-flow it picks up, when the pass wound back to ran in one. */
    inside?: Resume;
    /** The wound-back run's scratch space, which those slots may name files in. */
    filesDir: string;
}

/**
 * Where a continued run picks up inside a sub-flow: the Sub-flow node's pass it
 * goes back into, the sub-flow's passes before the one it picks up at, and the
 * slots they filled — what the sub-flow was given among them, as its Input
 * recorded it.
 */
export interface Resume {
    /** The Sub-flow node's pass gone back into, which keeps its number. */
    callSeq: number;
    /** The sub-flow's node it picks up at: the pass's, or a Sub-flow node's it ran inside, deeper still. */
    nodeId: string;
    /** The sub-flow's passes before it, as they ran. */
    passes: Pass[];
    edgePath: string[];
    data: Record<string, unknown>;
    inside?: Resume;
}

/** Each slot the passes filled, a later one over an earlier. */
const filled = (passes: Pass[]): Record<string, unknown> =>
    Object.assign({}, ...passes.map((p) => p.provided ?? {})) as Record<string, unknown>;

/**
 * What a run of `passes` starts with besides the email: what their Input was
 * given, when they are a sub-flow's. The Input reads it rather than fills it, so
 * a run picking up at the Input itself needs it from here.
 */
const givenAtStart = (passes: readonly Pass[]): Record<string, unknown> | undefined =>
    passes[0]?.nodeKind === 'subflow.input' ? passes[0].provided : undefined;

/** Where the pass `seq` is among `passes`: its index, then its index among that pass's sub-flow passes, and so on. */
function locate(passes: readonly Pass[], seq: number): number[] | null {
    for (const [i, pass] of passes.entries()) {
        if (pass.seq === seq) return [i];
        const deeper = pass.children ? locate(pass.children, seq) : null;
        if (deeper) return [i, ...deeper];
    }
    return null;
}

/** `call`'s sub-flow wound back to just before the pass at `at`, the first index among its passes. */
function resumeIn(call: Pass, at: number[]): Resume {
    const [index = 0, ...deeper] = at;
    const children = call.children ?? [];
    const pass = children[index];
    if (!pass) throw new Error(`Pass ${call.seq} has no pass at ${index} in its sub-flow.`);
    const given = givenAtStart(children);
    // The first nightlies with sub-flows kept no record of what an Input was given, which picking up inside needs.
    if (children[0]?.nodeKind === 'subflow.input' && given === undefined) {
        throw new Error(
            `Pass ${pass.seq} ran inside “${call.subflow?.flowName ?? call.nodeName}” before LitPath recorded what a sub-flow is given, so the run can't pick up there. Continue from pass ${call.seq}, ${call.nodeName}, which runs it again.`,
        );
    }
    // A sub-flow's passes and its edges are written one a pass, as the run's own are.
    const passes = structuredClone(children.slice(0, index));
    return {
        callSeq: call.seq,
        nodeId: pass.nodeId,
        passes,
        edgePath: (call.edgePath ?? []).slice(0, index),
        data: {...given, ...filled(passes)},
        ...(deeper.length > 0 ? {inside: resumeIn(pass, deeper)} : {}),
    };
}

/** `run` wound back to just before its pass `seq`, which may have run in a sub-flow. Throws when it has no such pass. */
export function rewind(run: Run, seq: number): Rewound {
    const at = locate(run.passes, seq);
    const pass = at && everyPass(run.passes).find((p) => p.seq === seq);
    const [index = 0, ...deeper] = at ?? [];
    const top = run.passes[index];
    if (!at || !pass || !top) {
        throw new Error(
            run.passes.length === 0
                ? `Run ${run.id} has no passes to continue from.`
                : `Run ${run.id} has no pass ${seq}: its passes are numbered 1 to ${Math.max(...everyPass(run.passes).map((p) => p.seq))}.`,
        );
    }
    // A path and its edges are written one a pass: the passes before this one,
    // and the edge each left by, which ends at this one.
    const passes = structuredClone(run.passes.slice(0, index));
    return {
        runId: run.id,
        seq,
        nodeId: pass.nodeId,
        nodeName: pass.nodeName,
        topNodeId: top.nodeId,
        passes,
        path: run.path.slice(0, index),
        edgePath: run.edgePath.slice(0, index),
        data: {...givenAtStart(run.passes), ...filled(passes)},
        ...(deeper.length > 0 ? {inside: resumeIn(top, deeper)} : {}),
        filesDir: runFilesDir(run.id),
    };
}

/** The deepest pass number `resume` carries, its Sub-flow nodes' passes included, or 0. */
export function lastCarried(resume: Resume | undefined): number {
    if (!resume) return 0;
    return Math.max(resume.callSeq, ...everyPass(resume.passes).map((p) => p.seq), lastCarried(resume.inside));
}

/** `pass` marked carried, and the passes of the sub-flow it ran with it. */
const carry = (pass: Pass): Pass => ({
    ...pass,
    carried: true,
    ...(pass.children ? {children: pass.children.map(carry)} : {}),
});

/** `resume` with every pass it carries marked carried, at every depth. */
function markCarried(resume: Resume): Resume {
    return {
        ...resume,
        passes: resume.passes.map(carry),
        ...(resume.inside ? {inside: markCarried(resume.inside)} : {}),
    };
}

/**
 * The wound-back passes and slots, moved into the run continuing them: its
 * scratch space gets a copy of the old run's files, and every path into the old
 * one now names the copy. A processor's file tools reach only its own run's
 * folder, and the old run may be deleted while this one still needs its files.
 */
export function carryOver(rewound: Rewound, scratchDir: string): Pick<Rewound, 'passes' | 'data' | 'inside'> {
    const carried = {
        passes: rewound.passes.map(carry),
        data: rewound.data,
        ...(rewound.inside ? {inside: markCarried(rewound.inside)} : {}),
    };
    if (!existsSync(rewound.filesDir)) return carried;
    cpSync(rewound.filesDir, scratchDir, {recursive: true});
    // Paths are rebased in the JSON as written, so a path escaped on the way in
    // (a Windows backslash) matches as it is stored.
    const inJson = (path: string): string => JSON.stringify(path).slice(1, -1);
    return JSON.parse(
        JSON.stringify(carried).replaceAll(inJson(rewound.filesDir), inJson(scratchDir)),
    ) as Pick<Rewound, 'passes' | 'data' | 'inside'>;
}
