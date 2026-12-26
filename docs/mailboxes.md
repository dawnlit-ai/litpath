# Mailboxes

A flow watches, drafts from and files into mailboxes by their address. LitPath reaches each one in one of two ways, and
**Settings → Mailboxes** says which:

- **Outlook** — every mailbox of the Outlook client on this computer, driven over COM on Windows and AppleScript on a Mac.
  Switch it off on a computer without Outlook, and LitPath never asks for it. Linux has no Outlook, so there it is always
  off.
- **Gmail** — each mailbox you sign in to with Google, reached through Google's API. It needs no Outlook. When Outlook has
  the same mailbox, LitPath uses Google for it.

## Gmail

Labels show as folders, laid out as Outlook shows them: a label named `INBOX/Carriers/CMA` is the folder *CMA*, in
*Carriers*, in the Inbox, and any other label sits beside the Inbox. So a trigger's folders and a Move email's path mean
the same mail whichever way the mailbox is reached.

What differs from Outlook:

- **Signatures** are the ones set in Gmail, each named by the address it signs for.
- **Templates** are read from the label *Templates*.
- **Testing** — there is no dragging an email onto a trigger, nor running the one selected in Outlook. **Test run…** picks
  one from a list.
- **Moving** an email does not change its id. An email with other labels keeps them.
- **Replies** — a reply is drafted from a mailbox reached the same way as the one the email came to. A mailbox in Outlook
  cannot reply to an email in Gmail, nor the other way round. Between two Gmail mailboxes it can, outside the thread.
- **Speed** — Google limits how fast email is read, to about 90 emails a minute for a mailbox. LitPath reads each email
  once, so after the first look a poll asks only for the folder's list.

### Setting it up

LitPath has no Google client of its own, so you bring one. Once, as someone in your Google Workspace who can create Google
Cloud projects:

1. In the [Google Cloud console](https://console.cloud.google.com), create a project in your company's organization.
2. **APIs & Services → Library → Gmail API → Enable**.
3. **Google Auth Platform → Audience**: user type **Internal**. Only your company's accounts can sign in then, and Google
   asks for no verification.
4. **Google Auth Platform → Clients → Create client**, of type **Desktop app**. Download its JSON file then: Google shows
   the secret only once.

Then, on each computer, in **Settings → Mailboxes**: choose that `client_secret_….json` file, and **Sign in with Google…**
once for each mailbox. If Google says the administrator has blocked access, a Workspace admin allows the client under
**Admin console → Security → Access and data control → API controls**.

LitPath may then read, send and file the mailbox's email and move it to Trash, but not delete it for good. Sign-ins are
kept encrypted on that computer, with the key the system keeps for LitPath.

### Moving a mailbox from Outlook to Gmail

Sign in to it, and the flows that name it go through Gmail from the next poll. Let runs under way finish first; LitPath
asks you to.

- **Nothing runs twice.** An email has another id in Gmail, so at its first look a trigger marks the mail it already
  handled as seen, by when it came in, and runs only what came in since. A trigger not polled since LitPath gained Gmail
  has no such time kept: it marks everything there as seen. The console lists what was.
- **Pick each Create email's signature again.** One kept in Outlook is not in Gmail, and the step leaves by *Error* until
  you do.

**Remove** takes the mailbox off again, and Outlook's, if Outlook has it, is used from the next poll.

### When a sign-in lapses

Google ends a sign-in when the password changes, when someone revokes it, or after six months unused. The mailbox stays in
the list, marked as not signed in, and every step on it fails saying so: LitPath does not go back to reading it through
Outlook by itself. **Sign in again** puts it right.
