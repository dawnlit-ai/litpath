import { useSyncExternalStore } from 'react';
import type { GoogleStatus } from '@shared/settings';

/** The Gmail mailboxes LitPath reaches through Google, kept up as Settings changes them. */

let current: GoogleStatus = {clientId: null, mailboxes: []};
const listeners = new Set<() => void>();

function take(status: GoogleStatus): void {
    current = status;
    for (const listener of listeners) listener();
}

void window.api.google.status().then(take, () => undefined);
window.api.on.google(take);

/** Called when a mailbox is added, taken off or signed in to. Returns the unsubscribe function. */
export function onMailboxes(listener: () => void): () => void {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

export const useGoogle = (): GoogleStatus => useSyncExternalStore(onMailboxes, () => current);

/** Whether a mailbox is read through Gmail rather than Outlook. */
export const isGmail = (status: GoogleStatus, account: string): boolean =>
    status.mailboxes.some((m) => m.address.toLowerCase() === account.trim().toLowerCase());
