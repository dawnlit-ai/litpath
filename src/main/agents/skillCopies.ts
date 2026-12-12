import { existsSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentRunRequest } from './types';

/**
 * The workspace's skills, for an agent CLI that finds skills in the folder it
 * starts in rather than in the plugin folders Claude Code is handed: agy and
 * Codex both look in `.agents/skills/<name>`.
 */

/** A skill as Claude names it: `<plugin>:<name>`. */
export function skillRef(ref: string): { plugin?: string; name: string } {
    const colon = ref.indexOf(':');
    return colon < 0 ? {name: ref} : {plugin: ref.slice(0, colon), name: ref.slice(colon + 1)};
}

/**
 * Each skill the run may use, copied from the plugin folders the request names
 * to `.agents/skills/<name>` in `folder`. The names of those copied.
 */
export async function copySkills(request: AgentRunRequest, folder: string): Promise<string[]> {
    const copied: string[] = [];
    for (const ref of request.skills ?? []) {
        const {name} = skillRef(ref);
        const from = request.skillPlugins?.map((p) => join(p, 'skills', name)).find((p) => existsSync(p));
        if (!from) continue;
        await cp(from, join(folder, '.agents', 'skills', name), {recursive: true, dereference: true});
        copied.push(name);
    }
    return copied;
}

/** The plugins the run's skills come from, as Claude names them before the colon. */
export const skillPluginNames = (request: AgentRunRequest): string[] =>
    [...new Set((request.skills ?? []).flatMap((ref) => skillRef(ref).plugin ?? []))];
