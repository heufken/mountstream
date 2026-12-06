<!-- Archive · README.md · added in M1 (rewritten in M8) -->
# mountstream

sounds like a brand. it's a folder with a launcher.

[jellyfin](https://jellyfin.org/) and [plex](https://www.plex.tv/) already existed.
i knew the names. i looked up what they did after i built this.

use one of those if you want a media server. this is for one windows pc and a pile
of videos on a messy and cluttered `rclone` mount.

---

## if you're still interested

- one icon opens the app and mounts the remote read-only. rescan refreshes the mount it started; quit unmounts it.
- browse the folders and filenames you already have. the last scan still opens when the mount is down.
- group likely copies across folders, even under different names. pick one to play or download. tags and progress stay with the video when it moves.
- tag or hide things in bulk and save views, without touching the original files.
- hover a thumbnail to preview the video. previews are made on demand, not during scans.
- blur the grid or press `` ` `` to cover the window and pause playback.

no npm install. no cloud service to sign up for. the server listens on `127.0.0.1`.

## run it

current build: `0.9.0`.

you'll need windows 10 or 11, node.js 18+, a configured `rclone` remote, `ffmpeg`,
`ffprobe`, and helium or another chromium browser. the launcher uses the c#
compiler from .net framework 4.x. vlc is optional.

1. copy [`config.example.json`](config.example.json) to `config.json`.
2. set `browserPath` to your browser executable. set `remote` if yours isn't
   `gdrive-encrypted:`. if you change `driveLetter`, change `sourceRoot` to match.
   keep `rclone`, `ffmpeg`, and `ffprobe` on `PATH` or set their paths in the config.
3. run [`build-launcher.bat`](build-launcher.bat) to build `Archive.exe`.
4. run `node server.js --doctor` and fix any `FAIL` lines.
5. double-click `Archive.exe`. the first launch scans; later launches reuse the catalog.
   use **rescan** after adding or changing files.

turn on **hover scrub** in **status** to preview cards. the preview cache keeps
up to 64 mib on disk and evicts the least recently used previews first.

folder, year, and extension filters work without setup. for custom source and
series rules, copy [`facets.example.json`](facets.example.json) to `facets.json`
and edit it. `facets.json` stays local and is not included in release zips.

<details>
<summary>optional video disk cache</summary>

the managed mount streams without a video disk cache by default. if seeking or
replay is slow, add `"--vfs-cache-mode=full"` to `rcloneExtraFlags` in
`config.json` and restart. the cache uses `rcloneCacheDir` and targets `5G`
unless you set `rcloneCacheMaxSize`. open files can push it above that target.
existing cache files and external mounts are left alone.

</details>

<details>
<summary>upgrades and backups</summary>

quit and back up `data\` before replacing program files. keep `config.json`,
`facets.json`, `data\`, `thumbs\`, `previews\`, and `profile\`. rebuild the launcher
if `Archive.cs` changed.

favorites, tags, and playback history live in `data\state.json`. daily backups
are in `data\backups\`. use **status → curation** to export or restore state.

</details>

<details>
<summary>when it doesn't run</summary>

- **nothing opens:** run `node server.js --doctor`. check `data\logs\launcher.log`
  and `data\logs\startup-error.log`.
- **missing files:** check the mount in **status**. if you mounted it yourself,
  refresh or restart that mount before rescanning.
- **playback fails:** try **open in vlc** from the file details.
- **state won't save:** check free space and write access to `data\`. export state
  before quitting if the error persists. preserve an unreadable `state.json`
  before restoring a backup.
- **no launcher:** run `node server.js` directly and open
  `http://127.0.0.1:47831/launch?k=<key>` with the key from `data\launch.key`.
  use your configured port if different. this uses your regular browser profile.

</details>

## source checkout

`node --test` runs the tests. `node package-release.js` prepares `release/` without
tests, local settings, runtime data, or the built launcher. zip its contents for
a github release. don't commit `release/`.
