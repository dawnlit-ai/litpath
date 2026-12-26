# LitPath on Linux

LitPath comes as an AppImage for `linux-x64` and `linux-arm64`. Make it executable and open it:

```bash
chmod +x LitPath-*.AppImage
./LitPath-linux-x64-litpath.AppImage
```

What differs from Windows and a Mac:

- **Gmail only.** Linux has no Outlook for LitPath to drive, so flows run on [Gmail mailboxes](mailboxes.md#gmail).
- **It needs a keyring**, GNOME Keyring or KWallet, to keep your Google sign-in in. Without one, or with it switched
  off, you cannot sign in.
- **The system tray starts switched off**, so closing the last window quits LitPath and stops every flow. To keep it
  [running in the background](runs.md#running-in-the-background), switch it on in **Settings → System tray**. Check
  first that your desktop shows tray icons: GNOME needs its AppIndicator extension for them.
- **Updating itself needs glibc 2.39** or newer, as in Ubuntu 24.04, Debian 13 and Fedora 40. On an older system
  LitPath runs, and says in **Settings → Updates** that you have to download new versions yourself.

## Ubuntu 24.04 and newer

Ubuntu keeps an AppImage from setting up the sandbox Chromium runs in, so LitPath closes as soon as it is opened. An
AppArmor profile lets it, for LitPath alone. Add it once:

```bash
sudo tee /etc/apparmor.d/litpath > /dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile litpath /tmp/.mount_LitPat*/usr/bin/LitPath flags=(unconfined) {
  userns,
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/litpath
```

It goes by the AppImage's file name, so keep that starting with `LitPath`. Starting LitPath with `--no-sandbox` works
too, but leaves the sandbox off.
