import { app } from 'electron';
import { settingsFile } from '../paths';
import { readJson, writeJson } from './jsonFile';
import { isJevModel, type ModelChoice } from '@shared/flow';
import { agentsInOrder, defaultSettings, foldersOf, type Settings, windowSizesOf } from '@shared/settings';
import { isObject } from '@shared/util';

const ON_LINUX = process.platform === 'linux';

let cached: Settings | null = null;

/** Only the keys a Settings has: anything else in the file is ignored, and not written back. */
function known(stored: unknown): Partial<Settings> {
    if (!isObject(stored)) return {};
    const defaults = defaultSettings();
    return Object.fromEntries(Object.entries(stored).filter(([key]) => key in defaults)) as Partial<Settings>;
}

/**
 * Settings' fallback models as a file lists them: each naming a model, once.
 * Jev's go, since it answers a Categorizer's question and nothing else.
 */
export function fallbacksOf(stored: unknown): ModelChoice[] {
    const out: ModelChoice[] = [];
    for (const entry of Array.isArray(stored) ? stored : []) {
        if (!isObject(entry) || typeof entry.model !== 'string') continue;
        const model = entry.model.trim();
        if (!model || isJevModel(model) || out.some((m) => m.model === model)) continue;
        out.push({
            model,
            effort: typeof entry.effort === 'string' ? entry.effort : '',
            enabled: entry.enabled !== false,
        });
    }
    return out;
}

/** The monitor's model as a file names it, or the default where it names none a review can run on: not Jev's. */
function monitorModelOf(stored: unknown): Settings['monitorModel'] {
    const fallback = defaultSettings().monitorModel;
    if (!isObject(stored) || typeof stored.model !== 'string') return fallback;
    const model = stored.model.trim();
    if (!model || isJevModel(model)) return fallback;
    return {model, effort: typeof stored.effort === 'string' ? stored.effort : ''};
}

/** Settings over the defaults, so a field left out is never undefined, and each list read as a file lists it. */
function normalized(stored: Partial<Settings>): Settings {
    return {
        ...defaultSettings(),
        ...stored,
        agents: agentsInOrder(stored.agents),
        folders: foldersOf(stored.folders),
        fallbacks: fallbacksOf(stored.fallbacks),
        // Linux has no Outlook to ask, whatever a file says.
        outlookEnabled: !ON_LINUX && stored.outlookEnabled !== false,
        devToolsEnabled: stored.devToolsEnabled === true,
        monitorModel: monitorModelOf(stored.monitorModel),
        windowSizes: windowSizesOf(stored.windowSizes),
        canvasMaximized: stored.canvasMaximized === true,
        // Some Linux desktops show no tray icons, and LitPath would go on running out of
        // sight: there it waits to be switched on.
        runInTray: ON_LINUX ? stored.runInTray === true : stored.runInTray !== false,
        minimizeToTray: stored.minimizeToTray !== false,
    };
}

export function getSettings(): Settings {
    if (cached) return cached;
    const stored = known(readJson<unknown>(settingsFile(), {}));
    cached = normalized(stored);
    // Someone who downloaded a nightly wants the next one, until they choose otherwise.
    if (!stored.updateChannel && app.getVersion().includes('-nightly')) cached.updateChannel = 'nightly';
    return cached;
}

export function saveSettings(settings: Settings): Settings {
    cached = normalized(known(settings));
    writeJson(settingsFile(), cached);
    return cached;
}
