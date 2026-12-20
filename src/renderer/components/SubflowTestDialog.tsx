import type { JSX } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { findInput, type Flow, inputSlots, slotTypeLabel } from '@shared/flow';
import type { RunFocus } from '@shared/ipc';
import { type Pass, type Run, type RunSummary, subflowCalls } from '@shared/trace';
import { errorMessage } from '@shared/util';
import { time } from '../format';
import { Modal } from './Modal';

/**
 * Run a sub-flow on its own, from its Input: on the email of an earlier run that
 * went through it, given what it was given there, which can be changed first.
 */

/** How many runs through the sub-flow it offers. */
const LIMIT = 25;

interface Props {
    /** The sub-flow. */
    flow: Flow;
    /** The workspace's runs, newest first, of which those that went through the sub-flow are offered. */
    runs: RunSummary[];
    /** The run, and pass through the sub-flow, to start on. */
    initial?: RunFocus;

    onClose(): void;

    onRun(fromRunId: string, inputs: Record<string, unknown>): void;
}

/** A pass through the sub-flow, in a run: a Sub-flow node's, or the run itself when it ran the sub-flow on its own. */
interface Through {
    seq: number;
    label: string;
    /** What its Input was given; undefined for a pass from before Inputs recorded it. */
    given: Record<string, unknown> | undefined;
}

/** What the Input of a sub-flow's first pass was given, if it recorded it. */
const givenTo = (passes: readonly Pass[] | undefined): Record<string, unknown> | undefined =>
    passes?.[0]?.nodeKind === 'subflow.input' ? passes[0].provided : undefined;

/** The passes through `flowId` in `run`. */
function throughs(run: Run, flowId: string): Through[] {
    if (run.flowId === flowId) return [{seq: 0, label: 'Run on its own', given: givenTo(run.passes)}];
    return subflowCalls(run, flowId).map(({pass, within}): Through => ({
        seq: pass.seq,
        label: `pass ${pass.seq} · ${[run.flowName, ...within.map((p) => p.nodeName), pass.nodeName].join(' › ')}`,
        given: givenTo(pass.children),
    }));
}

export function SubflowTestDialog({flow, runs, initial, onClose, onRun}: Props): JSX.Element {
    const offered = useMemo(
        () => runs.filter((r) => r.status !== 'running' && (r.flowId === flow.id || r.subflows?.includes(flow.id))).slice(0, LIMIT),
        [runs, flow.id],
    );
    const takes = useMemo(() => {
        const input = findInput(flow);
        return input?.config.kind === 'subflow.input' ? inputSlots(input.config) : [];
    }, [flow]);

    const [runId, setRunId] = useState<string | null>(initial?.runId ?? offered[0]?.id ?? null);
    const [run, setRun] = useState<Run | null>(null);
    const [seq, setSeq] = useState<number | undefined>(initial?.seq);
    /** Each input as JSON text, as typed. */
    const [texts, setTexts] = useState<Record<string, string>>({});
    const [problem, setProblem] = useState<string | null>(null);

    useEffect(() => {
        if (!runId) return;
        let live = true;
        void window.api.runs.get(runId).then((loaded) => {
            if (live) setRun(loaded);
        });
        return () => {
            live = false;
        };
    }, [runId]);

    const passes = run && run.id === runId ? throughs(run, flow.id) : [];
    const through = passes.find((p) => p.seq === seq) ?? passes.at(-1);

    // The inputs as that pass was given them, whenever another pass is picked.
    useEffect(() => {
        setTexts(Object.fromEntries(takes.map((slot) => [slot.name, JSON.stringify(through?.given?.[slot.name] ?? null, null, 2)])));
        setProblem(null);
        // Keyed by what was picked, not by the objects, which a run update rebuilds.
    }, [runId, through?.seq, run?.id, takes]);

    const start = (): void => {
        if (!runId) return;
        const inputs: Record<string, unknown> = {};
        for (const slot of takes) {
            try {
                inputs[slot.name] = JSON.parse(texts[slot.name] ?? 'null');
            } catch (e) {
                setProblem(`${slot.name} is not JSON: ${errorMessage(e)}`);
                return;
            }
        }
        onRun(runId, inputs);
    };

    return (
        <Modal
            wide
            onClose={onClose}
            title={
                <>
                    Run on its own — pick an earlier run
                    <span className="spacer"/>
                    <span className="badge">{flow.name}</span>
                </>
            }
            footer={
                <>
                    <button onClick={onClose}>Cancel</button>
                    <button className="primary" disabled={!runId || !through} onClick={start}>
                        Run {flow.name} on its own
                    </button>
                </>
            }
        >
            <div className="hint block">
                Runs only this sub-flow, from its Input, on the email of a run that went through it — found again in
                its mailbox — given what it was given there, which you can change first. It is a test run: a Send holds
                its
                drafts, but a Create email drafts and a Move email files. Its drafts count against this sub-flow, not
                the flow that ran it, so it may draft a reply that flow already drafted.
            </div>
            {offered.length === 0 && (
                <div className="empty">
                    No run has gone through {flow.name} yet. Run a flow that runs it, then come back.
                </div>
            )}
            {offered.map((r) => (
                <div
                    key={r.id}
                    className={`list-row${r.id === runId ? ' active' : ''}`}
                    onClick={() => {
                        setRunId(r.id);
                        setSeq(undefined);
                    }}
                >
                    <div className="grow">
                        <strong>{r.subject || '(no subject)'}</strong>
                        <div className="desc">
                            {r.senderEmail} · {r.flowId === flow.id ? 'on its own' : `in ${r.flowName}`} · {time(r.startedAt)}
                        </div>
                    </div>
                </div>
            ))}

            {passes.length > 1 && (
                <label className="field">
                    <span>Which pass through it</span>
                    <select value={through?.seq ?? ''} onChange={(e) => setSeq(Number(e.target.value))}>
                        {passes.map((p) => (
                            <option key={p.seq} value={p.seq}>
                                {p.label}
                            </option>
                        ))}
                    </select>
                </label>
            )}

            {through && takes.length > 0 && (
                <>
                    {through.given === undefined && (
                        <div className="hint warn">
                            That pass is from before LitPath recorded what a sub-flow is given: type each input below.
                        </div>
                    )}
                    {takes.map((slot) => (
                        <label key={slot.name} className="field">
                            <span>
                                {slot.name} · {slotTypeLabel(slot.type)}
                            </span>
                            <textarea
                                rows={6}
                                spellCheck={false}
                                value={texts[slot.name] ?? ''}
                                onChange={(e) => setTexts({...texts, [slot.name]: e.target.value})}
                            />
                        </label>
                    ))}
                </>
            )}
            {through && takes.length === 0 && <div className="hint block">It takes only the email.</div>}
            {problem && <div className="err-banner">{problem}</div>}
        </Modal>
    );
}
