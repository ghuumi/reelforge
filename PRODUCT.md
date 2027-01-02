# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

A content creator who edits their own videos on their phone (iPhone and Android), often one-handed and on the go. They shoot, cut, caption, score and publish without a computer. Their current editor is InShot, so its mental model (preview on top, a centered playhead over a scrolling clip timeline, a horizontal strip of tools that changes when a clip is selected, settings in bottom panels, Save in the top-right corner) is the baseline expectation.

## Product Purpose

Reelly? is a complete video editor for creators that installs from the browser onto the home screen. It covers the full job: import clips, photos and audio, or record vertical takes in the app with live looks, a green screen and stickers; trim, split, reorder and speed-ramp; layer text, stickers, overlays and picture-in-picture; add music, voiceover and sound effects; generate word-timed captions automatically; apply transitions, filters, color adjustment, crop, masks, green screen and automatic subject cutouts; then export an MP4 ready for TikTok, Reels, Shorts or YouTube. Success means a creator can finish and post a video without reaching for another app.

## Positioning

Everything required to edit stays on the phone: speech-to-text captions, rendering and encoding all run on-device. No account or subscription is required, no upload happens automatically, and the app adds no watermark of its own. Creators can optionally add a custom image watermark to an individual project. Media leaves the device through an OS share destination or an explicit upload to a storage account the creator connects. The same account can be browsed and downloaded from, only when the creator opens it.

## Operating Context

- Portrait phone, thumbs, short sessions in between other things; projects are reopened many times.
- Vertical 9:16 is the main output; 16:9 and 1:1 are also supported.
- Finished videos go out through the phone's share sheet or are saved to the device.
- Installed via Add to Home Screen (iOS Safari) or Install app (Android Chrome); works offline after the first visit. Captions download a speech model once (about 65 MB) on first use.
- Automatic cutouts download a portrait-matting model once on first use. The model runs locally and only its weights are downloaded; the creator's media is never uploaded.

## Capabilities and Constraints

- Built as a PWA (React, WebCodecs via Mediabunny, WebGL2 compositing), hosted on GitHub Pages at `/reelforge/`.
- Projects and media use the device's IndexedDB. Android additionally maintains a package-owned directory below `Documents/ReelForge/Library`: an atomic manifest, conflict heads and SHA-256-checked binary chunks no larger than 3 MiB. Record versions and tombstones prevent an old snapshot from resurrecting deletions, while the prior monolithic `ReelForge-library.rfbackup` migrates through bounded byte ranges. Stable and Experimental keep separate recovery snapshots under Android scoped storage and transfer data through explicit backups. Fixed package IDs and the `https://localhost` origin preserve active IndexedDB data during each app's normal in-place updates.
- Settings starts with the same setup code and Microsoft owner sign-in as StreamStudio's shared cloud library. Shared Microsoft sign-in currently requires Android; the browser honestly offers direct Azure SAS instead. Explicit video uploads and finished-video uploads enter the shared catalog as Reels. Direct Azure Microsoft/container SAS connections remain available for old folders and cloud backups. On Android, a saved SAS survives switching to the shared library; in the browser, it remains only in the current page's memory. A direct Microsoft setup remains saved for reconnecting when Android's single native token slot changes. Tokens stay native (optionally Keystore-encrypted when Stay signed in is selected), never in web storage or ordinary backups. Only public setup details are durably remembered; browser SAS credentials are not; no media uploads automatically.
- Cloud files (`#/cloud`) browses the same shared catalog as StreamStudio, grouped into Reels, recordings, clips, audio, images, exports and files, or browses the legacy direct container. Existing `reelforge/uploads/**` objects stay in place and appear read-only in the shared catalog, with explicit download/start-project access. Listing, previews and downloads happen only after the creator opens it and asks; a direct SAS URL needs List (`sp` containing `l`) to browse. Android saves to `Documents/ReelForge/Cloud` and never replaces an earlier download.
- The camera (`#/camera`) records 720×1280 vertical takes. It starts from the widest framing, resets a supported lens to its minimum zoom, lets creators pinch an empty part of the picture to zoom, and exposes supported focus, exposure, white-balance and lens controls from **Options**. Live looks, physical or automatic green screen, stickers, text and frames are baked into each take; automatic green screen starts on a replaceable light/dark-green checker. Every take becomes a clip in a new editable project. The camera needs camera and microphone permission on HTTPS or localhost, uploads nothing, and the cutout reuses the on-device portrait-matting model. It ships in the public site and APK; new effects come from `registerEffect` in `src/engine/camera/effects/effects.ts`.
- Features still being tried live in the Experimental features section (`src/experimental/`). Only the separate Reelly? Experimental Android app contains them, and only the owner downloads it, from the admin section of the owner's website. The public website and APK never include them: their builds stop if experimental code would end up in them.
- iOS Safari limits: no background export, memory ceilings on long or 4K exports, and some codecs depend on OS version.
- Appearance reaches the app's own screens only. The app icon, the Android launcher and splash screen, the installed web app's frame and splash color (the PWA manifest) and the Android WebView's background before the page loads stay dark (`#0b0b0f`), and the Android status and navigation bar icons follow Light or Dark but not the Style or Accent. The iOS standalone status-bar strip and the Android bars have not been tested on a real device.
- Terminology follows creator editors: clip, split, trim, speed, volume, canvas, overlay, captions, transitions, keyframes, export.

## Brand Commitments

- Name: Reelly? (confirmed).
- Free, private, no forced watermark; creators can opt in to their own image branding.
- Visual direction (user choice): the category standard, played straight. A dark InShot/CapCut-style mobile editor with one bright accent, pink by default, held to the craft level of InShot and CapCut. Do not swap it for a novel visual world without asking.
- Themes (user choice): dark is the signature look and a light theme sits beside it, with the same layout and, by default, the same pink accent. The app follows the system setting unless the creator picks Light or Dark under Settings > Appearance on the home screen. Keep both themes at the same craft level, and give any new color a token for each.
- Appearance options (user choice): under Settings > Appearance on the home screen the creator can also set the Style (Standard, Pure, Warm, Slate, High contrast), the Accent (15 swatches or a custom color) and the Corners (Sharp, Standard, Round), with a live preview and Reset to default. The defaults are System, Standard, pink and Standard corners: with nothing chosen the app looks as it always has and stores nothing. The layout never changes with these options, and every Style and accent is held to the same craft level in both themes.
- Appearance safety: text stays readable under every option. Built-in options keep text, dim text and accent text at 4.5:1 or better on the surfaces they sit on, and a custom accent is always adjusted (hue kept, lightness moved) instead of applied raw. Errors and destructive actions stay red whatever the accent, and anything drawn over video stays legible under every Style. When adding UI, give any new color a token for each theme and Style, and write any corner radius of 5px or more as `calc(Npx * var(--rs))` so Corners can scale it.

## Evidence on Hand

No testimonials, user counts, benchmarks or press exist. Do not fabricate any.

## Product Principles

1. The video is the hero: chrome stays out of the preview and never hides the frame being edited.
2. Every edit is one thumb away and always undoable; nothing is destructive.
3. Familiar before novel: match InShot-style gestures and placement unless a change is clearly better.
4. Honest about the device: show progress, size estimates and limits plainly instead of failing silently.
5. Private by construction: no feature may require uploading the creator's media. Any optional external storage connection must remain explicit, show destination and progress, and support a local-only workflow without it.

## Accessibility & Inclusion

- Touch targets of at least 44 px; controls reachable in the bottom half of the screen.
- Respect reduced-motion settings and keep text legible in bright outdoor light.
