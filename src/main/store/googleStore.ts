import type { GmailSignInRecord, GmailSignInStore, GoogleClient } from '@dawnlit/outlook-bridge';
import type { GoogleStatus } from '@shared/settings';
import { isObject } from '@shared/util';
import { log } from '../log';
import { googleFile } from '../paths';
import { readJson, writeJson } from './jsonFile';
import { seal, unseal } from './sealed';

/**
 * The mailboxes LitPath reaches through Google rather than Outlook, with each
 * one's sign-in, and the Google Cloud client they were signed in through. Sign-ins
 * and the client are sealed with the key the system keeps for LitPath; the windows
 * are told which mailboxes there are and whether each is signed in, never more.
 *
 * A mailbox stays Gmail's once its sign-in has lapsed, until it is taken off in
 * Settings. Were it to fall back to Outlook, every email in it would have another id,
 * and flows would go on as if nothing had happened.
 */

interface StoredMailbox {
    /** As Google gives it; the key it is kept under is lower-cased. */
    address: string;
    /** Its sign-in, sealed; null once that has lapsed. */
    signIn: string | null;
}

interface GoogleFile {
    /** The client, sealed. */
    client: string | null;
    mailboxes: Record<string, StoredMailbox>;
}

const keyOf = (address: string): string => address.trim().toLowerCase();

let cached: GoogleFile | null = null;
/** What has been opened this session, so a poll does not go to the keychain each time. */
let client: GoogleClient | null | undefined;
const signIns = new Map<string, GmailSignInRecord>();

function read(): GoogleFile {
    if (cached) return cached;
    const raw = readJson<unknown>(googleFile(), {});
    const stored = isObject(raw) ? raw : {};
    const mailboxes: GoogleFile['mailboxes'] = {};
    for (const [key, value] of Object.entries(isObject(stored.mailboxes) ? stored.mailboxes : {})) {
        if (!isObject(value) || typeof value.address !== 'string') continue;
        mailboxes[key] = {address: value.address, signIn: typeof value.signIn === 'string' ? value.signIn : null};
    }
    cached = {client: typeof stored.client === 'string' ? stored.client : null, mailboxes};
    return cached;
}

let listener: () => void = () => undefined;

/** Called whenever a mailbox is added, taken off, signed in to or found to have lapsed. */
export const onGoogleChange = (cb: () => void): void => {
    listener = cb;
};

function write(next: GoogleFile): void {
    writeJson(googleFile(), next);
    cached = next;
    listener();
}

const OTHERWISE = 'LitPath reaches Gmail only where it can keep the sign-in safely.';

/** A sealed value, opened; null, with a line in the console, when it cannot be opened on this computer. */
async function open<T>(sealed: string, what: string): Promise<T | null> {
    try {
        return JSON.parse((await unseal(sealed)).value) as T;
    } catch {
        log.warn('gmail', `${what} could not be opened on this computer — kept on another one, or under a key the system no longer has`);
        return null;
    }
}

/** The client to sign in through, or null until one is chosen. */
export async function googleClient(): Promise<GoogleClient | null> {
    if (client !== undefined) return client;
    const {client: sealed} = read();
    client = sealed ? await open<GoogleClient>(sealed, 'The Google client') : null;
    return client;
}

export async function setGoogleClient(next: GoogleClient | null): Promise<void> {
    const sealed = next ? await seal(JSON.stringify(next), OTHERWISE) : null;
    client = next;
    write({...read(), client: sealed});
}

/** Whether this mailbox is reached through Google. */
export const isGmail = (account: string): boolean => keyOf(account) in read().mailboxes;

export const gmailMailboxes = (): string[] => Object.values(read().mailboxes).map((m) => m.address);

/** Where the bridge keeps its sign-ins. */
export const signInStore: GmailSignInStore = {
    async load() {
        const records: GmailSignInRecord[] = [];
        for (const [key, {address, signIn}] of Object.entries(read().mailboxes)) {
            if (!signIn) continue;
            const record = signIns.get(key) ?? (await open<GmailSignInRecord>(signIn, `The Google sign-in for ${address}`));
            if (!record) continue;
            signIns.set(key, record);
            records.push(record);
        }
        return records;
    },
    async save(record) {
        const signIn = await seal(JSON.stringify(record), OTHERWISE);
        signIns.set(keyOf(record.email), record);
        const now = read();
        write({...now, mailboxes: {...now.mailboxes, [keyOf(record.email)]: {address: record.email, signIn}}});
    },
    // Google says it is over. The mailbox stays, waiting to be signed in to again.
    remove(email) {
        const now = read();
        const mailbox = now.mailboxes[keyOf(email)];
        signIns.delete(keyOf(email));
        if (mailbox) write({...now, mailboxes: {...now.mailboxes, [keyOf(email)]: {...mailbox, signIn: null}}});
    },
};

/** Take a mailbox off: from now on it is Outlook's, if Outlook has it. */
export function forgetMailbox(account: string): void {
    const now = read();
    const mailboxes = {...now.mailboxes};
    delete mailboxes[keyOf(account)];
    signIns.delete(keyOf(account));
    write({...now, mailboxes});
}

/** What Settings shows. `signedIn` are the mailboxes whose sign-in works with the client there is now. */
export async function googleStatus(signedIn: readonly string[]): Promise<GoogleStatus> {
    const working = new Set(signedIn.map(keyOf));
    return {
        clientId: (await googleClient())?.clientId ?? null,
        mailboxes: gmailMailboxes().map((address) => ({address, signedIn: working.has(keyOf(address))})),
    };
}
