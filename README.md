<!-- Archive · README.md · added in M1 (rewritten in M8) -->
# mountstream

sounds like a brand. it's a folder with a launcher.

[jellyfin](https://jellyfin.org/) and [plex](https://www.plex.tv/) already existed.
i knew the names. i looked up what they did after i built this.

use one of those if you want a media server. this is for one windows pc and a pile
of videos spread across folders and messy `rclone` mounts.

---

## if you're still interested

- combine local folders, existing mounts, and read-only `rclone` remotes. quit unmounts what the app started.
- browse the folders and filenames you already have. an offline source keeps its last scan without blocking the others.
- group likely copies across folders, even under different names. pick one to play or download. tags and progress stay with the video when it moves.
- tag or hide things in bulk and save views, without touching the original files.
- hover a thumbnail to preview the video. previews are made on demand, not during scans.
- blur the grid or press `` ` `` to cover the window and pause playback.

no npm install. no cloud service to sign up for. the server listens on `127.0.0.1`.

## run it

current build: `0.11.0`.

you'll need windows 10 or 11, node.js 18+, and a recent chromium browser.
install `ffmpeg` and `ffprobe` for thumbnails, video details, and playback
that needs remuxing. managed remotes also need winfsp and a configured
`rclone` remote. vlc is optional.

![first-run library setup](screenshots/setup.png)

1. run [`build-launcher.bat`](build-launcher.bat) to build `Archive.exe`.
   the launcher uses the c# compiler from .net framework 4.x.
2. open `Archive.exe`. choose **local folder** for files or a mount you manage.
   choose **rclone remote** to let the app mount an existing remote.
3. use **browse…** or enter a folder path. for a managed remote, select the
   remote and a free drive letter. **connect & scan** checks the source and
   saves `config.json` locally. use **rescan** after adding or changing files.
4. use [**settings → library**](screenshots/settings.png) to add, disable, or
   change sources without restarting. **make main** sets the default copy when
   a video exists in several sources. turn on **hover previews** under **app**.

use **filters → library source** to narrow the results. source and folder
filters must match the same copy. playback uses a matching copy. **rescan**
checks enabled sources and refreshes mounts the app manages.

for uploads to a known folder, select one **folder** below the root. if more
than one source is enabled, select one **library source** too. choose
**scan selected folder** for additions or replacements. use a full rescan for
moves, deletions, or new top-level folders.

additions can appear before thumbnails finish. a stopped or failed scan
returns to the last completed list. grid and list render nearby results only;
use the app's search to find videos outside the visible rows.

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

managed mounts stream without a video disk cache by default. if seeking or
replay is slow, edit that remote in **settings → library** and turn on
**use disk cache**. saving reconnects just that drive. finish any downloads first.
the cache uses `rcloneCacheDir` and targets `5G` unless you set
`rcloneCacheMaxSize`. open files can push it above that target. the app does
not delete old cache files or change the cache on an existing mount.

</details>

<details>
<summary>upgrades and backups</summary>

quit and back up `config.json`, `facets.json` (if present), and `data\` before
upgrading. keep those local files and your `thumbs\`, `previews\`, and `profile\`
folders. rebuild the launcher for this release.

`0.11.0` reads your existing single-source settings but writes a new catalog
format. restore the pre-upgrade config and data together if you roll back.

finish any catalog upgrade before changing sources. if asked, choose **reuse
previous scan** only for the same folder or remote and subfolder. otherwise
choose **rebuild**. keep `data\library.staging.json` and any per-source
staging files so interrupted scans can resume.

favorites, tags, and playback history live in `data\state.json`. in
**settings → data & backups**, **export to file** also saves viewed and hidden
marks, saved views, and app preferences. **import from file** replaces them.
**clear** keeps saved views and preferences. import and clear back up the
current state first. neither changes your sources or video files.

**import from file** accepts up to 32 mib. for a trusted export marked
`-manual-restore-only.json`, quit, make a separate backup of `data\`, and copy
the export to `data\state.json` before restarting. this replaces saved
curation and preferences.

under **settings → data & backups → video list backups**, choose **restore list**
to restore the list for matching sources, not the video files. re-add a
removed source before restoring its list. rescan afterward. to undo a restore,
use the backup marked **before restore**. backups and retained lists contain
private filenames. keep `data\backups\` private.

if a scan drops many files, the app keeps the last completed list and asks for
review. choose **keep previous list** while checking the source, or **recheck
and remove** to confirm what changed. neither action deletes video files.

</details>

<details>
<summary>local storage</summary>

**settings → data & backups → local storage** shows app data usage and lets
you review a cleanup before it runs. it excludes videos, the browser profile,
and the rclone disk cache. scheduled cleanup waits for scans and removes only
recognized temporary files and stale thumbnails, never videos or saved lists.
thumbnails need 30 days of observed absence before they can be removed.

when removing a source or changing its location, choose **keep the video list**
to reuse it if you add that exact location again. discarding a saved list
backs it up first. adding that source again then needs a fresh scan. rebuild
`Archive.exe` to pick up launcher log rotation.

</details>

<details>
<summary>when it doesn't run</summary>

- **nothing opens:** run `node server.js --doctor`. check `data\logs\launcher.log`
  and `data\logs\startup-error.log`.
- **missing files:** check the mount in **status**. if you mounted it yourself,
  refresh or restart that mount before rescanning.
- **library load fails:** use **retry library**. any results still visible are
  from the last successful load.
- **favorites, tags, and history are unavailable:** use **retry loading saved
  data**. you can still browse and play, but hidden videos may appear and
  progress won't be saved. if asked for a backup, restore it before restarting.
- **playback fails:** the app retries a stuck read once from the last playable
  position. if it fails again, use **retry playback** or **open in vlc**.
- **could not load the preview:** check `ffmpeg` and rescan if the source changed.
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
