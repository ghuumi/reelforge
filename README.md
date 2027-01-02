# Reelly?

A full video editor for content creators that runs on your phone. Edit, caption and export without an account, an app-added watermark or a subscription. Creators can optionally add their own image watermark to a project. Editing, including speech-to-text and video encoding, happens on the device.

[![Deploy](https://github.com/ghuumi/reelforge/actions/workflows/deploy.yml/badge.svg)](https://github.com/ghuumi/reelforge/actions/workflows/deploy.yml)
[![Android app](https://github.com/ghuumi/reelforge/actions/workflows/android.yml/badge.svg)](https://github.com/ghuumi/reelforge/actions/workflows/android.yml)
[![License: source-available](https://img.shields.io/badge/license-source--available-blue)](#license)

**Open it:** https://ghuumi.github.io/reelforge/

## Highlights

- **Fully on-device:** decoding, WebGL2 compositing, Whisper speech-to-text and WebCodecs encoding all run locally. Azure uploads happen only when you start one or enable automatic cloud backups; no account is required for editing. See [Privacy](#privacy).
- **One codebase, three targets:** an installable PWA, a signed Android app through Capacitor, and an embeddable web view for desktop hosts.
- **Built to last:** projects live in IndexedDB with backup and recovery tooling, and Android updates install in place under a permanent signing key.
- **Tested and documented:** unit tests run in CI before every deploy, and [technical documentation](docs/README.md) covers the architecture and each subsystem.

**Stack:** React, TypeScript, Vite, Mediabunny (WebCodecs), WebGL2, Transformers.js (Whisper), Zustand, Immer, Capacitor.

## Install it on your phone

- **Android app (Samsung and other Android phones):** on the phone, open the [Latest Android app release](https://github.com/ghuumi/reelforge/releases/tag/android-latest) and tap **ReelForge.apk**. Open the downloaded file and tap **Install**. The first time, Android asks you to allow installs from your browser (on Samsung: **Settings → Apps → Special access → Install unknown apps**). New versions install right over the old one and keep your projects and clips, so don't uninstall first (see [Updating the Android app](#updating-the-android-app)). Only the Android app, and a desktop app that hosts Reelly? with its own networking (see [Hosting Reelly? in another app](#hosting-reelly-in-another-app)), can search YouTube.
- **iPhone:** open the link in Safari, tap **Share**, then **Add to Home Screen**.
- **Android, desktop or any browser:** open the link in Chrome, tap the **⋮** menu, then **Install app** (or **Add to Home screen**).

After the first visit it works offline. Auto-captions download a speech model (about 65 MB) the first time you use them.

## Updating the Android app

Install the new **ReelForge.apk** right over the app you already have. Android shows **Update**, and your projects, clips and settings stay. **Don't uninstall first**: that deletes everything the app has stored. After an update, the app offers to [back up your work](#back-up-and-restore).

**One-time package exception:** a short-lived public-alias build used `io.github.ghuumiruma.reelforge` (and its `.experimental` variant). Reelly? restores the established `io.github.monicariverawork.reelforge` package so later APKs update it in place. The public-alias copy never kept a recovery copy, so if you installed it, **Settings → Back up and restore** shows an **Open** button with its installed name (for example **Open ReelForge**) while it is still installed. Make a backup there, restore it in this app, check that everything is there, and then remove the duplicate. The same list opens Stable or Experimental when both are installed. To bring projects over from an edition you have removed, or from before a reinstall, use **Recover from the ReelForge folder** (see [Back up and restore](#back-up-and-restore)).

**Moved browser address:** the former `https://ghuumiruma.github.io/reelforge/` is a different browser origin from `https://ghuumi.github.io/reelforge/`, and browsers cannot share IndexedDB or local settings across addresses. The old name is held by the `GhuumiRuma` organization, whose Pages site (`GhuumiRuma/ghuumiruma.github.io`) serves a move page at `https://ghuumiruma.github.io/`, `/reelforge/` and any old deep link. In Reelly?, tap **Bring back projects from ReelForge** on an empty home screen, or **Settings → Back up and restore → Moving from the old ReelForge website? → Bring my ReelForge projects here**, in the browser you used before. The move page lists what that browser kept, sends it to Reelly? as a backup, and Reelly? shows the usual restore preview; nothing is restored or deleted until you choose. Opening the old address or an old Home-screen icon directly works too. If the hand-off can't reach Reelly?, the page downloads a `.rfbackup` file to restore instead. The page never sends data anywhere else, never includes Microsoft tokens, shared-library trust or a saved SAS, and is rebuilt with `npm run build:legacy-site` (see [Development](#development)). The standalone DevTools export script remains under **Other ways to get the old files** for computers.

If Android says **App not installed** because the app **conflicts with an existing package**, your copy of Reelly? comes from one of the first builds. Each of those was signed with a different key, so Android can't see the new app as an update of it, and they have no backup button. Save your finished videos to your camera roll, uninstall once (that deletes the projects stored in the app), then install the new version. Every build from here on installs over the one before it.

## What you can do

- **Clips:** import videos, photos and audio, then trim, split, duplicate, reorder, replace, rotate, flip, freeze a frame, extract the audio and make soundbites. Save any piece of a clip to **My clips** and reuse it in this or any other project.
- **Camera:** film vertical takes inside the app with live looks, a green screen or automatic cutout over a backdrop, stickers, text and frames, then start a project from them. See [Record with the camera](#record-with-the-camera).
- **Cloud files:** browse the folders in your connected Azure container, preview a file and download what you pick. See [Browse your cloud files](#browse-your-cloud-files).
- **Speed:** 0.1× to 10×, with pitch that follows the speed.
- **Canvas:** 9:16, 16:9, 1:1, 4:5, 3:4, 4:3 and 21:9; fit or fill; a blurred or solid color background.
- **Text and stickers:** styled text presets, 12 fonts, outline, shadow, background, emoji stickers, and in and out animations.
- **Auto-captions:** word-timed captions with karaoke-style highlighting, generated on the device, with SRT export.
- **Audio:** music, voiceover recording, built-in sound effects, volume, fades and mute.
- **Look:** 20 filters, 12 adjustments (brightness, contrast, saturation, warmth and more), crop, masks, blend modes, opacity, green screen and automatic on-device subject cutouts.
- **Motion:** 17 transitions, Ken Burns zoom and pan, and keyframes for position, scale, rotation and opacity.
- **Layers:** picture-in-picture overlays, text and audio tracks.
- **Export:** MP4 at up to 4K and 60 fps with a size estimate, then share straight to TikTok, Instagram or YouTube. You can also save a single frame as a thumbnail.
- **Safety net:** unlimited undo and redo, and autosave of every project to the device.
- **Make it yours:** the app follows your phone's light or dark setting and uses a pink accent until you change it. Tap **Settings** at the top of the home screen, then **Appearance** to choose:
  - **Mode:** System default, Light or Dark.
  - **Style:** Standard (the original look), Pure (true black and neutral grays), Warm (soft, paper-like tones), Slate (cool blue-gray) or High contrast (the strongest text and clear borders).
  - **Accent color:** one of 15 swatches (Pink, Red, Orange, Amber, Lime, Green, Mint, Teal, Sky, Blue, Indigo, Violet, Magenta, Copper or Graphite), or any color of your own with the color picker. Where a color would make text hard to read, it is adjusted a little for you.
  - **Corners:** Sharp, Standard or Round.

  A live preview at the top of the sheet shows each change, and **Reset to default** brings back the original look. Your choices are saved on the device, apply everywhere (including the timeline) and are used again the next time you open the app. If you never change anything, nothing is saved. A [backup](#back-up-and-restore) includes these choices, and restoring it on a new install brings them back.

## Start a project

Tap **New project** to select one or more saved clips, images, or GIFs. **Add from device** lets you mix in files from your phone or computer. Selections go on the timeline in the order you pick them. GIFs use the editor's existing still-image import. To start from a single library item, use its menu and tap **Edit in a new project**.

## MagicMirror

Open **MagicMirror** on Home to save named looks with foundation, blush, contour, highlight, brows, eye, lash and lip makeup, or import a StreamStudio FaceLook v1 file. Choose **Main face** or **Everyone** (up to four faces). The tracker runs on your device and leaves frames without a detected face unchanged.

In the camera, apply a look before or during a take. The recording includes the effect until you tap **Turn off**. To keep the original footage untouched, record without makeup, then select a video or image on the timeline and tap **MagicMirror**. Editor makeup is non-destructive and included in preview and export.

## AssetAndy

Tap **AssetAndy** on the home screen to collect screen recordings. The Based Edition records a tab, window or screen in a supported browser, or uses Android's in-app screen recorder, then saves the full recording to the library. The floating **Stop and use** button stops recording and opens it in AssetAndy; Android also provides a stop action in its recording notification.

**Screenshots:** tap the scissors button (or **Take screenshot**) to snip the screen. In a browser, choose what to share; on Android, open what you want within 5 seconds, then return to Reelly?. Drag over the area you want, or use the labeled percentage inputs to choose it with a keyboard, and tap **Save screenshot** to save a PNG (on Android, to `Documents/ReelForge`).

**Video format:** with a recording open, choose **MP4** or **WebM** and tap **Save full recording to device**. Your choice is remembered. A recording in another format is converted on the device; marks and crop are not applied to this copy.

If in-app screen recording is unavailable, use your device's screen recorder and choose **Import a screen recording**. To open another recording, tap the folder button in the AssetAndy header. The picker accepts video files only. Screen recordings can contain sensitive or third-party material; only record content you own or have permission to use. Screen recording does not change the permissions or terms that apply to the material.

In the Based Edition, name the recording, select a folder and save the complete video to the Clips library. The Experimental build keeps local clipping tools, including time ranges, crop and background removal.

Saved clips appear under **Clips** on the home screen. There you can make folders, filter by video or audio, search, play, share, save to the device (Documents/ReelForge in the Android app), rename, move, delete, or open a clip in a new editing project. While you edit, the same clips are in **My clips** (see below).

Only record and clip material you own or have permission to use.

## Record with the camera

Tap the camera button at the bottom of the home screen to film a vertical video the way you would in TikTok or Instagram Reels, then start a project from it. Allow camera and microphone access when asked. Browsers only offer the camera on a secure page, so use the installed app or the HTTPS site. If the microphone is unavailable the camera still records, without sound.

- **Record:** tap the red button to start a take and tap it again to stop. There's no app time limit on a take or the full video. Keep the camera open and leave enough storage on your device. The top bar shows each take's share of the video, and the counter shows the total playback time. The undo button beside the record button deletes the last take.
- **Edit while you film:** the tabs under the picture change what is recorded, and they keep working during a take.
  - **Looks:** the 20 filters at the strength you choose.
  - **Green screen:** choose **Green screen** to remove a green or blue screen, or any color you tap on the picture with the eyedropper, or **Auto green screen** to find your outline without a screen. Auto green screen starts with a green transparency checker, then lets you replace it with a solid color, a gradient, an animated scene, a blurred copy of your own room or a photo/video from your device.
  - **Stickers** and **Text:** add emoji, badges and styled text, then drag, pinch and twist them on the picture. Tap one to select it, then delete it or, for text, change what it says.
  - **Frames:** vignette, film, neon, camcorder, polaroid and cinema bars.
- **Timer:** optionally count down for 3 or 10 seconds before recording. Leave **Stop each take after** set to **Off** to record until you tap Stop, or choose 5, 10, 15 or 30 seconds of finished video for hands-free takes.
- **Side buttons:** flip between cameras; open **Options** for full-view framing, zoom and every focus/exposure/lens control the device reports; set the speed the next take plays at (0.3× to 3×; you still film in real time); switch the flash on (when the camera has one); and mirror the picture. Pinch an empty part of the picture to change zoom. Speed and the timer are locked while a take is running.
- **Next:** tap **Next** to open a new project with every take as a clip, in the order you filmed them. The speed you picked for a take is the speed of its clip. The effects are baked into each take, so what you saw is what you get, and each clip stays an ordinary clip you can trim, split, caption and restyle. If the camera can't open (access refused, no camera, or a page that isn't secure), the screen says why and **Pick a video instead** starts a project from a file.

Nothing is uploaded. Auto cutout runs the on-device model that Clip studio uses and downloads it once the first time. Going back with takes recorded asks before it discards them.

New effects are one `registerEffect` call in `src/engine/camera/effects/effects.ts`; see [the engine notes](docs/modules/engine.md#live-camera-path).

## Browse your cloud files

Once a storage account is connected (see [Back up and restore](#back-up-and-restore)), tap **Cloud files** on the home screen to look inside the container the way you would in a file explorer.

An existing direct Azure connection stays available when you also connect a shared StreamStudio library. When both are connected, **Cloud source** switches between the direct container's original folders and the shared catalog. Direct Azure is the default when it already exists, so older files do not disappear behind the shared library.

- **Look around:** open folders, move up with the breadcrumb or the back arrow, switch between a grid of thumbnails and a list, sort by name, newest or largest, and filter to videos, photos or audio. The search box filters the folder you are in; turn on **Include subfolders** to list and search every file below it in one view.
- **On this date:** beside Sort, pick a day and tap **Apply** to show only files from that date, or choose **Date range** for several days. Combine it with **Videos** to see only videos filmed that day. Video dates come from timestamped names such as `Clip-2026-12-10-223120.mp4` (also `Recording-` and `Video-`), not upload dates; videos without an identifiable filming date are excluded. Other files use their cloud date. Clear the date filter to show all dates again. Filters apply to loaded files; use **Load more files** if offered.
- **Pick files:** tap the circle on a file to select it, and once anything is selected, tapping any file adds or removes it. With nothing selected, tapping a file opens its details, with a preview of photos, video and audio that loads only when you ask for it.
- **Download:** **Download** saves the selection to the device: to `Documents/ReelForge/Cloud` in the Android app, never replacing a file that is already there, and as ordinary browser downloads in a browser. Keep Reelly? open while it runs; progress and **Cancel** stay on screen.
- **Start project:** with videos or photos selected, **Start project** fetches them and opens a new project with each as a clip.
- **Extract clip (Experimental only):** select one media file and tap **Extract clip**, or choose **Extract in Clip studio** in its details. Mark a range, crop if needed, and save just the extract to your Reelly? library. Leaving Clip studio discards the temporary source.
- **Local history:** files show **Downloaded** and **Project created** after those actions succeed on this device. These independent markers survive restarts, are not uploaded or shared between devices, and do not infer past actions. They describe completed actions, not whether a download or project still exists. In a browser, Downloaded means the file was handed to the browser's download manager. Clearing app/site data clears this history.

Browsing needs a connection that is allowed to list files. A Microsoft sign-in with **Storage Blob Data Reader** or **Contributor** can. A container SAS must include **List** as well as Read, Create and Write; if it does not, the screen tells you and shows how to make a new one.

## Make a soundbite

1. Tap a video clip on the timeline, then tap **Soundbite**.
2. Type where the soundbite starts and ends, counted from the beginning of the clip's original video. `42.5` is 42.5 seconds and `102.5` is 1:02.5, so you don't need a colon (`1:02.5` works too).
3. Tap **Add to audio track** to place it at the playhead, or **Save audio file** to share or download it as an .m4a file (or .wav if the device can't make .m4a files).

The clip keeps its own sound, so move the soundbite or mute the clip if you hear both at once.

## Chop up clips and reuse the pieces

1. **Split.** Move the playhead to where you want the cut and tap **Split** (the scissors), or press `S`. With nothing selected it cuts the main-track clip under the playhead; select an overlay or audio clip first to cut that one. Drag a clip's edges to trim it. Touch and hold a clip for a moment, then drag it to move or reorder it.
2. **Save a piece.** Select a video or audio clip and tap **Save clip**. Name it and tap **Save**. It is saved between the clip's edges, so split and trim first to get just the bit you want.
3. **Reuse it.** Tap **Media** or **Overlay** for video bits, or **Audio** for audio bits, then pick one under **My clips**. On the main track a video bit goes in at the clip edge nearest the playhead; as an overlay it goes in at the playhead. Audio bits go on the audio track at the playhead.

Saved pieces are the same clips as under **Clips** on the home screen, so you can use them in any project. A saved piece is the original footage between the clip's edges. Its background-removal choice is kept, but speed, filters, volume and other changes are not included; the toast tells you when speed was left out.

## Back up and restore

Tap **Settings** at the top of the home screen, then **Back up and restore**.

- **Connect Azure Blob Storage:** in the Android app, open **Settings → Cloud storage**, choose **Microsoft sign-in**, and enter the container URL (without a SAS) and your app registration's application (client) ID. Reelly? finds the directory (tenant) ID from the storage account; enter it under **Directory (tenant) ID** only if that fails. Your browser handles sign-in. With **Stay signed in** on, Reelly? remembers those details (never a password or SAS) and Android keeps the sign-in encrypted on the phone, so Reelly? reconnects by itself when it opens; if that sign-in ever ends, signing in again is one tap. With it off, the sign-in lasts until Reelly? closes. Details you remembered in an earlier version still sign in with one tap; turn on **Stay signed in** once to stop signing in every time. See [Microsoft storage setup](#microsoft-storage-setup) below.
- **Container SAS alternative:** the browser and Android app also accept a container SAS generated in Azure with Read, Create and Write permissions, plus List if you want to [browse your cloud files](#browse-your-cloud-files). Use a short-lived URL for one container, never an account key. In a browser, the bearer SAS stays only in the current page's memory and is gone after a reload or tab close; it is never written to web storage. Android can keep it for the current app session or, by explicit choice, on that device. The SAS is excluded from backups. **Disconnect** removes the Microsoft sign-in from Reelly?, including one kept on the phone, or clears the SAS from memory/storage, without signing your browser out of Microsoft.
- **Connection setup in backups:** non-secret direct Microsoft and shared-library setup can move between installs. A shared server still needs explicit trust before a token is sent; Microsoft sign-in tokens and ordinary Azure SAS credentials are never included in normal backups. The old-origin export script can explicitly include a saved SAS if requested, and restoring that file still asks before importing it.
- **Save a backup** (**Download a backup** in a browser) writes one `.rfbackup` file with your projects and folders, the videos, photos and audio they use, your saved clips and your settings. The sheet shows how big it will be first, and with all your footage in it, it can be large. Turn off **Include videos, photos and clips** for a small file that has only your project layouts and settings.
- **Automatic backups** can run every 1, 3, 7, 14 or 30 days. Turn them on in the backup sheet, then choose **Documents on this device** in the Android app or a connected direct **Azure storage** account. They are off by default and always include all projects, settings, media and library assets. Automatic device backups go to a package-scoped folder below `Documents/ReelForge/Backups`; cloud backups rotate through three fixed slots in the container's `backups/automatic` folder. Android keeps the latest three marked automatic archives and never removes a manual or foreign backup. Before a new write it also reclaims only its own marked `.writing` files that have been inactive for at least an hour; recent temporary writes do not count as completed backups and are left alone. A due backup starts the next time Reelly? is open and the destination is available, rather than relying on an Android background alarm. Keep the app open until it finishes. The schedule is device-local and is not transferred by a portable backup.
- A cloud schedule is approved for the Azure account and container shown in the backup sheet; changing the destination pauses uploads until you approve it. If an automatic attempt is missing referenced files, no archive is saved or uploaded, the sheet keeps a persistent warning, and the schedule retries without recording a successful full backup.
- **Upload a backup** writes that file directly to the connected Azure container in bounded pieces and shows progress. You can also choose **Upload files** in **Storage account** to send other finished files. Manual uploads wait for that action; automatic uploads happen only after you enable a cloud schedule in the backup sheet. The screen stays on while an upload runs. If the connection drops, for example when the phone changes networks, the upload waits until Reelly? is back on screen and online, then continues from the piece that failed. If a file still can't be sent, **Storage account** offers to upload just the files that didn't finish.
- In the Android app the file is saved to `Documents/ReelForge`. Tap **Share a copy** to send it to Google Drive, email or anywhere else, and keep a copy off the phone: a backup that lives only on the phone is lost along with it. Sharing makes a temporary copy first, so it needs that much free space again, and the app deletes old temporary copies the next time you share.
- The Android app refreshes a package-owned recovery directory below `Documents/ReelForge/Library` after project, clip or media changes. Stable and Experimental use separate package paths, so Android scoped storage and concurrent writers cannot make the builds replace each other's snapshot. The same package reads its own directory after an in-place APK update. Versioned deletions prevent an old snapshot from resurrecting removed work, and the previous single `ReelForge-library.rfbackup` is migrated automatically. Android doesn't let an install open another install's files on its own, so to bring back projects from Stable or Experimental, an older ReelForge or Reelly?, or the same app before a reinstall, tap **Recover from the ReelForge folder** and choose **Documents → ReelForge**. Reelly? reads every recovery copy in that folder through Android's folder picker and adds what's missing; it never replaces or deletes anything already in the app, and it lists any backup files it finds so you can restore them too. Home offers the same recovery when its library is empty or the recovery copy can't be opened. Uninstalling keeps Documents/ReelForge, but losing or resetting the phone doesn't, so keep a separate off-device backup too.
- **Restore from a backup** shows what is in the file before it changes anything. A restore only adds: nothing already in the app is deleted, a project is replaced only when the backup's copy is newer, and a setting is filled in only when it is missing. Restoring the same file again changes nothing.
- After an update, the Android app asks **Back up now** if it holds projects or clips and you haven't made a backup in the last 7 days.

A backup isn't encrypted, so anyone who can open a downloaded or uploaded copy can open your projects. Use a private Azure container and keep the SAS URL protected.

### Microsoft storage setup

Use an existing Microsoft Entra app registration in your storage account's tenant:

1. Under **Authentication → Add a platform → Mobile and desktop applications**, add `io.github.monicariverawork.reelforge://oauth2redirect` for Reelly? and `io.github.monicariverawork.reelforge.experimental://oauth2redirect` for Experimental. These are native public-client redirects, not Web or SPA redirects; no client secret is needed.
2. Under **API permissions**, add **Azure Storage → Delegated permissions → user_impersonation**. Grant consent if tenant policy requires it. Sign-in uses authorization code with S256 PKCE through Android's browser, via AppAuth; tokens never cross into the WebView. A refresh token is written to disk only with **Stay signed in**, encrypted with an AES key that the Android Keystore holds, in app-private storage that device backups skip.
3. Assign **Storage Blob Data Contributor** to the signed-in user or their group at the container or account scope. Ordinary **Contributor** and roles assigned only to the service principal do not authorize delegated user access. New role assignments can take time to propagate.
4. Enter the registration's application (client) ID and an existing `https://account.blob.core.windows.net/container` URL in Reelly?. Reelly? reads the directory (tenant) ID from the storage account, which names it when asked without credentials; enter it under **Directory (tenant) ID** only if that fails. The app verifies access before connecting. Manual uploads remain explicit actions, and automatic cloud backups use the same connection only after a schedule is enabled.

If Azure refuses the connection, Reelly? shows Azure's reason, such as a missing role, a storage firewall that blocks your network, a container that doesn't exist, or an account with Shared Key access turned off, which refuses SAS URLs signed with an account key.

Microsoft sign-in currently supports the Android app and Azure public cloud. Browser users can still use the SAS option with Azure Blob service CORS configured. Disconnecting clears Reelly?'s Microsoft tokens, including a kept sign-in, but not the browser's Microsoft cookies; the next sign-in offers account selection. Remembered connection details are not credentials and are excluded from backups, as are all cloud credentials.

## Privacy

Projects, clips and media start in this browser's or app's local storage. Android also keeps the package-owned recovery copy described above below `Documents/ReelForge/Library`. Saving or downloading creates another local copy; files are sent to an external service only when you explicitly share one, upload through a connected Azure container, or enable an automatic cloud backup schedule. The camera records and applies its effects on the device, and your cloud files are listed or downloaded only while you have Cloud files open and choose to. The automatic cutout and caption models may download their weights, but neither processing feature receives or sends your media. Clearing site data, uninstalling the app or losing the phone can delete local data, so save finished videos to your camera roll and [make a backup](#back-up-and-restore) outside the device.

## Browser support

Reelly? needs WebCodecs and WebGL2: iOS 17 or later (Safari), or a recent Chrome on Android. Desktop Chrome, Edge and Safari work too.

## Download stats

Reelly? counts how often the Android app is downloaded from the [Latest Android app release](https://github.com/ghuumi/reelforge/releases/tag/android-latest).

- **Total and daily:** the **Download stats** workflow (`.github/workflows/download-stats.yml`) runs every day just after midnight UTC, or whenever you start it from the Actions tab. It saves the running numbers on the [`download-stats` branch](https://github.com/ghuumi/reelforge/tree/download-stats), whose README shows the total, yesterday, the last 7 and 30 days, a table of each day and a week-by-week history.
- **Weekly report:** every Monday it opens a **Weekly downloads** issue for the week that just ended (Monday to Sunday): the week's total, each day's downloads, the best day, the average, the all-time total, and how the week compares with the one before. The issue is labeled `download-report` and assigned to the repository owner. Close it once you've read it, because deleting it makes the workflow post it again.
- **On your computer:** `npm run downloads` prints the same numbers in the terminal and ends with the last finished week. Add `-- --days 30` for a longer daily list (1 to 90 days).

Good to know:

- Counting starts once this is merged to `main`, because GitHub runs scheduled workflows only from the default branch. Downloads of builds that were already replaced can't be recovered, so the total starts from what the current release has, and the first weekly report covers part of a week.
- GitHub counts each release file, and `android.yml` replaces the release on every build, which would reset that count. So before it replaces the release, the workflow writes the running total into the new release's notes as a hidden `rf-banked-downloads` comment. Leave that comment in place if you edit the notes.
- Days run from midnight to midnight UTC. The numbers come from GitHub's own download counter, so they count downloads, not people, and your own downloads are included. The counter can run several minutes behind, so a download near midnight may show up in the next day, and GitHub may not count every repeat download from the same device. A download that finishes in the few seconds while a release is being replaced may be missed.
- GitHub pauses scheduled workflows in a public repository after 60 days without activity. If the daily numbers stop, enable the workflow again from the Actions tab.

## Experimental features

Features that are still being tried live in the **Experimental features** section, [`src/experimental`](src/experimental). Only a separate Android app, **Reelly? Experimental**, contains them. The website and the public `ReelForge.apk` don't: their builds stop if any experimental code would end up in them. Every feature in the section is built from this repository. The Experimental AssetAndy can clip local files, screen recordings, camera snippets and cloud imports, while the Based Edition saves complete screen recordings only.

- **Get the app:** sign in to your website's admin section and tap **Download** under **Reelly? experimental**. It installs next to Reelly? with its own active IndexedDB and package-owned recovery directory. Transfer projects between the apps with a saved, shared or cloud backup; Android does not grant their `Directory.Documents` snapshots automatic cross-package access. Each new build keeps the established Experimental package so it installs over the one before it.
- **See what's in it:** tap the flask at the top of its home screen.
- **Try it on your computer:** run `npm run dev:experimental`.
- **Add a feature:** see [`src/experimental/README.md`](src/experimental/README.md).

`.github/workflows/experimental.yml` builds an **unsigned** app on every push to `main`. Its protected `sign-and-upload` job in the `experimental` environment receives a short-lived artifact, checks its commit/version/checksum and package, signs it with the same permanent key as Reelly?, verifies the resulting certificate, and only then uploads it. The untrusted build job has no signing secrets or Azure token permission. A signed Experimental APK never goes into a GitHub release or artifact; only the unsigned build artifact exists publicly for one day. The signed APK goes to the private Azure Storage container that the website's deployment creates. Each run keeps versioned APK and JSON blobs named after the app version (for example, `ReelForge-Experimental-1.42-experimental.apk`) and also refreshes the fixed `ReelForge-Experimental.apk` and `ReelForge-Experimental.json` names used as the website's latest aliases. Azure accepts its federated credential only from the protected `experimental` environment, scoped to that container.

To set it up, once:

1. Deploy your website. Its deployment run summary lists three values under **Reelly? Experimental uploader settings**.
2. Here, in **Settings → Environments**, create `experimental` and `android-release`. Restrict both to `main` under **Deployment branches and tags**, and require a reviewer approved to inspect and accept the run's unsigned artifact before signing. Keep the signing secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` as environment secrets on `android-release` and `experimental`, not as repository secrets. Add the three website deployment values to `experimental` as `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_STORAGE_ACCOUNT`. Keep the environment approval and `main` branch-protection rules in force; branch PRs and forks receive no signing or Azure authority.
3. Run **Experimental Android app** from the Actions tab, or push to `main`.

Until step 2 is done, the build job produces its short-lived unsigned artifact but no protected signing or upload can complete.

The same settings also send the regular Reelly? app there: on `main`, `.github/workflows/android.yml` uploads `ReelForge.apk` to the same container through the `experimental` environment, as versioned `ReelForge-1.42.apk` and `ReelForge-1.42.json` blobs plus the fixed `ReelForge.apk` and `ReelForge.json` latest aliases. The public release is unchanged.

## Development

For the internal data flow, media pipeline, method contracts and build/release
architecture, see the [technical documentation](docs/README.md).

```sh
npm install
npm run dev      # dev server, reachable from your phone on the same Wi-Fi
npm run dev:experimental # the same, with the Experimental features section (see Experimental features)
npm test         # unit tests
npm run build    # type-check and production build into dist/
npm run downloads        # download numbers for the Android app (see Download stats)
node scripts/icons.mjs   # regenerate the app icons in public/
```

Pushing to `main` deploys to GitHub Pages through `.github/workflows/deploy.yml`.

The old address, `https://ghuumiruma.github.io`, is a separate Pages site in `GhuumiRuma/ghuumiruma.github.io` (an organization that holds the account's former name, so nobody else can serve pages on the origin that still holds old browser data). It only hosts the move page. After changing `src/lib/legacy/legacyExport.js` or `legacyMovePage.js`, run `npm run build:legacy-site` and commit the contents of `dist-legacy-site/` to that repository's `main` branch. Everything is inlined, and the page's CSP allows only those exact scripts. Don't create a `reelforge` repository in that organization: it would replace GitHub's `GhuumiRuma/reelforge` → `ghuumi/reelforge` redirect.

### Android app

The Android app wraps the same web app with [Capacitor](https://capacitorjs.com). Native networking lets it reach YouTube search and details, which browsers block.

```sh
npm run build:android    # build the web app for the app and copy it into android/
npm run build:android:experimental   # the same for Reelly? Experimental (then build its APK with ./gradlew assembleExperimental)
npx cap open android     # open in Android Studio to run it on a phone or emulator
```

For a private Based Edition that packages the Experimental Android application ID while intentionally keeping the normal production feature set, run:

```sh
REELFORGE_ANDROID_EDITION=experimental npm run build:android
```

`REELFORGE_ANDROID_EDITION` accepts only `stable` (the default) or `experimental`. It selects package-scoped recovery/backup ownership only; it does not enable Vite's Experimental feature section. The private release must still use `assembleExperimental` to make the Android package ID match this web identity.

`.github/workflows/android.yml` runs tests and builds an unsigned APK on every push. Branch runs retain only that unsigned one-day artifact. On `main`, the protected `android-release` job receives it, verifies its commit/version/checksum/package, signs and verifies it, and replaces **android-latest**. A separate protected storage job reverifies the signed artifact before Azure upload. Neither protected job checks out or runs repository code, npm or Gradle.

Android installs a new APK over an installed app only when both are signed with the same certificate. Otherwise it reports a package conflict, and the only way forward is to uninstall, which deletes the app's data. So every published build is signed with one permanent key:

- The protected environment secrets `ANDROID_KEYSTORE_BASE64` (a base64-encoded keystore), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` hold it. Do not place them at repository scope.
- `EXPECTED_CERT_SHA256` in `android.yml` is the fingerprint of the certificate that phones already have. The protected signing job reads the certificate from the finished APK and fails if the secrets give a different one.
- Keep a copy of the keystore and its passwords somewhere private, outside the repository (`.gitignore` already skips `*.jks`, `*.keystore` and `*.p12`). If the key is lost, the app can't be updated in place again.
- To move to a new key on purpose, change the secrets and `EXPECTED_CERT_SHA256` together. Everyone who has the app will then have to uninstall once, so tell them to make a backup first.
- A fork has no protected environment authority and gets only the unsigned build artifact.
- Each build's version code is its workflow run number plus the workflow's `VERSION_CODE_OFFSET` (0 by default). Android refuses a lower version code as a downgrade, and run numbers restart if a workflow file is renamed or recreated, so `android.yml` won't replace a release with a lower build number (or one whose title has lost its `(build N)`), its storage upload rechecks that release (so a re-run can't overwrite a newer build), and `experimental.yml` won't upload one. If that happens, raise `VERSION_CODE_OFFSET` in that workflow; the APK, release title and notes, and the storage details all use the offset version code.
- The release notes list the APK's SHA-256 and its signing certificate's SHA-256. To check a download by hand, compare `sha256sum ReelForge.apk` (or `Get-FileHash ReelForge.apk` on Windows) with the first, and `apksigner verify --print-certs ReelForge.apk` with the second.
- `capacitor.config.ts` pins the app's origin to `https://localhost`. The browser engine files a page's storage under its origin, so a different one would hide everyone's projects after an update. The manifest sets `hasFragileUserData`, so Android 10 and later asks whether to keep the app's data when someone uninstalls it.

The GitHub Pages app still shares `ghuumi.github.io` with other Pages paths. Its active page memory and ordinary same-origin browser data remain visible to JavaScript running on that origin, so the application-level bearer-SAS change cannot replace origin isolation. Moving Reelly? to a dedicated host/origin is the remaining deployment change required to isolate its projects and any active in-memory SAS from a compromised sibling Pages site.

### Hosting Reelly? in another app

A desktop app that shows Reelly? in a web view can give it the same reach as the Android app. Before Reelly? starts, the host calls `registerHostNetwork()` from `src/lib/platform/hostNetwork.ts` with an object whose `request()` makes an HTTP request for the page, skipping browser CORS rules and sending headers like User-Agent and Referer, and returns the status, headers and a stream of the body. YouTube search then switches on, as it does in the Android app. The host keeps cookies between requests and decides which addresses a page may reach. Without a host, nothing changes. Stream Studio's editor window does this.

Built with React, TypeScript, Vite, [Mediabunny](https://mediabunny.dev) (WebCodecs), WebGL2 and [Transformers.js](https://huggingface.co/docs/transformers.js) (Whisper).

## License

Reelly? is **source-available**, not open source. The [Reelly? License](LICENSE) lets you use, copy, modify and share it, with these limits:

- **Don't sell it.** You can't sell Reelly?, or a product or service built on it, including hosting or support for a fee. Making and publishing videos with it is fine, even if you earn money from them.
- **Don't use it to promote, encourage or carry out discrimination, harassment or violence** against people because of a protected characteristic, including gender identity and being transgender or nonbinary. Reporting on or criticizing discrimination is fine.
- **Pass it on.** If you share Reelly?, keep the license and its notices with it, so the same terms reach everyone who gets a copy.
- **Names.** The license doesn't cover the Reelly? name, logo or icons, except to say where the software came from.

If this summary and the [LICENSE](LICENSE) differ, the LICENSE wins. The fonts, speech models and code libraries Reelly? uses keep their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
