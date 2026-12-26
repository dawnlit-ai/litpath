import type { ForgeConfig } from '@electron-forge/shared-types';
import { VitePlugin } from '@electron-forge/plugin-vite';

/**
 * What the main bundle leaves out (vite.main.config.mts), shipped as packages, by
 * the parts of each a run needs; null is all of it. zod is the Agent SDK's one
 * import. The SDK's platform package, a copy of Claude Code, is not shipped: a run
 * starts the Claude Code installed on the machine, which Anthropic publishes and
 * the user installs (src/main/agents/claude.ts).
 */
const SHIPPED: Record<string, string[] | null> = {
    '@anthropic-ai/claude-agent-sdk': null,
    // A link to the sibling checkout, which holds its sources and .git too.
    '@dawnlit/outlook-bridge': ['package.json', 'dist'],
    // The updater, and the loader that picks its native add-on for the platform.
    velopack: null,
    '@neon-rs/load': null,
    zod: null,
};

/** Whether a path in the project, written `/a/b`, goes in the package. */
function packaged(file: string): boolean {
    if (file === '' || file === '/package.json' || file.startsWith('/.vite')) return true;
    // A Linux executable holds no icon, so its windows are given this one (src/main/windows.ts).
    if (process.platform === 'linux' && (file === '/assets' || file === '/assets/icon.png')) return true;
    return Object.entries(SHIPPED).some(([name, parts]) => {
        const root = `/node_modules/${name}`;
        if (`${root}/`.startsWith(`${file}/`)) return true;
        if (!file.startsWith(`${root}/`)) return false;
        const part = file.slice(root.length + 1).split('/')[0] ?? '';
        return parts === null || parts.includes(part);
    });
}

const config: ForgeConfig = {
    // The packaged app takes its name from package.json's productName, which
    // packager infers when packagerConfig does not name one itself.
    packagerConfig: {
        // Electron Packager adds `.icns` on a Mac and `.ico` on Windows.
        icon: 'assets/icon',
        // Set here, the Vite plugin's own (`.vite` alone) gives way to it.
        ignore: (file) => !packaged(file),
        // velopack's native add-on is loaded from disk, so it stays beside
        // app.asar, in app.asar.unpacked, where Electron's require finds it.
        asar: {unpack: '**/*.node'},
        // macOS files the permission to control Outlook under this and the signing
        // certificate together: changing either asks every Mac user for it again.
        appBundleId: 'com.dawnlit.litpath',
        extendInfo: {
            NSAppleEventsUsageDescription: 'LitPath reads, files and drafts your mail by driving Outlook.',
        },
    },
    // None: `npm run dist` hands the packaged app to Velopack (scripts/dist.mts), which makes
    // the portable zip, or on Linux the AppImage, and the packages the app updates itself from.
    makers: [],
    plugins: [
        new VitePlugin({
            build: [
                {
                    entry: 'src/main/main.ts',
                    config: 'vite.main.config.mts',
                    target: 'main',
                },
                {
                    entry: 'src/preload/preload.ts',
                    config: 'vite.preload.config.mts',
                    target: 'preload',
                },
            ],
            // The renderer's name is what the plugin defines
            // MAIN_WINDOW_VITE_DEV_SERVER_URL and MAIN_WINDOW_VITE_NAME from —
            // the two constants windows.ts loads a window through.
            renderer: [
                {
                    name: 'main_window',
                    config: 'vite.renderer.config.mts',
                },
            ],
        }),
    ],
};

export default config;
