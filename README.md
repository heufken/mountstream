<!-- Archive · README.md · added in M1 (rewritten in M8) -->
# Archive

Local video archive for an rclone-mounted library. One icon starts a hidden
local server, mounts the library read-only, scans it, and opens a Helium app window.
No npm packages, no cloud service, no console windows.

Current build: **0.9.0**.

This release redesigns the library and player, with new browse controls and clearer scan and status feedback.

## Requirements

- Windows 10/11, Node.js 18 or newer (built with v26.12.1).
- `rclone` on `PATH` (or set `rclonePath`), with your library remote configured.
- `ffmpeg` and `ffprobe` on `PATH` (or set `ffmpegPath` / `ffprobePath`).
- Helium/Chromium at `browserPath`.
- Optional: VLC at `vlcPath` for the "Open in VLC" fallback.
- The launcher builds with the C# compiler that ships with .NET Framework 4.x.

## Install

1. In the project folder, copy `config.example.json` to `config.json` if you do not
   already have a config file.
2. Set `browserPath` to your browser executable. Set `remote` if your rclone remote
   is not `gdrive-encrypted:`. If you change `driveLetter`, also set `sourceRoot` to match.
3. Run `build-launcher.bat` once. It compiles `Archive.cs` to `Archive.exe`.
4. Run `node server.js --doctor`. Fix every `FAIL`; `WARN` lines are usually optional.
5. Double-click `Archive.exe`. First launch mounts and scans the library. If you set
   `legacyThumbsDir`, Archive copies any reusable thumbnails without modifying the originals.

The server binds `127.0.0.1` only. The window is signed in through a launch key in
`data\launch.key`; the key rotates on every server start.

## Everyday use

- Open **Filters** at the end of the library toolbar to filter by folder or tag, see live counts, or use saved views.
  The Filters button shows how many filters are active. The count under **Library** shows how many videos match.
  Use **Shelves** for Favorites, Hidden, and Duplicates. **Continue watching** starts with the last played video.
- Switch between **Grid** and **List**. Open **View** to change thumbnail size.
  On wide windows, the library toolbar and open Filters panel stay visible while scrolling.
- Hover or focus a tile to favorite, mark seen, hide, or tag it. When you check videos,
  **Actions** and **Clear selection** stay visible while you scroll. After hiding videos,
  use **Undo** in the same bar to restore them.
  In **Edit tags** or **Actions**, pick an existing tag or choose **New tag…** to type one.
- Turn on thumbnail blur with **Privacy**. Press `` ` `` to cover Archive, pause playback, and exit
  PiP. Press it again to uncover.
- Click a video to play. **Up Next** shows the next video in the current results when enabled.
  Archive remembers whether you show it. **Autoplay next** controls whether the next video
  starts when this one ends, even with Up Next hidden. Open **File details** for a quick
  overview, file actions, and expandable **Technical details**. **Back to library** returns to
  the original tile. MP4 streams directly; `.ts`/`.mkv`/`.avi` use the remux path.
- In **File details**, use **Download original** to save the file without opening
  Explorer or converting it. Archive uses the selected copy, if any. Helium
  manages the download location and progress.
- **Status** briefly shows mount progress and healthy outcomes, then returns to a colored icon.
  Warnings and errors stay visible where space allows. Open Status for library health
  and hover scrub. Expand **Diagnostics** or **Log** for troubleshooting.
- If saving fails, `Quit` offers Retry, Export state, or Quit without saving.
  Closing the window leaves Archive running until pending edits are saved.
- Archive opens the saved catalog without scanning again. If no scan has completed,
  Archive scans when the mount is ready. **Status** shows when the library was last scanned.
- After uploading or changing files, press **Rescan** in the toolbar. It refreshes
  the rclone directory cache for managed mounts, then checks for changes.
  While the scan runs, the same button shows its status and lets you stop it.
  With an external mount it scans only; restart that mount to see new uploads.
  If a managed refresh fails, Status reports that the scan is using cached listings.

## Rebuild the launcher

Run `build-launcher.bat` after any change to `Archive.cs`. Close `Archive.exe` first if
the build reports that the file is in use. The script finds `csc.exe` under
`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319` and falls back to the 32-bit folder.
`archive.ico` is embedded when present.

The launcher does only this: takes a single-instance mutex, starts `node server.js`
hidden if needed, waits up to 60 s for `/api/hello`, focuses an existing "Archive"
window, or opens `browserPath` with `--app` and the separate `profileDir`. Failures show
a MessageBox and append to `data\logs\launcher.log`.

## Package a release

From the source checkout, run `node package-release.js` to prepare `release/`.
Zip its contents and attach the ZIP to a GitHub Release. Do not commit `release/`.
The ZIP excludes tests, local configuration, runtime data, and the built launcher.
Extract the ZIP elsewhere before installing.

## Upgrade

1. Press `Quit` and wait for the window to close.
2. Copy `data\` somewhere safe. It contains `library.json`, `state.json`, backups,
   logs, and the launch key.
3. Replace the program files: `server.js`, `lib\`, `public\`, `Archive.cs`,
   `archive.ico`, `build-launcher.bat`, `README.md`. Keep your `config.json`, `facets.json`,
   `data\`, `thumbs\`, `previews\`, and `profile\`.
4. Rebuild `Archive.exe` if `Archive.cs` changed.
5. Start Archive and check the version in `Status`. Run `node server.js --doctor`.
6. Rescan if the new build changes metadata or thumbnails. A rescan reuses the
   `fileIndex` cache, so unchanged files cost zero hash/ffprobe/ffmpeg calls.
   Also rescan after changing the remote or file extensions in `config.json`.

`library.json` and `state.json` are versioned JSON. Unknown fields are ignored; state is
keyed by content ID, so moves and renames do not lose curation. Daily state backups are
in `data\backups\` (14 kept). **Status** → **Curation** has **Import**, **Export**, and
**Clear**. Clear resets per-video favorites, seen and hidden flags, tags, and
playback history. It keeps video files, saved views, and preferences. Import and
Clear both back up the current state, including unsaved edits. Restore a backup
through **Import**.

## Plan B: run without Archive.exe

Use this only if the launcher is unavailable or antivirus blocks it.

1. Make a shortcut to Node, adjusting the folder to your install:
   - Target: `"C:\Program Files\nodejs\node.exe" "C:\Archive\server.js"`
   - Start in: `C:\Archive`
   - Run: `Minimized`
2. Start the shortcut. The server runs without a window.
3. Open `http://127.0.0.1:47831/launch?k=<key>` in a browser, where `<key>` is the
   contents of `data\launch.key`. The key changes on every server start.
4. Stop it with `Status` → `Quit`, or end the `node.exe` process.

This fallback uses your normal browser profile and leaves normal history. It does not
provide the separate app-mode profile.

## Troubleshooting

| Symptom | Check / fix |
|---|---|
| Nothing opens | Read `data\logs\launcher.log` and `data\logs\startup-error.log`. Run `node server.js --doctor` in a terminal. |
| "Browser not found" | Fix `browserPath` in `config.json`; it must point to `chrome.exe`. |
| "Port 47831 is used by another program" | Change `port` (and `rcPort`) in `config.json`. If it is another Archive, the launcher reuses it. |
| Chip stays on "Mounting..." then "Mount error" | Run `node server.js --doctor`. Check `rclonePath`, the remote name, `X:` availability, and the rclone lines in the log. The mount timeout is 90 s. |
| "External mount" | `X:` was already mounted, so Archive leaves it alone. New uploads appear only after that mount is restarted; `Rescan` cannot refresh a mount Archive does not own. |
| "Scan error" / "Scan stalled" | Check the log and press `Rescan` after the source recovers. An incomplete read keeps unverified catalog entries. A dead mount can trigger the 180 s watchdog. |
| "State not saved" | The `data\` folder is unwritable or full. Free space or fix permissions. Archive retries every 10 s, retries immediately on the next edit, and retries on shutdown; export state before quitting if the error persists. |
| Ghost `X:` after a crash | Run `Archive.exe --drive-removed X:` once. On restart, Archive only stops an orphaned rclone process whose recorded identity it can verify. |
| "Session expired" | The server restarted and rotated the launch key. Close the window and start `Archive.exe` again. |
| No thumbnails / "Previews failed" | Check the ffmpeg lines in the log. Thumbnails need a readable video; previews need a known duration. A rescan retries failures. |
| `.ts` will not play or seek is slow | Remux starts ffmpeg at the seek point and re-encodes audio to AAC. If the codec is unsupported (for example HEVC without a decoder), use "Open in VLC". |
| High CPU / disk use | Previews pause during playback and scans. Stop the scan or turn off `Hover scrub`. The rclone VFS cache is capped by `rcloneCacheMaxSize`. |
| Need a clean library rebuild | Quit, move `data\library.json` aside, and start Archive. Keep `state.json`: curation is keyed by content ID. |
| Cannot read `library.json` at startup | Restore read access to `data\library.json`, then relaunch. Archive stops before scanning and leaves the existing catalog untouched. |
| Cannot read curation state at startup | Quit, preserve the unreadable `data\state.json`, and restore a known-good state backup before restarting. Archive will not overwrite unreadable state. |

Logs: `data\logs\archive-YYYY-MM-DD.log` (14 days kept), `launcher.log`,
`startup-error.log`. Backups: `data\backups\`.

## Checks

Run `node server.js --doctor` from the install folder.

In the source checkout, run `node --test`.

## Cold-boot checklist

1. Reboot, or make sure no `node.exe`, `rclone.exe`, or `X:` mount is left over.
2. Double-click `Archive.exe` once. One window opens and shows the saved catalog, if present.
3. `Status` shows the current build, a live log, and no unexpected error.
4. With no completed catalog, the startup scan runs and the library updates without pressing `Rescan`.
   With a completed catalog, no scan starts. Search returns results in well under a second.
5. Play an MP4 and a `.ts`; seek both; close and reopen to check resume and seen.
   While playing, drag Seek and check that the time shows the target until you release it.
   Open Up Next, reload, and check that the panel stays open. Close it and check that
   Autoplay next still works. Use Space to open File details and Technical details
   without pausing. If playing a specific copy, check its path and modified date.
6. Favorite, tag, and hide a video; quit; relaunch; the changes persist.
7. `Rescan`: progress appears, Stop works, and an immediate second rescan performs no
   hash/ffprobe/ffmpeg work.
8. Close the window with no unsaved edits. After `graceSeconds` the server exits; a managed mount unmounts and
   no `rclone.exe` remains.
9. Double-click `Archive.exe` while a window is open: it focuses the existing window
   instead of starting a second server.
