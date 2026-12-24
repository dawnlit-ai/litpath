import { shell } from 'electron';
import type { GmailBridge } from '@dawnlit/outlook-bridge';
import type { GoogleStatus } from '@shared/settings';
import { googleClient, googleStatus, signInStore } from '../store/googleStore';

let bridge: Promise<GmailBridge> | null = null;

/** The bridge to every Gmail mailbox signed in to, and signing in to them. Loaded on first use, as Outlook's is. */
export function gmailBridge(): Promise<GmailBridge> {
    bridge ??= import('@dawnlit/outlook-bridge').then(({createGmailBridge}) =>
        createGmailBridge({
            appName: 'LitPath',
            client: googleClient,
            store: signInStore,
            open: (url) => shell.openExternal(url),
        }),
    );
    return bridge;
}

export const status = async (): Promise<GoogleStatus> => googleStatus(await (await gmailBridge()).getAccounts());
