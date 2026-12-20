import { useEffect, useState } from 'react';
import { type FlowNode, folderLabel, type MailScope, triggerConfig } from '@shared/flow';
import type { EmailEnvelope } from '@shared/trace';

/**
 * Recent mail in a trigger's mailbox, for picking a real message to test a flow
 * against in the Test run dialog.
 */

/** How a trigger reads in a picker: its name, and the mailbox it watches. */
export function triggerLabel(node: FlowNode): string {
    const c = triggerConfig(node);
    const where = c?.account ? `${c.account} \\ ${folderLabel(c)}` : 'no mailbox';
    return `${node.name} — ${where}`;
}

export interface RecentMail {
    emails: EmailEnvelope[];
    loading: boolean;
    /** Why there is nothing to read yet: no trigger, or no mailbox chosen on it. */
    blocked: string | null;
    /** Outlook was asked and failed. */
    error: string | null;
}

export function useRecentMail(trigger: FlowNode | undefined, days: number, limit: number): RecentMail {
    const config = triggerConfig(trigger);
    const scope: MailScope = {
        account: config?.account ?? '',
        folders: config?.folders ?? [''],
    };
    const {account} = scope;
    const mailbox = JSON.stringify(scope);
    /** Names one read exactly; a read is still under way until a result carries it. */
    const read = JSON.stringify([scope, days, limit]);

    // Tagged with its read and mailbox, so loading is derived and another mailbox's
    // mail is never shown while a new read runs.
    const [result, setResult] = useState<{
        read: string;
        mailbox: string;
        emails: EmailEnvelope[];
        error: string | null;
    } | null>(null);

    // Keyed on the mailbox rather than the node: an edit elsewhere in the flow
    // hands back a new trigger object, and that is no reason to re-read Outlook.
    useEffect(() => {
        if (!account) return;
        let cancelled = false;
        window.api.outlook.recent(scope, days, limit).then(
            (emails) => {
                if (!cancelled) setResult({read, mailbox, emails, error: null});
            },
            (e: Error) => {
                if (cancelled) return;
                setResult((prev) => ({
                    read,
                    mailbox,
                    emails: prev?.mailbox === mailbox ? prev.emails : [],
                    error: e.message,
                }));
            },
        );
        return () => {
            cancelled = true;
        };
    }, [read]);

    const blocked = !trigger
        ? 'This flow has no trigger yet — drag a Mailbox Trigger onto the canvas.'
        : !account
            ? `Choose a mailbox on “${trigger.name}” first.`
            : null;

    return {
        emails: !blocked && result?.mailbox === mailbox ? result.emails : [],
        loading: !blocked && result?.read !== read,
        blocked,
        error: !blocked && result?.read === read ? result.error : null,
    };
}
