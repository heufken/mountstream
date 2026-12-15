<!-- Archive · README.md · added in M1 (rewritten in M8) -->
# mountstream

sounds like a brand. it's a folder with a launcher.

[jellyfin](https://jellyfin.org/) and [plex](https://www.plex.tv/) already existed.
i knew the names. i looked up what they did after i built this.

use one of those if you want a media server. this is for one windows pc and a pile
of videos on a messy and cluttered `rclone` mount.

---

## if you're still interested

- open a local folder or mount an `rclone` remote read-only. quit unmounts what the app started.
- browse the folders and filenames you already have. the last scan still opens when the mount is down.
- group likely copies across folders, even under different names. pick one to play or download. tags and progress stay with the video when it moves.
- tag or hide things in bulk and save views, without touching the original files.
- hover a thumbnail to preview the video. previews are made on demand, not during scans.
- blur the grid or press `` ` `` to cover the window and pause playback.

no npm install. no cloud service to sign up for. the server listens on `127.0.0.1`.

## run it

current build: `0.10.1`.

you'll need windows 10 or 11, node.js 18+, and a recent chromium browser.
install `ffmpeg` and `ffprobe` for thumbnails, video details, and playback
that needs remuxing. managed remotes also need winfsp and a configured
`rclone` remote. vlc is optional.

![first-run library setup](screenshots/setup.png)

1. run [`build-launcher.bat`](build-launcher.bat) to build `Archive.exe`.
   the launcher uses the c# compiler from .net framework 4.x.
2. open `Archive.exe`. choose a local folder, an existing mount as a local
   folder, or a remote for the app to mount.
3. use **browse…** or enter a folder path. for a managed remote, select the
   remote and a free drive letter. **connect & scan** checks the source and
   saves `config.json` locally. use **rescan** after adding or changing files.
4. use [**settings**](screenshots/settings.png) to change the source, browser,
   or player. turn on **hover previews** under **app** to preview cards.

the preview cache keeps up to 64 mib and removes the least recently used
previews first. `node server.js --doctor` checks your setup.

folder, year, and extension filters work without setup. for custom source and
series rules, copy [`facets.example.json`](facets.example.json) to `facets.json`
and edit it. `facets.json` stays local and is not included in release zips.

if nothing matches, clear just the search or just the filters. removing a saved
view offers **undo** under **saved views**. focus a video's play button and press
enter or space to play it.

<details>
<summary>optional video disk cache</summary>

the managed mount streams without a video disk cache by default. if seeking or
replay is slow, turn on **settings → library → use disk cache**, then restart.
the cache uses `rcloneCacheDir` and targets `5G` unless you set
`rcloneCacheMaxSize`. open files can push it above that target. the app does
not delete old cache files or change the cache on an existing mount.

</details>

<details>
<summary>upgrades and backups</summary>

quit and back up `data\` before replacing program files. keep `config.json`,
`facets.json`, `data\`, `thumbs\`, `previews\`, and `profile\`. rebuild the launcher
if `Archive.cs` changed.

if asked to upgrade an older catalog, **reuse previous scan** only for the same
folder or remote and subfolder. otherwise choose **rebuild**. keep
`data\library.staging.json` if present so an interrupted scan can resume.

favorites, tags, and playback history live in `data\state.json`. daily backups
are in `data\backups\`. use **settings → data & backups** to export or restore state.

</details>

<details>
<summary>when it doesn't run</summary>

- **nothing opens:** run `node server.js --doctor`. check `data\logs\launcher.log`
  and `data\logs\startup-error.log`.
- **missing files:** check the mount in **status**. if you mounted it yourself,
  refresh or restart that mount before rescanning.
- **library load fails:** use **retry library**. any results still visible are
  from the last successful load.
- **saved curation is unavailable:** use **retry curation**. you can still browse
  and play, but hidden videos may appear and curation changes are paused. if the
  app asks for a backup, restore it before restarting.
- **playback fails:** try **open in vlc** from the file details.
- **state won't save:** check free space and write access to `data\`. export state
  before quitting if the error persists. preserve an unreadable `state.json`
  before restoring a backup.
- **no launcher:** run `node server.js` directly and open
  `http://127.0.0.1:47831/launch?k=<key>` with the key from `data\launch.key`.
  use your configured port if different. this uses your regular browser profile.

</details>

## source checkout

`node --test tests/*.test.js` runs the tests from a source checkout.
`node package-release.js` prepares `release/` without tests, local settings,
runtime data, or the built launcher. zip the contents of `release/` for
distribution. don't commit it. github's automatic source archives are snapshots
of the repo and include tests.

code: [mit license](LICENSE). bundled fonts: [separate license](public/font-license.txt).
