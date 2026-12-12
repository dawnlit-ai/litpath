import type { AgentEvent } from '@dawnlit/agent-harness';
import { type LiveText, now, type TraceEvent } from '@shared/trace';

/**
 * What the CLI agents' runs say, as the agent harness reads it, shown where
 * Claude, agy and Codex show it alike: the block being written, and a reply or
 * its thinking once it is whole.
 */

type Delta = Extract<AgentEvent, { type: 'delta' }>;

/** The block being written, as the trace shows it growing. */
function liveText(event: Delta): LiveText {
    switch (event.block) {
        case 'thinking':
            return {type: 'thinking', label: 'thinking', text: event.text};
        case 'tool-input':
            return {type: 'tool-call', label: event.tool ?? 'tool', text: event.text};
        default:
            return {type: 'assistant', label: '', text: event.text};
    }
}

/** Shows the block being written as it grows, and clears it once it is whole or the run ends. */
export function liveBlock(onLive: ((text: LiveText | null) => void) | undefined): {
    grow(event: Delta): void;
    clear(): void
} {
    let showing = false;
    return {
        grow(event) {
            showing = true;
            onLive?.(liveText(event));
        },
        clear() {
            if (!showing) return;
            showing = false;
            onLive?.(null);
        },
    };
}

/** A reply or its thinking, whole, as the trace has it. Null for one with nothing in it. */
export function blockEvent(event: Extract<AgentEvent, { type: 'text' | 'thinking' }>): TraceEvent | null {
    if (!event.text.trim()) return null;
    return event.type === 'thinking'
        ? {at: now(), type: 'thinking', label: 'thinking', detail: event.text}
        : {at: now(), type: 'assistant', label: event.text.trim().slice(0, 160), detail: event.text};
}
