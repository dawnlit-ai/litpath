/**
 * Checks flows over Gmail, under Electron against throwaway app data: the real
 * watcher, engine and bridge, over a small Gmail kept in memory in place of Google.
 * Outlook is switched off throughout, and no model runs, so it is free to run.
 *
 *   npm run gmailcheck
 */
import { app } from 'electron';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Flow, NodeConfig } from '../src/shared/flow';
import type { Run } from '../src/shared/trace';

app.setPath('userData', mkdtempSync(join(tmpdir(), 'litpath-gmailcheck-')));
// The same Keychain item as mcpcheck's, not the app's.
app.setName('LitPath mcpcheck');

let failures = 0;

function check(what: string, ok: boolean, detail: unknown = ''): void {
    if (!ok) failures += 1;
    const said = typeof detail === 'string' ? detail : JSON.stringify(detail);
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${what}${said && !ok ? ` — ${said}` : ''}`);
}

// ── A Gmail in memory ────────────────────────────────────────────────────

const ME = 'ops@example.com';
const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const b64 = (text: string): string => Buffer.from(text).toString('base64url');

interface Mail {
    id: string;
    threadId: string;
    labelIds: string[];
    internalDate: string;
    payload: object;
}

const labels = [
    {id: 'INBOX', name: 'INBOX', type: 'system'},
    {id: 'L1', name: 'INBOX/CARRIER', type: 'user'},
    {id: 'L2', name: 'INBOX/CARRIER/CMA', type: 'user'},
    {id: 'L3', name: 'Templates', type: 'user'},
];
const mails: Mail[] = [];
const drafts: { id: string; message: Mail; raw: string }[] = [];
const sent: string[] = [];
let requests: string[] = [];
/** What Google's sign-in answers a refresh with, and whether Gmail takes the token it gave. */
let signInOver = false;

function mail(subject: string, label: string, minutesAgo: number, html = `<p>${subject}</p>`): Mail {
    const n = mails.length + drafts.length + 1;
    const made: Mail = {
        id: (0x1b00000000000000n + BigInt(n)).toString(16),
        threadId: `thread-${n}`,
        labelIds: [label],
        internalDate: String(Date.now() - minutesAgo * 60_000),
        payload: {
            mimeType: 'text/html', filename: '', body: {data: b64(html)},
            headers: Object.entries({
                Subject: subject,
                From: 'Agent <agent@example.com>',
                To: ME,
                'Message-ID': `<${n}@x>`
            })
                .map(([name, value]) => ({name, value})),
        },
    };
    return made;
}

const add = (...args: Parameters<typeof mail>): Mail => {
    const made = mail(...args);
    mails.push(made);
    return made;
};

globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const answer = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {status});
    if (url.host === 'oauth2.googleapis.com') {
        return signInOver ? answer({error: 'invalid_grant'}, 400) : answer({access_token: 'token', expires_in: 3600});
    }
    if (url.host !== 'gmail.googleapis.com') throw new Error(`The check reached ${url.host}`);
    if (signInOver) return answer({error: {message: 'Invalid Credentials'}}, 401);
    const route = url.pathname.replace(/^(\/upload)?\/gmail\/v1\/users\/me\//, '');
    const post = init.method === 'POST';
    requests.push(`${post ? 'POST' : 'GET'} ${route}`);
    const json = post && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (route === 'settings/sendAs') return answer({
        sendAs: [{
            sendAsEmail: ME,
            displayName: 'Ops',
            signature: '<b>Ops team</b>'
        }]
    });
    if (route === 'labels' && post) {
        const label = {id: `N${labels.length}`, type: 'user', name: json.name as string};
        labels.push(label);
        return answer(label);
    }
    if (route === 'labels') return answer({labels});
    if (route.startsWith('labels/')) {
        const id = decodeURIComponent(route.slice(7));
        return answer({messagesTotal: mails.filter((m) => m.labelIds.includes(id)).length});
    }
    if (route === 'drafts' && post) {
        const draft = {
            id: `r-${drafts.length + 1}`,
            message: mail('draft', 'DRAFT', 0),
            raw: Buffer.from(init.body as Uint8Array).toString()
        };
        drafts.push(draft);
        return answer({id: draft.id, message: draft.message});
    }
    if (route === 'drafts') return answer({
        drafts: drafts.filter((d) => !sent.includes(d.id)).map(({
                                                                    id,
                                                                    message
                                                                }) => ({
            id,
            message
        }))
    });
    if (route === 'drafts/send') {
        sent.push(json.id as string);
        return answer({id: 'sent'});
    }
    if (route === 'messages') {
        const since = Number(/after:(\d+)/.exec(url.searchParams.get('q') ?? '')?.[1] ?? 0) * 1000;
        const found = mails
            .filter((m) => m.labelIds.includes(url.searchParams.get('labelIds')!) && Number(m.internalDate) >= since)
            .toSorted((a, b) => Number(b.internalDate) - Number(a.internalDate));
        return answer({messages: found.slice(0, Number(url.searchParams.get('maxResults'))).map(({id}) => ({id}))});
    }
    const [, id, action] = route.split('/');
    const found = mails.find((m) => m.id === id);
    if (!found) return answer({error: {message: 'Not found'}}, 404);
    if (action === 'modify') {
        found.labelIds = [...found.labelIds.filter((l) => !json.removeLabelIds.includes(l)), ...json.addLabelIds];
    }
    return answer(found);
}) as typeof fetch;

// ── The checks ───────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const store = await import('../src/main/store/googleStore');
    const outlook = await import('../src/main/outlook/bridge');
    const {status} = await import('../src/main/outlook/google');
    const {getSettings, saveSettings} = await import('../src/main/store/settingsStore');
    const {openWorkspace} = await import('../src/main/store/workspaceStore');
    const {createFlow, saveFlow} = await import('../src/main/store/flowStore');
    const {writeJson} = await import('../src/main/store/jsonFile');
    const {googleFile, watermarkFile} = await import('../src/main/paths');
    const {Watcher} = await import('../src/main/engine/watcher');
    const {defaultConfig, DRAFTED_PORT, MOVED_PORT, SENT_PORT} = await import('../src/shared/flow');

    const why = (act: Promise<unknown>): Promise<string> => act.then(() => '', (e: Error) => e.message);

    saveSettings({...getSettings(), outlookEnabled: false});
    openWorkspace(mkdtempSync(join(tmpdir(), 'litpath-gmailcheck-workspace-')));

    // ── Signing in ──
    check('with Outlook off and no Gmail, there is no mailbox', (await outlook.getAccounts()).length === 0);
    await store.setGoogleClient({clientId: 'client-1', clientSecret: 'client-secret'});
    const signIn = {id: '1', refreshToken: 'refresh-secret', clientId: 'client-1', email: ME, scope: SCOPE};
    await store.signInStore.save(signIn);
    const kept = readFileSync(googleFile(), 'utf8');
    check('the sign-in and the client are sealed on disk', !/refresh-secret|client-secret|client-1/.test(kept) && kept.includes(ME));
    check('Settings is told who is signed in, and no more', JSON.stringify(await status()) ===
        JSON.stringify({clientId: 'client-1', mailboxes: [{address: ME, signedIn: true}]}), await status());
    check('the mailbox is listed without Outlook', (await outlook.getAccounts()).join() === ME);
    check('its signatures are Gmail’s', (await outlook.getSignatures(ME)).join() === ME);

    // ── Reading ──
    const folders = await outlook.listFolders(ME);
    check('its labels are the Inbox’s folders', folders.map((f) => f.relativePath).join('|') === '|CARRIER|CARRIER\\CMA', folders);
    check('and the rest of the mailbox’s', (await outlook.listMailboxFolders(ME)).some((f) => f.path === 'Templates'));
    add('in CMA', 'L2', 30);
    add('in the Inbox', 'INBOX', 40);
    const both = await outlook.readScope({account: ME, folders: ['', 'CARRIER\\CMA']}, 1, 10);
    check('several folders are read as one', both.map((e) => e.subject).join() === 'in CMA,in the Inbox', both);
    const forward = add('FW: rate', 'INBOX', 50, '<p>FYI</p><p>From: Jo &lt;jo@example.com&gt;<br>Sent: Monday</p><p>$900 all in</p>');
    const listed = (await outlook.readInbox(ME, '', 1, 10)).find((e) => e.ref.entryId === forward.id)!;
    check('a preview shows what an email forwards', /^FYI\s[^]*\$900 all in$/.test(listed.bodyPreview), listed.bodyPreview);
    const whole = await outlook.readBody(listed.ref);
    check('read whole, the sender’s own words come apart from it', whole.body === 'FYI' && whole.quoted.endsWith('$900 all in'), whole);
    check('a mailbox that is neither says so', (await why(outlook.readInbox('else@example.com', '', 1, 1))).includes('Settings → Mailboxes'));
    check('nothing is taken for it from Outlook’s window', (await why(outlook.readSelected(ME))).includes('Test run'));
    check('another app’s account cannot reply to its email',
        (await why(outlook.draftReply(both[0]!.ref, 'else@example.com', {htmlBody: 'x'}))).includes('cannot reply to it'));

    // ── A flow: reply, send, file ──
    const runs = new Map<string, Run>();
    const watcher = new Watcher((run) => void runs.set(run.id, run), () => undefined);
    const inner = watcher as unknown as {
        poll(): Promise<void>;
        polling: boolean;
        lastPollPerTrigger: Map<string, number>
    };
    const settled = async (): Promise<void> => {
        for (let i = 0; i < 600; i++) {
            const {activeRunIds, queuedRunIds, reviewingRunIds} = watcher.status();
            if (!inner.polling && activeRunIds.length + queuedRunIds.length + reviewingRunIds.length === 0) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('The runs did not end.');
    };
    const poll = async (): Promise<void> => {
        await settled();
        inner.lastPollPerTrigger.clear();
        await inner.poll();
        await settled();
    };
    const build = (name: string, folder: string, steps: {
        id: string;
        config: Partial<NodeConfig> & { kind: NodeConfig['kind'] };
        out: string
    }[]): Flow => {
        const made = createFlow(name);
        const all = [
            {
                id: 'in',
                config: {kind: 'trigger.outlook' as const, account: ME, folders: [folder], lookbackDays: 2},
                out: 'out'
            },
            ...steps,
            {id: 'end', config: {kind: 'terminal' as const}, out: ''},
        ];
        return saveFlow({
            ...made,
            nodes: all.map(({id, config}, i) => ({
                id, kind: config.kind, name: id, position: {x: i * 300, y: 0},
                config: {...defaultConfig(config.kind), ...config} as NodeConfig,
            })),
            edges: all.slice(0, -1).map(({id, out}, i) => ({
                id: `e${i}`,
                source: id,
                sourceHandle: out,
                target: all[i + 1]!.id
            })),
        });
    };

    add('Ack', 'L3', 5000, '<p>Received, thank you.</p>{{SIGNATURE}}');
    const answering = build('Answer', '', [
        {
            id: 'draft',
            config: {kind: 'create-email', template: 'Ack', signature: ME, output: 'draft'},
            out: DRAFTED_PORT
        },
        {id: 'send', config: {kind: 'send', drafts: ['draft'], sending: true}, out: SENT_PORT},
        {id: 'move', config: {kind: 'move-email', path: 'Processed'}, out: MOVED_PORT},
    ]);
    watcher.start(answering.id);
    await poll();
    check('mail already there is left alone', runs.size === 0);

    const fresh = add('Pre-alert 1', 'INBOX', 0);
    await poll();
    const [run] = runs.values();
    check('a new email runs the whole way', run?.status === 'completed' && run.path.join() === 'in,draft,send,move,end',
        run?.passes.map((p) => `${p.nodeName}: ${p.summary}`));
    check('its reply is drafted in its thread, signed, to its sender', drafts.length === 1 &&
        drafts[0]!.raw.includes(`"threadId":"${fresh.threadId}"`) && drafts[0]!.raw.includes('To: "Agent" <agent@example.com>') &&
        Buffer.from(drafts[0]!.raw.split('text/html; charset=UTF-8')[1]!.split('\r\n\r\n')[1]!.split('\r\n--')[0]!, 'base64').toString().includes('<b>Ops team</b>'),
        drafts[0]?.raw.slice(0, 900));
    check('that draft is sent, once', sent.join() === 'r-1', sent);
    const processed = labels.find((l) => l.name === 'Processed');
    check('the email is filed in a folder made for it', !!processed && fresh.labelIds.join() === processed.id, fresh.labelIds);

    requests = [];
    await poll();
    check('with nothing new, a poll asks only for the list', requests.join() === 'GET labels,GET messages', requests);
    check('and runs nothing again', runs.size === 1 && sent.length === 1);
    watcher.stop(answering.id);

    // ── From Outlook to Gmail ──
    const stampOf = (m: Mail): string => {
        const d = new Date(Number(m.internalDate));
        const two = (n: number): string => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
    };
    const handled = add('handled through Outlook', 'L1', 60);
    add('also handled', 'L1', 90);
    add('came in since', 'L1', 10);
    const watching = build('Moved over', 'CARRIER', []);
    const fromOutlook = {primed: true, seen: ['00000000AB12', '00000000AB13'], keyedBy: 'entryId'};
    const startOver = async (mark: object): Promise<string[]> => {
        runs.clear();
        writeJson(watermarkFile(), {[`${watching.id}:in`]: mark});
        watcher.start(watching.id);
        await poll();
        await poll();
        watcher.stop(watching.id);
        return [...runs.values()].map((r) => r.email.subject);
    };
    const ran = await startOver({...fromOutlook, newest: stampOf(handled)});
    check('a trigger moved from Outlook runs what came in since, once, and nothing it handled', ran.join() === 'came in since', ran);
    const unknown = await startOver(fromOutlook);
    check('one that kept no time marks what is there as seen', unknown.length === 0, unknown);

    // ── A sign-in that ends ──
    signInOver = true;
    const ended = await why(outlook.readInbox(ME, '', 1, 1));
    check('a sign-in Google ends says to sign in again', /lapsed/.test(ended), ended);
    check('the mailbox stays Gmail’s rather than going back to Outlook', outlook.isGmail(ME) && !(await status()).mailboxes[0]!.signedIn);
    check('and every call on it says why', (await why(outlook.readInbox(ME, '', 1, 1))).includes('Settings → Mailboxes'));
    signInOver = false;
    await store.signInStore.save({...signIn, id: '2'});
    check('signed in to again, it works', (await outlook.readInbox(ME, '', 1, 5)).length > 0);
    store.forgetMailbox(ME);
    check('taken off, it is Outlook’s again', !outlook.isGmail(ME) && (await why(outlook.readInbox(ME, '', 1, 1))).includes('Outlook is switched off'));

    console.log(failures === 0 ? 'GMAILCHECK OK' : `GMAILCHECK FAILED: ${failures}`);
    app.exit(failures === 0 ? 0 : 1);
}

void app.whenReady().then(() =>
    main().catch((e: unknown) => {
        console.error('GMAILCHECK FAILED:', e instanceof Error ? e.stack : e);
        app.exit(1);
    }),
);
