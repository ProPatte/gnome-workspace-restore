# GNOME Workspace Session Restore

Saves your **window layout** — which app is on which workspace, on which monitor,
at which position and size — and **restores it automatically after every login or
reboot**. Works on **Wayland**, for **any window at any position** (including
corner-tiling quarters), not just snapped/maximized ones.

Built and tested on GNOME Shell 50 (Fedora Nobara 44, Wayland), should work on 51.

## Why another session-restore tool?

GNOME has no built-in session restore, and existing extensions usually cover only
maximized/snapped windows or need X11. This extension writes raw geometry through
Mutter's own window API (`move_frame` / `move_resize_frame` / `change_workspace`),
so it positions windows exactly where they were — quarter-tiled, half-tiled or
free-floating — regardless of which tiling method created the layout. It does
**not** depend on any tiling extension being installed.

## Features

- **Auto-save, rolling**: layout is saved 45 s after the last window change, every
  10 minutes, and on session logout.
- **Auto-restore on login** with sane ordering: autostart windows are *claimed*
  (no duplicates!), missing apps are launched staggered, then geometry is applied
  and re-applied ("pinned") a few seconds later — because Gecko browsers like to
  re-apply their own window sizes after startup.
- **Multi-window aware**: several windows of the same app are matched by title,
  so a browser with two windows on different workspaces comes back correctly,
  even if the browser's own session-restore shuffles content between windows.
  Late or initially untitled windows are retried during a bounded grace period;
  ambiguous windows are never guessed.
- **Launch methods**: `.desktop` entries (incl. Flatpak), plain argv + cwd, or
  AppImage (`APPIMAGE` env of the running process).
- **Manual snapshots** via the bundled `wsctl` CLI: save named layouts and switch
  between them (e.g. "work", "gaming").
- **Configurable**: restore on/off, delays, spawn interval, blacklist of windows
  to ignore.

## Requirements

- GNOME Shell ≥ 50 (Wayland or X11)
- **Fixed number of workspaces** (`dynamic-workspaces = false` in
  `org.gnome.mutter` or the dash-to-dock equivalent) — with dynamic workspaces
  the workspace indices themselves disappear at logout.
- Apps must be relaunchable: a `.desktop` entry, a capturable argv, or an
  AppImage. Apps running only in the tray (Steam, VPN UIs) that are not open at
  save time are not restored — keep their windows open if you want them back, or
  use your distro's autostart (the extension will claim those windows instead of
  launching duplicates).

## Install

```bash
git clone https://github.com/ProPatte/gnome-workspace-restore
mkdir -p ~/.local/share/gnome-shell/extensions
cp -r gnome-workspace-restore/extension \
      ~/.local/share/gnome-shell/extensions/workspace-restore@patte.dev
```

Then enable it and **log out and back in** — GNOME ≥ 50 does not hot-load new
extension directories:

```bash
gnome-extensions enable workspace-restore@patte.dev
gnome-session-quit --logout --no-prompt   # or reboot
```

Optional CLI:

```bash
sudo install -m 755 gnome-workspace-restore/wsctl /usr/local/bin/wsctl
# or: mkdir -p ~/.local/bin && cp gnome-workspace-restore/wsctl ~/.local/bin/
```

> If you ship `extension/` as a zip, any extension manager (e.g. “Extension
> Manager”) can install it with one click; the logout requirement stays the same.

## Usage

```
wsctl save              # force-save the current layout to the session file
wsctl save work         # additionally store it as named layout "work"
wsctl restore           # restore the session layout right now
wsctl restore work      # restore a named layout
wsctl layouts           # list saved layout names
wsctl status            # show what is stored (per workspace)
wsctl clear             # delete the session and reset preservation (layouts kept)
```

Layout names are stored in `~/.config/workspace-restore/layouts/`. Use an
argument containing `/` (for example `./work.json` or an absolute path) for an
explicit file path. `wsctl save` waits for the extension to confirm the session
write; if it cannot confirm one, it exits nonzero instead of copying a stale
layout. Set `WSCTL_SAVE_TIMEOUT` to change the wait in seconds (default: `10`).
A save requested during a restore is reported as deferred and does not copy a
named layout; retry it after the restore finishes. If the restore is incomplete,
the deferred request is discarded and preservation remains active; run
`wsctl save` again after it finishes to explicitly accept the current layout.

On login the session stored in `~/.config/workspace-restore/session.json` is
restored automatically after a short delay (configurable), giving autostart a
chance to bring its own windows first.

## Configuration

`~/.config/workspace-restore/config.json` (created with defaults on first run):

| Key                | Default | Meaning                                             |
|--------------------|---------|-----------------------------------------------------|
| `autoRestore`      | `true`  | Restore automatically on login                      |
| `restoreDelaySec`  | `3`     | Wait this long after login before restoring         |
| `autostartGraceSec`| `6`     | Wait for autostart windows before launching apps    |
| `spawnIntervalMs`  | `600`   | Delay between app launches (anti-overload)          |
| `debounceSaveSec`  | `45`    | Save this long after the last window change         |
| `blacklist`        | `[]`    | Window keys to ignore, e.g. `["class:xdg-desktop-portal"]` |

## How it works (short version)

- A `SessionManager` inside the shell snapshots all normal windows
  (`get_tab_list`): app id / WM class, title, workspace, monitor, frame geometry,
  maximized/minimized state and a relaunch path.
- Restore claims already-open windows first (dedup with autostart), launches what
  is missing once per app, matches multi-window apps by title and applies
  geometry via `move_frame` + `move_resize_frame` (Wayland needs the preceding
  `move_frame`), with delayed re-application to survive apps that resize
  themselves after mapping.
- A 5 s heartbeat re-claims missed windows and finishes the restore robustly;
  title changes also trigger a claim attempt. Slow multi-window apps get up to
  ten minutes for their windows and titles to arrive, and a second instance is
  not launched while the first has produced no claimed window. For multi-window
  apps, an already-running instance is not launched again during that restore;
  the existing windows and titles are allowed to arrive. Saves are suppressed
  while a restore is running.

## Known limitations

- Some apps enforce their own minimum window size (e.g. GNOME Calculator) — the
  width lands exactly, the height may be clamped by the client.
- Client-side-decorated apps that re-maximize themselves (some GTK file managers)
  may ignore the non-maximized state on one window.
- Code changes to the extension require a logout on GNOME ≥ 50 (no hot reload).
- Wayland gives no permission to restore *content* (open documents, tabs) —
  window geometry and workspace placement only. Browser tab content is up to the
  browser's own session restore.
- If a restore cannot find every saved window, automatic saves are paused so the
  missing entries are not silently discarded. Use `wsctl restore` to retry, or,
  after the restore finishes, `wsctl save` to explicitly accept and save the
  current layout. The internal
  `session-preserve` marker keeps this guard across extension reloads;
  `wsctl clear` resets it.
- Same-app windows with ambiguous or missing titles are left pending during a
  bounded grace period instead of being matched arbitrarily. Give those windows
  distinct titles when possible.
- Monitors are addressed by index. If monitors are unplugged or permuted, a
  saved window whose monitor index no longer exists is left on its current
  screen rather than being chased to a stale index.

## Development

Run the regression tests with:

```bash
node --test tests/*.test.js
```

The repository layout mirrors the installed extension:

```
extension/      → ~/.local/share/gnome-shell/extensions/workspace-restore@patte.dev
  extension.js  (GJS, ESM)
  metadata.json
wsctl           → ~/.local/bin/wsctl
tests/          → Node regression tests for the shell manager and CLI
build.sh        → creates workspace-restore@patte.dev.shell-extension.zip
```

## License

MIT — see [LICENSE](LICENSE).
