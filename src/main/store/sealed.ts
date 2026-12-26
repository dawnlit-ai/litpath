import { safeStorage } from 'electron';

/** How Chromium marks what it seals on Linux when it has no keyring to ask, and uses a key written into itself. */
const NO_KEYRING = 'v10';

/**
 * A value sealed with the key the system keeps for LitPath — the Keychain on
 * macOS, DPAPI on Windows — as base64, for a file that should never hold it in
 * the clear. `otherwise` says what to do instead where there is no such key.
 */
export async function seal(value: string, otherwise: string): Promise<string> {
    const sealed = (await safeStorage.isAsyncEncryptionAvailable()) ? await safeStorage.encryptStringAsync(value) : null;
    // Chromium's own key keeps nothing from anyone who can read the file. Only the mark tells
    // that it was used: a desktop with a keyring can have it switched off, or left locked.
    const weak = process.platform === 'linux' && sealed?.toString('latin1', 0, 3) === NO_KEYRING;
    if (!sealed || weak) {
        throw new Error(`This computer has no keychain LitPath can keep a secret in. ${otherwise}`);
    }
    return sealed.toString('base64');
}

/**
 * A sealed value, opened. `reseal` is set when the system has a newer key, for
 * the value to be sealed again under it. Throws when it cannot be opened here.
 */
export async function unseal(sealed: string): Promise<{ value: string; reseal: boolean }> {
    const opened = await safeStorage.decryptStringAsync(Buffer.from(sealed, 'base64'));
    return {value: opened.result, reseal: opened.shouldReEncrypt};
}
