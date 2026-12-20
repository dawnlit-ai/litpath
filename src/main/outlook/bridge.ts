import type {
    EmailBodyResult,
    InboxEmail,
    InboxFolderInfo,
    MoveEmailsResult,
    OutlookBridge,
    ReplyEmailParams,
    ReplyEmailResult,
    SavedAttachment,
    SelectedEmail,
    SendDraftsResult,
    SendEmailParams,
    SendEmailResult,
} from '@dawnlit/outlook-bridge';
import { folderLabel, type MailScope, movePath, readsFolder, soleFolder } from '@shared/flow';
import type { EmailEnvelope, EmailRef } from '@shared/trace';
import type { InboxFolderOption, MailboxFolderOption, OutlookDrag } from '@shared/ipc';
import { errorMessage } from '@shared/util';
import { log } from '../log';
import { gmailMailboxes, isGmail } from '../store/googleStore';
import { getSettings } from '../store/settingsStore';
import { gmailBridge, google } from './google';

/**
 * A thin seam over @dawnlit/outlook-bridge, which drives Outlook over COM on
 * Windows and AppleScript on a Mac, each call a script of its own, and reaches
 * Gmail through Google's API. Which of the two a call goes to is the mailbox's
 * doing: one signed in to with Google is Gmail's, and any other Outlook's. Both
 * answer alike, Gmail's labels as Outlook's folders. Imported lazily so the app
 * still starts without Outlook.
 */

export { isGmail };

type BridgeModule = typeof import('@dawnlit/outlook-bridge');

let mod: BridgeModule | null = null;

async function bridge(): Promise<BridgeModule> {
    mod ??= await import('@dawnlit/outlook-bridge');
    return mod;
}

/**
 * Outlook answers one call at a time — on Windows, its COM automation is
 * single-threaded — and a concurrent call just burns its timeout waiting, so
 * every call queues here.
 */
let chain: Promise<unknown> = Promise.resolve();

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/**
 * The errors a call over several items reports in its result rather than
 * throwing: a move or a send resolves with each item that failed in `failed`,
 * however many there were.
 */
function itemErrors(result: unknown): string[] {
    const failed = (result as { failed?: unknown } | null | undefined)?.failed;
    if (!Array.isArray(failed)) return [];
    return failed.map((f: unknown) =>
        f !== null && typeof f === 'object' && 'error' in f ? String(f.error) : String(f),
    );
}

/**
 * A call that times itself into the console, reporting its wait since now
 * separately from the call itself. One that resolves with items in `failed` is a
 * failure the console shows, as one that throws is.
 */
function timing<T>(source: 'outlook' | 'gmail', label: string, work: () => Promise<T>): () => Promise<T> {
    const queuedAt = Date.now();
    return async (): Promise<T> => {
        const startedAt = Date.now();
        const waited = startedAt - queuedAt;
        const took = (): string =>
            `${seconds(Date.now() - startedAt)}${waited >= 1000 ? `, after ${seconds(waited)} queued` : ''}`;
        try {
            const result = await work();
            const errors = itemErrors(result);
            if (errors.length > 0) {
                const items = errors.length === 1 ? 'one item' : `${errors.length} items`;
                log.warn(source, `${label}: ${items} failed (${took()}): ${errors.join('; ')}`);
            } else {
                log.debug(source, `${label} (${took()})`);
            }
            return result;
        } catch (e) {
            log.warn(source, `${label} failed (${took()}): ${errorMessage(e)}`);
            throw e;
        }
    };
}

function serialize<T>(label: string, work: () => Promise<T>): Promise<T> {
    const timed = timing('outlook', label, work);
    // Each link swallows its predecessor's rejection, so one failed call does not
    // poison the queue behind it.
    const next = chain.then(timed, timed);
    chain = next.catch(() => undefined);
    return next;
}

/** What a mailbox's mail is read and sent through, for a message to name. */
export const mailApp = (account: string): string => (isGmail(account) ? 'Gmail' : 'Outlook');

/**
 * One call on `account`'s mail, or on Outlook itself with null. Outlook's are
 * queued behind one another; Google answers several at once, so Gmail's are not.
 */
async function call<T>(label: string, account: string | null, work: (b: OutlookBridge) => Promise<T>): Promise<T> {
    if (account !== null && isGmail(account)) {
        return timing('gmail', label, async () => {
            const signedIn = await (await google()).accounts();
            if (!signedIn.some((a) => a.toLowerCase() === account.toLowerCase())) {
                throw new Error(`The Google sign-in for ${account} has lapsed. Sign in to it again in Settings → Mailboxes.`);
            }
            return work(await gmailBridge());
        })();
    }
    if (!getSettings().outlookEnabled) {
        throw new Error(
            account
                ? `${account} is not a Gmail mailbox in Settings → Mailboxes, and Outlook is switched off there.`
                : 'Outlook is switched off in Settings → Mailboxes.',
        );
    }
    const b = await bridge();
    return serialize(label, () => work(b));
}

/** Every mailbox: Outlook's, and those signed in to with Google. Without Outlook, the latter alone. */
export async function getAccounts(): Promise<string[]> {
    const gmail = gmailMailboxes();
    const inOutlook = await orNone(gmail.length > 0, () => call('List accounts', null, (b) => b.getOutlookAccounts()));
    const listed = new Set(inOutlook.map((a) => a.toLowerCase()));
    return [...inOutlook, ...gmail.filter((a) => !listed.has(a.toLowerCase()))];
}

/** What Outlook lists, or nothing when it is switched off, or fails — in the console — where Gmail can stand in. */
async function orNone(gmailToo: boolean, ask: () => Promise<string[]>): Promise<string[]> {
    if (!getSettings().outlookEnabled) return [];
    try {
        return await ask();
    } catch (e) {
        if (!gmailToo) throw e;
        return [];
    }
}

/**
 * The signatures mail from `account` can be signed with, by name. Outlook keeps one
 * set for all its accounts, so any of them can sign mail from any; Gmail keeps one
 * for each address, by which it is named. With no account, those of both.
 */
export async function getSignatures(account = ''): Promise<string[]> {
    const [mailbox] = account ? [account].filter(isGmail) : gmailMailboxes();
    const ofOutlook = account && mailbox
        ? []
        : await orNone(!!mailbox, () => call('List signatures', null, (b) => b.listOutlookSignatures()));
    const ofGmail = mailbox ? await call('List signatures', mailbox, (b) => b.listOutlookSignatures()) : [];
    return [...new Set([...ofOutlook, ...ofGmail])];
}

/**
 * The Inbox and every folder below it, depth-first. As deep as the bridge goes,
 * since a trigger can watch a folder at any depth.
 */
export async function listFolders(account: string): Promise<InboxFolderOption[]> {
    const folders: InboxFolderInfo[] = await call(`List folders in ${account}`, account, (b) =>
        b.listInboxFolders(account, {maxDepth: 10}),
    );
    const options: InboxFolderOption[] = [{folderPath: '', relativePath: '', name: 'Inbox', depth: 0, itemCount: 0}];
    for (const f of folders) {
        options.push({
            folderPath: f.folderPath,
            relativePath: underInbox(f.folderPath) ?? f.name,
            name: f.name,
            depth: f.depth,
            itemCount: f.itemCount,
        });
    }
    return options;
}

/**
 * Every mail folder in a mailbox from its top, depth-first, each with its path
 * from there as a Move email stores it: `Inbox\Processed`, or `Processed` for a
 * folder beside the Inbox. As deep as the bridge goes.
 */
export async function listMailboxFolders(account: string): Promise<MailboxFolderOption[]> {
    const folders: InboxFolderInfo[] = await call(`List every folder in ${account}`, account, (b) =>
        b.listInboxFolders(account, {from: 'mailbox', maxDepth: 10}),
    );
    return folders.map((f) => ({path: movePath(f.folderPath), name: f.name, depth: f.depth, itemCount: f.itemCount}));
}

/**
 * A full Outlook path (`\\team@example.com\Inbox\Clients`) relative to the
 * Inbox, as a trigger stores it: '' for the Inbox, null outside it.
 */
function underInbox(folderPath: string): string | null {
    const lower = folderPath.toLowerCase();
    const at = lower.indexOf('\\inbox\\');
    if (at >= 0) return folderPath.slice(at + '\\inbox\\'.length);
    return lower.endsWith('\\inbox') ? '' : null;
}

/** What an envelope is built from — a folder listing's row, a tree search's match, or Outlook's selection. */
type ListedEmail = Pick<
    InboxEmail,
    | 'entryId'
    | 'storeId'
    | 'folderPath'
    | 'subject'
    | 'senderName'
    | 'senderEmail'
    | 'receivedTime'
    | 'bodyPreview'
    | 'attachmentNames'
>;

function toEnvelope(account: string, e: ListedEmail): EmailEnvelope {
    const ref: EmailRef = {
        entryId: e.entryId,
        storeId: e.storeId,
        account,
        folderPath: e.folderPath,
    };
    return {
        ref,
        subject: e.subject,
        senderName: e.senderName,
        senderEmail: e.senderEmail,
        receivedTime: e.receivedTime,
        bodyPreview: e.bodyPreview,
        attachmentNames: e.attachmentNames,
    };
}

export async function readInbox(
    account: string,
    folder: string,
    lookbackDays: number,
    limit: number,
): Promise<EmailEnvelope[]> {
    const emails = await call(`Read ${account}${folder ? `\\${folder}` : ' Inbox'}`, account, (b) =>
        b.readInboxEmails(account, {folder: folder || undefined, daysBack: lookbackDays, limit}),
    );
    return emails.map((e) => toEnvelope(account, e));
}

/**
 * A trigger's mail, newest first. One folder is read on its own; more than one
 * is a search of the Inbox tree kept to those folders, and those envelopes carry
 * no preview.
 */
export async function readScope(scope: MailScope, lookbackDays: number, limit: number): Promise<EmailEnvelope[]> {
    const {account} = scope;
    const sole = soleFolder(scope);
    if (sole !== null) return readInbox(account, sole, lookbackDays, limit);
    if (scope.folders.length === 0) throw new Error(`No folder of ${account} is ticked, so there is nothing to read.`);

    // The bridge knows a folder by its name or its full path, not its path under
    // the Inbox, so the search is narrowed by name and made exact below.
    const names = [...new Set(scope.folders.map((f) => f.slice(f.lastIndexOf('\\') + 1) || 'Inbox'))];
    const matches = await call(`Read ${account} ${folderLabel(scope)}`, account, (b) =>
        b.searchInboxByFilter(account, {daysBack: lookbackDays, includeBody: false, includeFolders: names}),
    );
    return matches
        .filter((m) => {
            const at = underInbox(m.folderPath);
            return at !== null && readsFolder(scope, at);
        })
        .toSorted((x, y) => y.receivedTime.localeCompare(x.receivedTime))
        .slice(0, limit)
        .map((m) => toEnvelope(account, {...m, bodyPreview: ''}));
}

/** Letters and digits only, lower-cased: what survives of a subject in a file name or a column of text. */
const squash = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Whether a drop is the email selected in Outlook, by its `.msg` name (the subject,
 * sanitised and sometimes cut short) or the subject in the drag's text.
 */
function dropNames(subject: string, drag: OutlookDrag, message: string | undefined): boolean {
    const wanted = squash(subject);
    if (message) {
        // A dragged .msg with no subject to compare is still an email out of Outlook.
        if (!wanted) return true;
        const stem = squash(message.replace(/\.msg$/i, ''));
        if (stem.length >= Math.min(wanted.length, 8) && wanted.startsWith(stem)) return true;
    }
    return wanted !== '' && squash(drag.text).includes(wanted);
}

/** Refuse what starts from Outlook's window for a mailbox read through Gmail, whose emails go by other ids. */
function onlyOutlook(account: string): void {
    if (isGmail(account)) {
        throw new Error(`${account} is read through Gmail, so an email cannot be taken for it from Outlook. Pick one with Test run… instead.`);
    }
}

/** The mailbox a full Outlook path starts with (`\\team@example.com\Inbox` → `team@example.com`), or ''. */
const mailboxOf = (folderPath: string): string => /^\\\\([^\\]+)/.exec(folderPath)?.[1] ?? '';

/**
 * The email dragged out of Outlook onto a trigger. A drag carries no id, so this
 * takes Outlook's current selection, checked against the drag's own file name and
 * text.
 */
export async function readDragged(account: string, drag: OutlookDrag): Promise<EmailEnvelope> {
    onlyOutlook(account);
    const messages = drag.fileNames.filter((name) => /\.msg$/i.test(name));
    if (messages.length > 1) {
        throw new Error(`That was ${messages.length} emails. Drag one at a time — each one is a run of its own.`);
    }

    const selected = await readSelection();
    if (!dropNames(selected.subject, drag, messages[0])) {
        const subject = selected.subject || '(no subject)';
        log.warn('outlook', `A drop on a trigger did not match the email selected in Outlook, "${subject}"`, {
            detail: [
                `formats: ${drag.types.join(', ') || '(none)'}`,
                `files: ${drag.fileNames.join(', ') || '(none)'}`,
                `text: ${drag.text.slice(0, 500) || '(none)'}`,
            ].join('\n'),
        });
        throw new Error(
            `That drop doesn't match the email selected in Outlook ("${subject}"). Drag a single email out of Outlook's message list.`,
        );
    }
    return inMailbox(account, selected);
}

/**
 * The email selected in Outlook, taken without a drag — on a Mac, where Outlook's
 * drag never reaches the page, the only way to hand a trigger one email.
 */
export async function readSelected(account: string): Promise<EmailEnvelope> {
    onlyOutlook(account);
    return inMailbox(account, await readSelection());
}

async function readSelection(): Promise<SelectedEmail> {
    return call('Read the email selected in Outlook', null, (b) => b.readSelectedEmail());
}

/**
 * The selected email as a run's envelope. Any folder will do, but only in the
 * trigger's mailbox: a run replies from, and files into, the mailbox its email sits in.
 */
async function inMailbox(account: string, selected: SelectedEmail): Promise<EmailEnvelope> {
    const bodyPreview = selected.body.slice(0, 600);
    if (mailboxOf(selected.folderPath).toLowerCase() === account.toLowerCase()) {
        return toEnvelope(account, {...selected, bodyPreview});
    }

    // A profile can open a mailbox under a display name rather than its address,
    // so a path naming another mailbox is checked by a search before it is refused.
    const found = await call(`Find the selected email in ${account}`, account, (b) =>
        b.locateEmail({
            subject: selected.subject,
            sender: selected.senderEmail,
            receivedTime: selected.receivedTime,
            emailAccount: account,
        }),
    );
    if (!found) {
        const subject = selected.subject || '(no subject)';
        const where = selected.folderPath.replace(/^\\+/, '');
        throw new Error(
            `"${subject}" from ${selected.senderEmail} ${where ? `is in ${where}, not` : "isn't in"} ${account} — the mailbox this trigger watches.`,
        );
    }
    return toEnvelope(account, {...found, bodyPreview});
}

/**
 * The email an earlier run handled, as a new run's envelope. Its id is tried first;
 * filing the email since rewrites that id, so failing that it is found again by
 * subject, sender and received time in the same mailbox. The body is left to be
 * read afresh, like any other envelope's.
 */
export async function refind(email: EmailEnvelope): Promise<EmailEnvelope> {
    const {ref} = email;
    try {
        await readBody(ref, 1);
        return toEnvelope(ref.account, {...email, ...ref});
    } catch {
        // Moved, deleted, or Outlook not answering: the search below says which.
    }

    const found = await call(`Find "${email.subject}" again in ${ref.account}`, ref.account, (b) =>
        b.locateEmail({
            subject: email.subject,
            sender: email.senderEmail,
            receivedTime: email.receivedTime,
            emailAccount: ref.account,
            folderPath: ref.folderPath,
        }),
    );
    if (!found) {
        throw new Error(
            `"${email.subject || '(no subject)'}" from ${email.senderEmail} is no longer in ${ref.account}'s Inbox or its folders.`,
        );
    }
    return toEnvelope(ref.account, {...found, bodyPreview: email.bodyPreview});
}

/** The sender's own text, plus the quoted thread below it with `includeQuoted`, each held to `maxChars`. */
export async function readBody(ref: EmailRef, maxChars: number, includeQuoted = false): Promise<EmailBodyResult> {
    return call(`Read a body in ${ref.account}`, ref.account, (b) =>
        b.readEmailBody(ref, {maxChars, includeQuoted, maxQuotedChars: maxChars}),
    );
}

export async function saveAttachments(
    ref: EmailRef,
    names: string[],
    destDir: string,
): Promise<SavedAttachment[]> {
    return call(`Save ${names.length} attachment(s)`, ref.account, (b) =>
        b.saveEmailAttachments(ref, names, {destDir}),
    );
}

export async function moveEmail(ref: EmailRef, folder: string): Promise<MoveEmailsResult> {
    return call(`Move an email to ${folder}`, ref.account, (b) =>
        b.moveOutlookEmails(ref.account, [ref.entryId], folder, {createIfMissing: true}),
    );
}

/**
 * What a reply says: a body written for it, or a template email saved in the
 * mailbox. Where it goes and whether it is sent are not the caller's to choose.
 */
export type DraftContent = Omit<
    ReplyEmailParams,
    'emailAccount' | 'entryId' | 'storeId' | 'sendImmediately' | 'openDraftWindow'
>;

/**
 * Always a draft: `sendImmediately` is hard-wired false, and no code path sets it
 * true. A flow proposes a reply; it is sent by a person, or by a Send node later
 * in the same run, through `sendDrafts` below, by the id this gives back.
 *
 * It is drafted in `account`, which may be another than the one the email came
 * to: that account's Templates folder gives the template, and it sends the reply.
 */
export async function draftReply(ref: EmailRef, account: string, content: DraftContent): Promise<ReplyEmailResult> {
    if (isGmail(account) !== isGmail(ref.account)) {
        throw new Error(
            `The email is in ${ref.account}, read through ${mailApp(ref.account)}, so ${account}, which is ${mailApp(account)}'s, cannot reply to it. Reply from ${ref.account}, or draft a new email.`,
        );
    }
    return call(`Draft a reply in ${account}`, account, (b) =>
        b.replyOutlookEmail({
            ...content,
            emailAccount: account,
            entryId: ref.entryId,
            storeId: ref.storeId,
            sendImmediately: false,
            openDraftWindow: false,
        }),
    );
}

/**
 * What a new email says and who it is to. Which mailbox it is drafted in, and
 * whether it is sent, are not the caller's to choose.
 */
export type NewEmailContent = Omit<SendEmailParams, 'emailAccount' | 'sendImmediately' | 'openDraftWindow'>;

/**
 * A new email, always a draft, as a reply is: `sendImmediately` is hard-wired
 * false here too. It is filed silently in `account`'s Drafts, which gives back its id.
 */
export async function draftEmail(account: string, content: NewEmailContent): Promise<SendEmailResult> {
    return call(`Draft a new email in ${account}`, account, (b) =>
        b.sendOutlookEmail({
            ...content,
            emailAccount: account,
            sendImmediately: false,
            openDraftWindow: false,
        }),
    );
}

/**
 * The one call here that sends mail: drafts in `account`, each by the id it
 * was given when this app drafted it. Only a Send node calls it, with the ids of
 * drafts made earlier in the same run, once a person has turned its sending on;
 * nothing calls the bridge's `sendAllDrafts`. An id no longer there — sent
 * or deleted by hand since — comes back in `failed`, saying so.
 */
export async function sendDrafts(account: string, entryIds: readonly string[]): Promise<SendDraftsResult> {
    if (entryIds.length === 0) return {sent: 0, failed: []};
    return call(`Send ${entryIds.length} draft(s) from ${account}`, account, (b) => b.sendDrafts(account, entryIds));
}
