# ⚡ IMAGEX v6.6.3

![Version](https://img.shields.io/badge/version-v6.6.3-6366f1?style=for-the-badge) ![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20iOS%20%26%20Android%20LAN-0ea5e9?style=for-the-badge) ![Installer](https://img.shields.io/badge/installer-Windows-10b981?style=for-the-badge)

**Your entire media world, unified in one lightning-fast, local-first app.** **IMAGEX v6.6.3** builds on **6.6.2** with the **multi-lane backend runtime & dual-loop watchdog (`INV-031`)** (eliminating the 16s Safe Mode unlock freeze and adding strict `22s`/`28s` stream-quality deadlines with `[STREAM-ERR]` diagnostics), **per-device In-App Notification Overlay Privacy** (`Full` / `Discreet` / `Off`) with subtle bell arrival cues and music-aware alert sound controls, **clickable Music Hub artist credits** with an adaptive multi-artist picker sheet, and atomic Service Worker cache `v68` — 100% private, ad-free, and with zero subscriptions.

🌐 **[Website & Official Installer](https://profilehub-app.github.io/imagex/)** • 📦 **[Download IMAGEX (Latest Release)](https://github.com/profilehub-app/imagex/releases/latest)** • 💬 **[Discord Community](https://discord.gg/mJdcBcpsd2)** • ☕ **[Support on Ko-fi](https://ko-fi.com/imagexapp)**

**v6.6.3 (Multi-lane backend runtime & dual-loop watchdog `INV-031`, Copy-on-Write album snapshots, strict `22s`/`28s` stream diagnostics, per-device In-App Notification Overlay Privacy, clickable Music Hub artist credits & adaptive multi-artist picker, SW `v68`):** [English / Português release notes](docs/release-notes-v6.6.3.md).

**v6.6.2 (Save Queue as Playlist & Play Related in Music Hub, bounded offline cover LRU cache, external cover proxy & iOS lockscreen offline covers with Wi-Fi ON, adaptive mobile-first platform detection `INV-029`, source-mode telemetry disabled by default & SW `v64`):** [English / Português release notes](docs/release-notes-v6.6.2.md).

**v6.6.1 (Hardened Video Gallery Safe Mode with proxy URL unwrapping & Unattributed/Review filter, calmer 30-minute notification cadence & unified host quotas, non-blocking packaged Windows startup & SW `v60`):** [English / Português release notes](docs/release-notes-v6.6.1.md).

**v6.6.0 (Offline Engine v5 with chunked 4 MiB OPFS videos, full offline Watch details & comments, incremental Photo Albums with live per-card badges, Notification Engine v2.0 with exact timezone-safe dates & cross-source deduplication, Music Hub per-track verification isolation, optional local playback session & FIFO queue, hardened Safe Mode & unified app data paths):** [English / Português release notes](docs/release-notes-v6.6.0.md).

**v6.5.0 (Rebuilt standalone Android APK with embedded offline UI & QR setup, iPhone full offline parity & cache progress bar, unified offline Video/Album sync & Safe Mode, Music Hub global discovery & offline playback, 120Hz gestures, unified Activity Center `Alt+N`, in-game overlay stabilization & anonymous per-platform usage counts):** [English / Português release notes](docs/release-notes-v6.5.0.md).

**v6.4.0 (Unified 1810px desktop layout & 0px vertical ruler, Interactive WebGL Ambient Mesh & 3D Frosted Glass, In-Game Notification Overlay hotkey, Pinterest full integration, Gallery folder categories, Music Hub Library Rail upgrade & polished Markdown release notes):** [Português / English release notes](docs/release-notes-v6.4.0.md).

**v6.3.4 (Music Hub auto-reconnect, previous-track cache & next-track prefetch, iOS Safari HLS failover, deleted-source detection & Windows silent autostart):** [Português / English release notes](docs/release-notes-v6.3.4.md).

**v6.3.3 (iOS Safari HLS playback fix, adaptive streaming fast-path, watch-page comments/related recovery & session RAM buffer cache):** [Português / English release notes](docs/release-notes-v6.3.3.md).

**v6.3.2 (iOS video decode recovery & faster video startup):** [Português / English release notes](docs/release-notes-v6.3.2.md).

**v6.3.1 (iOS Music Hub duration fix & adaptive HLS video playback):** [Português / English release notes](docs/release-notes-v6.3.1.md).

**v6.3.0 (Music Hub instant covers, zero-reload navigation & pure discovery):** [Português / English release notes](docs/release-notes-v6.3.0.md).

**v6.2.4 (Music Hub offline library, Timeline and remote access):** [Português / English release notes](docs/release-notes-v6.2.4.md).

**v6.2.0 (Timeline update):** [Português / English release notes](docs/release-notes-v6.2.0.md).

---

## Highlights in v6.6.3

| Pillar | What ships in v6.6.3 |
| :--- | :--- |
| **⚡ Multi-Lane Runtime & Watchdog (`INV-031`)** | 4 isolated executor pools (`video`/`music`/`watch`/`disk_io`), dedicated background event loop for notifications, cross-loop FIFO `HostPriorityGate`, Copy-on-Write album snapshots (zero 16s Safe Mode unlock freeze), strict `22s`/`28s` stream deadlines with `[STREAM-ERR]` diagnostics, and dual-loop `EventLoopWatchdog` with rotating `imagex_crash.log`. |
| **🔔 In-App Notification Overlay Privacy** | Per-device `Full` / `Discreet` / `Off` overlay modes with `Sensitive` vs `All` redaction scope across `NotificationToastStack` and `MiniTaskDock`, subtle theme-colored bell arrival ring, music-aware sound (`Normal`/`Soft`/`Mute`), live preview + Test Alert, and Timeline Top Bar bell indicator. |
| **🎤 Clickable Music Hub Artist Credits** | Direct artist navigation across Now Playing, Queue, Dock, Lyrics, Context Panel, Track List, and Menu — inline links on desktop and a touch-friendly `MusicArtistPickerSheet` (`>= 48px` rows) on mobile — plus stricter backend artist disambiguation and comma-separated credit splitting. |
| **🪟 Windows, Android APK & iPhone Parity** | Per-user Inno Setup 6 installer (`IMAGEX-Setup-6.6.3.exe`), standalone signed Android APK (`IMAGEX-Android-6.6.3.apk`), iPhone offline parity with lockscreen covers & HEVC `hvc1` / H.264 HLS, atomic Service Worker `v68`, and 120Hz *Híbrida Viva* gestures. |
| **🔒 Safe Mode & Local-First Privacy** | Source-mode telemetry disabled by default, instant `<30ms` NSFW/SFW overrides, proxy URL unwrapping, **Unattributed / Review** filter in Videos, zero accounts, and optional anonymous per-platform daily counts. |

---

## Music Hub in action (Desktop & Mobile)

[![IMAGEX v6.6.3 Music Hub on Desktop](website/assets/music-hub-desktop.webp)](website/assets/music-hub-desktop.webp)

<p align="center">
  <a href="website/assets/music-hub-mobile.webp">
    <img src="website/assets/music-hub-mobile.webp" alt="IMAGEX v6.6.3 Music Hub on Mobile" width="300" />
  </a>
</p>

## Timeline in action (Desktop & Mobile)

[![IMAGEX v6.6.3 Timeline on Desktop](website/assets/timeline-desktop.webp)](website/assets/timeline-desktop.webp)

<p align="center">
  <a href="website/assets/timeline-mobile.webp">
    <img src="website/assets/timeline-mobile.webp" alt="IMAGEX v6.6.3 Timeline on Mobile" width="300" />
  </a>
</p>

Real captures of **IMAGEX v6.6.3** across Windows desktop and mobile viewports (populated with fictional demo data) featuring the Music Hub discovery shelves, unified Timeline rail, pill top bar, and tactile *Híbrida Viva* controls.

---

## Quick Install on Windows

1. Download **`IMAGEX-Setup-<version>.exe`** from **[GitHub Releases](https://github.com/profilehub-app/imagex/releases/latest)** (or from the [website](https://profilehub-app.github.io/imagex/)).
2. Run the installer — it installs cleanly per-user without Admin prompts, creates shortcuts, registers `imagex://`, and keeps your library safe across updates.
3. Want to listen or browse from your **iPhone or Android**? Keep IMAGEX open on your PC and open `http://<YOUR_PC_IP>:8100` on the same Wi-Fi network.

---

## Security & Verification (Don't Trust — Verify)

Every release binary is compiled publicly in **[GitHub Actions](https://github.com/profilehub-app/imagex/actions)** from this repository's source code — never blindly trust an executable:

1. **Verify GitHub SLSA Build Provenance (cryptographic proof from GitHub):**
   ```powershell
   gh attestation verify IMAGEX-Setup-<version>.exe -R profilehub-app/imagex
   ```
   Browse signed attestations anytime at **[github.com/profilehub-app/imagex/attestations](https://github.com/profilehub-app/imagex/attestations)**.
2. **Verify `SHA256SUMS.txt` & VirusTotal before running:**
   ```powershell
   Get-FileHash IMAGEX-Setup-6.6.3.exe -Algorithm SHA256
   ```
   Compare the output hash against `SHA256SUMS.txt` attached to the GitHub Release, or paste the hash into **[VirusTotal](https://www.virustotal.com/gui/home/search)** to inspect 70+ antivirus engines.
3. **Or run directly from auditable Python source (zero prebuilt binaries):**
   ```powershell
   python -m pip install -r requirements.txt
   python -m src.main
   ```

---

## What's new in v6.6.3

- **Multi-Lane Server Runtime & Watchdog (`INV-031`):** Adds `runtime_lanes.py` (`video=6`, `music=6`, `watch=4`, `disk_io=4` pools + dedicated `imagex-bg-loop`), cross-loop FIFO `HostPriorityGate`, Copy-on-Write album snapshots eliminating the 16s Safe Mode unlock freeze, strict `22s`/`28s` `/api/video-stream-qualities` deadlines with `qualitiesFetchClient.ts` and redacted `[STREAM-ERR]` diagnostics, and dual-loop `EventLoopWatchdog` with rotating `imagex_crash.log`.
- **In-App Notification Overlay Privacy & Subtle Bell Arrival:** Adds per-device `Full` / `Discreet` / `Off` overlay modes (`notificationPrivacy.ts`) with `Sensitive` vs `All` redaction scope across `NotificationToastStack` and `MiniTaskDock`, gentle bell arrival cue with theme-colored ring (`notificationArrival.ts`), music-aware notification sound (`Normal` / `Soft` / `Mute`), live preview + Test Alert, and Notification Bell in `TimelineTopBar.tsx`.
- **Music Hub Clickable Artist Credits & Adaptive Picker:** Adds `musicArtistLinks.ts` and `MusicArtistLinks.tsx` across Now Playing, Queue, Dock, Lyrics, Context Panel, Track List, and Menu — inline links on desktop and `MusicArtistPickerSheet` (`>= 48px` rows) on touch devices — plus exact-match backend artist disambiguation, comma-separated credit splitting, and atomic Service Worker cache `v68`. [Read the full bilingual v6.6.3 release notes (EN / PT-BR)](docs/release-notes-v6.6.3.md).

## What's new in v6.6.2

- **Music Hub — Save Queue as Playlist & Play Related:** Adds canonical `QueueEntry <-> MusicRecording` conversion (`musicQueueRecording.ts`), atomic `createPlaylistWithTracks` / `bulkImportPlaylistTracks` / `repairCorruptedRecordings` in `musicOfflineDb.ts`, legacy orphan recovery in `MusicPlaylist.tsx`, and one-tap **Play / Pause / Resume Related** controls in `MusicNowPlaying.tsx` and `MusicQueue.tsx` with offline awareness and queue priority hints.
- **Offline Music Covers, Bounded LRU Cache & iOS Lockscreen:** Adds `musicPersistentCoverCache.ts` with bounded IndexedDB LRU eviction and upgraded `MusicStorageBar.tsx`, adds `GET /api/music/metadata/external-cover` with null-cover backfill and Liked Songs cover fixes, precaches `/app-icon.png` offline (Service Worker `v64`), and ensures iOS lockscreen covers resolve offline even with Wi-Fi ON and the PC server offline.
- **Adaptive Multi-Platform Detection (`INV-029`) & Privacy:** Introduces `clientPlatform.ts` separating `clientPlatform` from `serverHost` with tailored Settings and `PcServerAdvancedSection`, removes spurious Web Push `"Blocked"` errors on Desktop App / Android APK, and disables telemetry pings by default when running from source. [Read the full bilingual v6.6.2 release notes (EN / PT-BR)](docs/release-notes-v6.6.2.md).

## What's new in v6.6.1

- **Hardened Video Gallery Safe Mode:** Unwraps internal proxy URLs (up to 4 layers) for accurate origin classification, persists `safety_origin_hint` / `custom_stream_url` / `timeline_profile_identity` metadata, enforces `nsfw_creator_folders` in `VideoService` and `DuplicateVideoScanner`, propagates explicit `videos_dir` to OS file hiding, adds the new **Unattributed / Review** filter with unified offline fallback policy (`videosViewOfflinePolicy.ts`), and unlocks visual classifier model download with clear bilingual locked-action hints.
- **Notification Engine Cadence & Quotas:** Raises the default background watch cadence from `2 min` to `30 min` (`1800s`) with consistent clamping, normalizes `www.`/`m.` prefixes in `HostQuotaGovernor`, prevents double-recording transient `502`/`503`/`504` errors, and marks deferred Atom checks cleanly.
- **Windows Packaging, Python 3.11 & Guardrails:** Disables blocking windowed traceback popups on packaged Windows builds, logs fatal startup errors, makes `--server` Tailscale reconciliation non-blocking, fixes `profile_hub_recent.py` Python 3.11 typing, bumps atomic Service Worker App Shell cache to `v60`, and strengthens source-neutrality guardrails across Markdown and commits. [Read the full bilingual v6.6.1 release notes (EN / PT-BR)](docs/release-notes-v6.6.1.md).

## What's new in v6.6.0

- **Offline Engine v5 (Videos, Watch Metadata & Photo Albums):** Chunked 4 MiB Range video downloads over a multiplexed OPFS worker with Wake Lock, quality selection, 2-phase remuxing with completeness verification, dedicated offline Watch details/avatars/comments (`OfflineCommentsPanel`) with automatic background backfill, redesigned Saved Library with per-item playlist offline save/remove and ref-counting, incremental IDB v2 Photo Albums that preserve saved items on errors and skip `404`/`410` originals with live per-card status badges, plus iOS HEVC `hvc1` and H.264 HLS prioritization.
- **Notification Engine v2.0 & Exact Dates:** Rebuilt 4-layer multi-source background alert engine (10 source archetypes, host quota governance, rich push, Safe Mode aware), restored chronological detection with main-grid isolation, cross-source target deduplication with `404`/`410` backoff, UTC-3 safe exact publication dates, CDN `Last-Modified` probing, and AJAX/JSON catalog pagination.
- **Music Hub Resilience, Optional Local Session & FIFO Queue:** Isolated per-track verification cooldowns with epoch fencing, automatic embedded official web player fallback strictly on verified challenges, optional local playback session card inside **Music Hub Preferences** (anonymous by default, loopback-only), FIFO album/playlist download queue with cover healing, global "Add to Playlist" action, and elevated scrubber hover duration tooltip.
- **Safe Mode, Unified Data Paths & Stability:** Synchronized offline SFW/NSFW selector, isolated offline restricted albums in Safe Mode, unified installed app data paths with one-time verified migration, persistent Tailscale config, restored canonical `1810px` Timeline Watch ruler, bundled SSL `certifi` fixes, and streamlined release assets (`IMAGEX-Setup-6.6.0.exe`, `IMAGEX.exe`, `IMAGEX-Android-6.6.0.apk`, OTA web bundle, `SHA256SUMS.txt`, SLSA attestations). [Read the full bilingual v6.6.0 release notes (EN / PT-BR)](docs/release-notes-v6.6.0.md).

## What's new in v6.1.0

- **MusicHub-Style Timeline Rail, Top Bar & Mobile Bottom Nav:** Separated instant Source Feed Filtering from Portal Explore Mode, unified Omni-Search into a sleek pill top bar, and added a 4-tab responsive mobile bottom bar.
- **Private Local `For You` Engine & BM25 Search:** Persistent SQLite personalization using likes, favorites, Watch dwell time, and *"Not interested"* controls — paired with relevance-ranked multi-source search and authentic creator attribution.
- **Fresh-First Skeletons & Pinned Viewport:** Shows crisp skeleton placeholders while fetching latest updates first (throttled safely for 100+ sources), stages background arrivals behind a top pill, and pins scroll at `0px`.
- **Cross-View Safe Mode & "Híbrida Viva" Tactile Motion:** Trigger Safe Mode anywhere for immediate RAM cleanup and live reload-free restoration, paired with 3D stationary-hitbox reaction buttons, *Harpa Doce* audio cues, and natural mobile swipe gestures. [Read the bilingual v6.1.0 release notes](docs/release-notes-v6.1.0.md).

## What's new in v6.0.2

- **Music Hub motion:** Híbrida Viva motion refinements for playback and music actions across desktop and mobile views.
- **Release checks:** GitHub Actions adds VirusTotal hash lookup results to the build summary.
- [Read the bilingual release notes](docs/release-notes-v6.0.2.md).

## What's new in v6.0.1

- **Auto-Update Relaunch & Faster Startup Check:** Silent installer updates (`IMAGEX-Setup-6.0.1.exe`) now reopen IMAGEX automatically when finished, and startup update discovery runs `2.5s` after boot with a 2-minute no-update cache.
- **Automated CI Releases & 1-Click Security Verification:** Every tag release now attaches the Inno Setup installer, `SHA256SUMS.txt`, SLSA Build Provenance Attestations, and 1-click VirusTotal links automatically.
- **Playback, Profile Hub & Music Hub Fixes:** Improved video playback diagnostics and universal player recovery, hardened Profile Hub workers/manifests/video portals, and refined Music Hub LAN/export context. [Read the bilingual v6.0.1 release notes](docs/release-notes-v6.0.1.md).

## What's new in v6.0.0

- **Complete Music Hub (Phases 1–14):** Live audio & RSS Podcast discovery, full public & local playlist import (`>100` tracks), background delta auto-sync, Dual-Deck audio engine (crossfade, gapless, LUFS, EQ), synced lyrics, IMAGEX Connect LAN remote/handoff, collaborative playlists & Jam sessions, and offline iPhone persistence.
- **Native Windows Installer & Desktop Identity:** Switched from ephemeral single-file unpacking to `onedir` + `IMAGEX-Setup-6.0.1.exe`, separated binaries from `%LocalAppData%\IMAGEX` user data, added `AppUserModelID`, PE version metadata, `imagex://` protocol launch, and silent installer auto-updates.
- **Timeline & iOS Polish:** Full iOS notch/home-indicator safe areas, preserved originals for offline gallery uploads, and direct profile/link source integration.
- **Anonymous Usage Count (Privacy-First):** Optional anonymous install/update/daily count via PostHog (`app_installed`, `app_updated`, `app_active`) with zero personal data or IP storage.

[Read the full bilingual v6.0.0 release notes (EN / PT-BR)](docs/release-notes-v6.0.0.md).

---

## What's new in v5.10.6

- **Profile Hub:** Open profile and directory links without typing `https://`. Profile scans follow catalog pages and keep previously loaded items when a page fails.
- **Batch review:** Clear one profile or the whole selection, and track confirmed batches while preparing another one.
- **Media saves:** Fixed rejected saves in small libraries with large metadata records and incomplete downloads being marked complete. [Read the bilingual release notes](docs/release-notes-v5.10.6.md).

## What's new in v5.10.5

- **Windows:** Bundled FFprobe for video metadata without a separate install.
- **Mobile:** Fixed horizontal overflow in the video library. [Read the bilingual release notes](docs/release-notes-v5.10.5.md).

## What's new in v5.10.3

- **Timeline playback:** play supported progressive video even when its resolution is unavailable, with stream renewal for expired links.
- **Clean installations:** add a source by URL, with consistent connector preparation for executable builds.
- **Safe Mode:** restore detection of age markers in the basic filter. [Read the release notes in English and Portuguese](docs/release-notes-v5.10.3.md).

## What's new in v5.10.2

- **Windows Background & System Tray Mode:** Keep IMAGEX running quietly in the Windows tray when closing the window, wake an already running instance cleanly, enable optional silent Windows startup, and receive native Windows desktop notifications.
- **Packaged Visual Scanner Runtime & CI Checks:** Bundled `numpy`, `onnxruntime`, and `PIL.Image` into the Windows executable and added automated CI checks for packaged visual scanner availability.
- **Safe Mode & Source-Agnostic Reconciliation:** Restored generic, source-agnostic Safe Mode signal inspection, URL-level safety gating, and extension session cache isolation across all timeline and search flows.
- **Mobile Tunnel & Community Defaults:** Added the cross-launcher Python Cloudflare Tunnel helper (`scripts/start_mobile_tunnel.py`) and built-in community/support defaults. [Read the v5.10.2 release notes in English and Portuguese](docs/release-notes-v5.10.2.md).

## What's new in v5.10.1

- **Windows startup & large-library responsiveness:** Fixed headless Windows launch failures after auto-updating, scoped Timeline saved-status matching to requested items, and pinned connector bundle lookups while rebuilding Safe Mode allowlists.
- **Safe Mode / NSFW filter overhaul:** Added Unicode/CamelCase/multilingual heuristic normalization, dedicated-folder ($\ge 1$ NSFW) inheritance for unattributed local media, and ingest-time provenance learning.
- **Optional Advanced Safe Mode tools (default OFF):** Added strict hiding for unattributed local/cloud files, an optional on-demand local ONNX visual thumbnail scanner, and an unlocked Safe Mode Audit panel. [Read the v5.10.1 release notes in English and Portuguese](docs/release-notes-v5.10.1.md).

## What's new in v5.10.0

- **Safe Mode** filters restricted content across browsing, your library, and notifications. You can manage content classifications, set an unlock PIN, and turn on local file hiding where supported.
- **Notifications** brings announcements, release updates, and alerts from eligible favorite creators into the app. Set your preferences in Settings or mute a creator from their profile.
- **Optional Web Push** delivers alerts in supported browsers. Notification preferences are stored on your IMAGEX server.

[Read the v5.10.0 release notes in English and Portuguese](docs/release-notes-v5.10.0.md).

### Previous releases

- **v5.9.0:** Windows updater, interactive notifications, and video player improvements. [Read v5.9.0 notes](docs/release-notes-v5.9.0.md).

- **v5.8.3:** Smaller standard Windows build with background Chromium Headless Shell setup, plus optional offline Windows ZIP. [Read v5.8.3 notes](docs/release-notes-v5.8.3.md).

- Catalog galleries open directly into the dedicated gallery view from cards and titles, with background hydration for full-resolution photos, counts, creator attribution, and structured tags across entity and timeline views.
- Configurable native adapter descriptors are supported in local and bundled connector files while keeping workstation configuration separate.

[Read the v5.8.2 release notes in English and Portuguese](docs/release-notes-v5.8.2.md).
[Read the v5.8.1 release notes](docs/release-notes-v5.8.1.md).
[Read the v5.8.0 release notes](docs/release-notes-v5.8.0.md).

---

## ⚡ What's New in v5.6.1 (Release Notes)

* 🎯 **Precision Media Classification (Zero False-Positive GIFs):**
  * **Strict Pure GIF Isolation:** Resolves an issue where ordinary image galleries containing preview animations were incorrectly classified under Animated GIFs. Albums are now strictly classified as Animated GIFs only when `photoCount === 0 && gifCount > 0`.
  * **Truncated Feeds & Preview Resilience:** Hardened `getAlbumMediaSummary` to accurately compute photo counts across truncated preview feeds and large galleries (e.g. 392+ items), preventing preview thumbnails from dominating gallery classification.
  * **Accurate Filter Matching:** Refined `matchesAlbumMediaFilter` and tags normalization to guarantee photo collections appear cleanly in the Photo Albums tab.

* 📁 **Folder Destination Sanitization & Healing:**
  * Cleaned up legacy corrupted folder tags (`"My Fun new Collection"`) across frontend views (`HomeView`, `MultiAlbumView`, `BatchQueueView`), client-side storage, and backend album persistence.
  * Standardized folder defaults cleanly to `"Geral"` or designated target collections.

---

## 🌟 What's New in v5.6 (Release Notes)

* 🔄 **Autonomous Auto-Update Engine (Dual-Mode):**
  * **GitHub Release Discovery:** Automated background version detection querying GitHub Releases with SemVer comparison and a 15-minute in-memory cache (`/api/updates/check`).
  * **One-Click Autonomous Update:** Performs end-to-end updates automatically with live step reporting, dependency validation, Vite production rebuilds, and safe application reloading.
  * **Dual Execution Architecture:**
    * **Source / Git Repository Mode:** Autonomous `git fetch` + `git pull origin main`, environment validation, and optimized frontend bundle generation.
    * **Windows Standalone Executable (.exe) Mode:** Downloads new compiled executable assets from GitHub releases and performs an atomic background binary swap via `apply_update.bat` after process termination.
  * **Modern Accessible Dialog:** Native `<dialog>` component adhering to modern web guidance with scroll containment (`overscroll-behavior: contain`), accessible naming (`aria-labelledby`), and in-progress cancel guards to avoid interrupted builds.
  * **Realtime Progress & Live Terminal Logs:** Visual progress bar (0% to 100%), 4-stage checklist, and collapsible terminal window streaming compilation and synchronization logs.
  * **User Choice & Version Dismissal:** Options to "Update Now", "Remind Later", or "Ignore this Version" (remembered in `localStorage`).
  * **UI & Settings Integration:**
    * Clickable version badge in the Sidebar header with animated pulsating update indicators.
    * Dedicated "System Updates" control card in Settings with a manual "Check for Updates" trigger.

---

## 🌟 What's New in v5.5 (Release Notes)

* ⚡ **High-Performance Library Streaming & Compression:**
  * In-memory serialization cache (`LibraryResponseCache`) with fast gzip compression for `/api/albums`, `/api/videos`, and `/api/jobs`.
  * Cursor-based pagination (`X-Library-Paging: cursor`) and HTTP ETag 304 caching for album and active task feeds.
  * Optimized folder discovery by passing pre-collected video arrays, avoiding redundant filesystem traversals.
* 📜 **Virtual Collections & Smooth Render Windowing:**
  * Zero-lag virtualization (`VirtualCollection.tsx`) with row geometry caching (`measuredHeights`) and binary search range windowing.
  * Preserved table column widths with `StableVirtualTable` across dynamic viewport transitions.
  * Coalesced `localStorage` writes (`deferredStorage.ts`) with automatic flush on page unload.
* 🎬 **Interactive Climax Shorts Experience:**
  * Drag-and-hover timeline scrubber with floating timestamp tooltips, thumb indicator, and seek precision.
  * Synchronized native desktop and browser fullscreen (`toggleAppFullscreen`).
  * Auto-hiding controls timeout, trackpad wheel debouncing, and video error recovery with automatic skip/retry.
  * Persistent `shortsActiveIndex` preserved across tab navigation in store.
* 🔍 **Advanced Duplicate & Similarity Scanning:**
  * Structural duplicate album scan (`duplicate_album_scan.py`) and exact video duplicate resolution (`duplicate_video_scan.py`).
  * Local video similarity detection (`video_similarity.py`) identifying identical and alternative resolution variants.
  * Guarded batch cleanup and atomic deletion with automatic state rollback on failure.
* 🧬 **Binary-Verified Media Classification:**
  * Container-level binary inspection (`media_classification.py` and `mediaClassification.ts`) checking `VP8X` flags for WebP and Pillow frame counts for GIF/PNG/WebP.
  * Authoritative binary facts (`is_animated`, `animation_checked`) override misleading URL extensions.
* 🛡️ **Copy Sanitization & Legitimate Media Framing:**
  * Streamlined UI descriptions focusing on legitimate web galleries, creative photography portfolios, and direct media pages.
  * Replaced ambiguous take-down notices with neutral unavailable/expired stream statuses.
* ☁️ **Local Data Safety & Cloud Isolation:**
  * Guarded all Hugging Face Cloud sync routines with explicit `is_auto_cloud_sync_enabled()` checks to prevent unexpected remote uploads when auto-sync is disabled.
* 🌐 **Automation & Cloudflare Utilities:**
  * Added `start_all.bat` and `start_cloudflare_tunnel.bat` for one-click orchestration on port 8100.

---

## 🌟 What's New in v5.4 (Release Notes)

* 🚀 **Multi-Page Deep Crawling & Live Streaming Scanner:**
  * Web Video Scraper now seeks up to 5,000 items and 50 subsequent pages with real-time SSE streaming (`/api/video-scraper/scan-page-stream`).
  * Multi-Album Explorer crawls up to 50 pages dynamically with live telemetry and instant abort capability.
* ⚡ **High-Performance Infinite Scroll & Virtualization:**
  * Progressive lazy rendering (48-item batches) via Intersection Observers in Web Video Scraper and Multi-Album views, eliminating DOM lag.
* 🔄 **Video Stream Renewal & Link Healing:**
  * Auto-renew expired direct video stream URLs via `/api/videos/renew-streams` while preserving IDs, folders, and favorites.
  * Album stream updates automatically propagate to the Video Gallery.
* 🏷️ **Categorical Video Origin Filtering:**
  * Filter video collections by origin: All, Local PC, Web Stream (0 MB local disk footprint), Hugging Face Cloud, and Broken links.
* ☁️ **Direct Cloud Storage Backup:**
  * Backup local videos directly to Hugging Face Cloud Storage with timestamp healing (`_migrate_origins`).
* 🛡️ **Trash Service & Filesystem Hardening:**
  * Full lifecycle support for stream-only videos in trash (move, restore, permanent delete) with complete climax highlight preservation.
  * Windows filename and folder sanitization preventing reserved device name conflicts.
* 📌 **Mini Task Dock & Enhanced Scraper:**
  * Multi-task switcher with interactive pills, task wrapping, and horizontal scrolling.
  * Unified standard port **8100** across all configurations and build scripts.

---

## 🌐 English Guide

### 🚀 How to Start the App and Server

#### 1. Native Desktop Mode (pywebview Window) 🖥️
Starts the background server and opens the native application window:
```powershell
python -m src.main
```

---

#### 2. Local Web Server Mode (Browser Only) 🌐
Runs exclusively the FastAPI backend without opening a native window (ideal for accessing via Chrome/Edge or from mobile devices on your local Wi-Fi):

```powershell
python -m src.main --server --port 8100
```

> 📱 **Browser Access:**
> * **On local PC:** `http://localhost:8100`
> * **On Mobile / Local Network:** `http://<YOUR_LOCAL_IP>:8100`

---

#### 3. Direct CLI Mode (Command Line Investigation) 🕵️‍♂️
Runs autonomous investigation directly for a specific URL via the terminal:

```powershell
python -m src.main "https://example.com/gallery" --headed
```

---

#### 4. Portable Executable (No Python Required) 📦
1. Download `IMAGEX-Windows.zip` from the GitHub **Releases** tab.
2. Extract the archive anywhere on Windows.
3. Run `IMAGEX.exe`.

---

The standard Windows build opens immediately and downloads Playwright's bundled-version Chromium Headless Shell in the background on first use. The local library stays available. An internet connection is needed for that first download; the optional offline ZIP includes Chromium and does not need this setup.

### 🛠️ Installation & Setup from Source

Install Python 3.11 or later and Node.js 20 or later first. Run these commands from the repository root in PowerShell.

```powershell
# 1. Create and activate a virtual environment
python -m venv venv
.\venv\Scripts\activate

# 2. Install Python dependencies and the matching Playwright Chromium
python scripts/install_dependencies.py

# 3. Build the frontend
Push-Location frontend-mobile-preview
npm ci
npm run build
Pop-Location

# 5. Start the application
python -m src.main
```

To develop the frontend, start the server on port 8100 in one terminal and run
`npm install` followed by `npm run dev` inside `frontend-mobile-preview` in
another. Vite forwards API requests to `http://127.0.0.1:8100`.

### Sources in Timeline

Open **Timeline** and paste any supported website, channel, or creator link in
**Integrated Networks** (`Sources` on mobile). New installations start empty with
zero pre-installed feeds:

- Pasting a link automatically detects the site structure (video portals, gallery
  catalogs, forum boards, and supported social feeds) and saves the local
  connector configuration automatically into `config/connectors.local.json`.
- You can also import or export custom `connectors.local.json` bundles directly
  from the Sources sheet, or use `config/connectors.example.json` as a reference
  template.
- Or import a local Timeline JSON batch and choose which items to show.

---

### ⚙️ How to Build the Executable (.exe) 🔨

To compile the frontend with Vite and package everything into `dist/IMAGEX.exe`:

1. Simply double-click the **`build_executable.bat`** script in the project root.
2. The script will automatically:
   * Build the frontend (`npm run build`).
   * Install the Python and PyInstaller dependencies from `requirements-build.txt` and verify Playwright Chromium.
   * Generate the standalone portable executable via PyInstaller in the `dist/` directory.

---

### 📂 Directory & Media Structure 📁

All local library media and metadata are dynamically persisted in the project root:

* 📁 `data/albums/` — Local high-resolution galleries and images.
* 📁 `data/videos/` — Local video library files.
* 📁 `data/trash/` — Recycled and discarded media items.

<br>

---

## 🇧🇷 Guia em Português

### 🌟 Novidades da Versão 5.2

* 🎬 **Experiência Imersiva nos Shorts:** Feed limpo de ponta a ponta com botão discreto de saída e detecção inteligente de clímax (Ouro, Prata, Bronze).
* 🔊 **Áudio Persistente:** Ao ativar o som em um vídeo, o áudio continua ligado nos próximos vídeos durante a rolagem.
* ⚡ **Pré-carregamento Inteligente com Proteção de Banda:** O próximo vídeo só inicia o pré-carregamento e detecção de clímax após o vídeo atual estar 100% bufferizado no navegador, garantindo prioridade total de rede ao vídeo em reprodução.
* 🌐 **Padronização na Porta 8100:** Porta padrão atualizada para 8100 em todos os lançadores e serviços.
* 🛡️ **Arquitetura Limpa e Modular:** Padronização de perfis de rede, suíte de testes e desacoplamento de provedores.

---

### 🚀 Como Iniciar o App e o Servidor

#### 1. Modo Desktop Nativo (Janela pywebview) 🖥️
Abre o servidor em segundo plano e exibe a janela nativa do aplicativo:
```powershell
python -m src.main
```

---

#### 2. Modo Servidor Web Local (Apenas Navegador) 🌐
Inicia exclusivamente o backend FastAPI sem abrir nenhuma janela na tela (ideal para acessar pelo Chrome/Edge ou por outros dispositivos como celular na rede local):

```powershell
python -m src.main --server --port 8100
```

> 📱 **Acesso no navegador:**
> * **No PC local:** `http://localhost:8100`
> * **No Celular/Wi-Fi:** `http://<SEU_IP_LOCAL>:8100`

---

#### 3. Modo CLI Direto (Investigação por Linha de Comando) 🕵️‍♂️
Executa a investigação autônoma diretamente para uma URL específica pelo terminal:

```powershell
python -m src.main "https://exemplo.com/galeria" --headed
```

---

#### 4. Executável Portátil (Sem precisar de Python) 📦
1. Baixe o arquivo `IMAGEX-Windows.zip` na aba de **Releases** do GitHub.
2. Extraia a pasta em qualquer lugar do Windows.
3. Execute `IMAGEX.exe`.

---

### 🛠️ Como Instalar e Rodar pelo Código-Fonte

Instale o Python 3.11 ou posterior e o Node.js 20 ou posterior. Execute os comandos na raiz do repositório, no PowerShell.

```powershell
# 1. Criar e ativar o ambiente virtual
python -m venv venv
.\venv\Scripts\activate

# 2. Instalar as dependências Python e o Chromium compatível do Playwright
python scripts/install_dependencies.py

# 3. Compilar a interface
Push-Location frontend-mobile-preview
npm ci
npm run build
Pop-Location

# 5. Iniciar a aplicação
python -m src.main
```

Para desenvolver o frontend, inicie o servidor na porta 8100 em um terminal e
execute `npm install` e `npm run dev` dentro de `frontend-mobile-preview` em
outro. O Vite encaminha as chamadas da API para `http://127.0.0.1:8100`.

### Fontes na Timeline

Abra a **Timeline** e cole o link de qualquer site, canal ou criador suportado em
**Redes Integradas** (`Fontes` no celular). Instalações novas começam vazias, sem
feeds pré-cadastrados:

- Ao colar um link, o app detecta automaticamente a estrutura do site (portais de
  vídeo, catálogos de galerias, fóruns e redes sociais suportadas) e salva a
  configuração local em `config/connectors.local.json`.
- Também é possível importar ou exportar arquivos `connectors.local.json` direto
  pela tela de Fontes, ou usar `config/connectors.example.json` como modelo.
- Você também pode importar um lote JSON local da Timeline e escolher o que exibir.

---

O pacote padrão abre imediatamente e baixa em segundo plano a versão compatível do Chromium Headless Shell no primeiro uso. A biblioteca local continua disponível. A primeira instalação precisa de internet; o ZIP offline opcional já inclui o navegador.

### ⚙️ Como Compilar o Executável (.exe) 🔨

Para compilar o frontend com Vite e empacotar tudo no `dist/IMAGEX.exe`:

1. Basta dar dois cliques no script **`build_executable.bat`** na raiz do projeto.
2. O script vai automaticamente:
   * Rodar o build do frontend (`npm run build`).
   * Instalar as dependências Python e o PyInstaller de `requirements-build.txt` e verificar o Chromium do Playwright.
   * Gerar o executável único portátil via PyInstaller na pasta `dist/`.

---

### 📂 Estrutura de Pastas e Mídias 📁

Todas as mídias e metadados locais são persistidos dinamicamente na raiz:

* 📁 `data/albums/` — Galerias e imagens locais em alta resolução.
* 📁 `data/videos/` — Biblioteca local de vídeos.
* 📁 `data/trash/` — Lixeira e mídias descartadas.

---

### 🛡️ Responsible Use & Disclaimer / Uso Responsável

**[EN]** IMAGEX is an independent, local-first media organizer, feed reader, and offline player. It is not affiliated with, endorsed by, or sponsored by any third-party streaming platform, social network, or content provider. IMAGEX hosts no copyrighted media, starts with an empty user timeline, and does not circumvent DRM. Users are solely responsible for ensuring they have the legal right, license, or permission to access, organize, or store any media or public feeds they choose to connect, and for complying with applicable copyright laws and third-party Terms of Service.

**[PT-BR]** O IMAGEX é um organizador de mídia local-first, leitor de feeds e player offline independente, sem afiliação, endosso ou patrocínio de qualquer plataforma de streaming, rede social ou provedor de terceiros. O aplicativo não hospeda conteúdo protegido por direitos autorais, inicia com a timeline do usuário vazia e não contorna DRM. O usuário é o único responsável por garantir que possui direito, licença ou autorização para acessar, organizar ou armazenar mídias e feeds públicos, bem como por cumprir as leis de direitos autorais e os Termos de Serviço aplicáveis.

---

### ⚖️ Licença e Direitos Autorais / License

**Copyright © 2026 IMAGEX. Todos os direitos reservados. / All rights reserved.**

**[PT-BR]** Este software é proprietário (*Source-Available*). O código-fonte presente neste repositório é disponibilizado publicamente para fins de auditoria, transparência e estudo pessoal. É estritamente proibida qualquer reprodução, cópia, distribuição, comercialização ou criação de obras derivadas sem autorização prévia expressa por escrito de **IMAGEX**.

**[EN]** This software is proprietary (*Source-Available*). The source code in this repository is made publicly available strictly for inspection, audit, transparency, and personal study purposes. Any unauthorized reproduction, copying, distribution, commercial exploitation, or creation of derivative works without prior express written permission from **IMAGEX** is strictly prohibited.

Para mais detalhes / For full terms, see [LICENSE](LICENSE).

