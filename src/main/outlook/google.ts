import { shell } from 'electron';
import type { GmailSignIn, OutlookBridge } from '@dawnlit/outlook-bridge';
import type { GoogleStatus } from '@shared/settings';
import { googleClient, googleStatus, signInStore } from '../store/googleStore';

/** Signing in to Google, and the Gmail mailboxes signed in to. Loaded on first use, as the bridge is. */

let signIn: Promise<GmailSignIn> | null = null;

export function google(): Promise<GmailSignIn> {
    signIn ??= import('@dawnlit/outlook-bridge').then(({createGmailSignIn}) =>
        createGmailSignIn({
            appName: 'LitPath',
            client: googleClient,
            noClient: 'Choose your Google client file first.',
            store: signInStore,
            open: (url) => shell.openExternal(url),
        }),
    );
    return signIn;
}

let mailbox: Promise<OutlookBridge> | null = null;

/** The bridge to every Gmail mailbox signed in to. */
export function gmailBridge(): Promise<OutlookBridge> {
    mailbox ??= Promise.all([import('@dawnlit/outlook-bridge'), google()]).then(([{createGmailBridge}, access]) =>
        createGmailBridge(access),
    );
    return mailbox;
}

export const status = async (): Promise<GoogleStatus> => googleStatus(await (await google()).accounts());
