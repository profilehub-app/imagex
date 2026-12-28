# IMAGEX v6.6.2

## English

Version **6.6.2** is a major **Music Hub**, **offline artwork**, and **adaptive multi-platform** update building directly on **6.6.1**. It introduces **Save Queue as Playlist** with atomic IndexedDB track imports and **one-tap Play Related** from Now Playing, rebuilds offline cover art with a **bounded persistent LRU cache**, external cover proxy (`GET /api/music/metadata/external-cover`), null-cover backfill, and **iOS Lockscreen offline covers even with Wi-Fi ON and the PC server offline**, delivers **deterministic platform detection (`INV-029`)** with device-tailored Settings across Windows Desktop, Android APK, and iOS PWA, disables source-mode telemetry pings by default, and bumps the atomic Service Worker App Shell cache to **`v64`**.

### What's New

#### 🎵 Music Hub — Save Queue as Playlist & Play Related
- **Save active queue as a playlist:** Added canonical `QueueEntry <-> MusicRecording` conversion helpers (`musicQueueRecording.ts`), atomic `createPlaylistWithTracks`, `bulkImportPlaylistTracks`, and `repairCorruptedRecordings` operations in `musicOfflineDb.ts`, and legacy orphan recovery in `MusicPlaylist.tsx` so saving a listening queue into a playlist is reliable and lossless.
- **One-tap Play Related from Now Playing:** Added direct **Play / Pause / Resume** controls for related tracks inside `MusicNowPlaying.tsx` and `MusicQueue.tsx`, complete with offline availability awareness (only offering downloaded related tracks when offline), user-queue priority hints (`"{count} in queue will play first"`), and 100% bilingual `pt-BR` / `en-US` parity.
- **Consistent "Add to Playlist" host:** Shared `musicQueueRecording.ts` between `MusicQueue` and `MusicGlobalAddToPlaylistHost` to eliminate duplicate mapping logic and prevent corrupted or orphaned recording references.

#### 🖼️ Music Hub — Offline Covers, Bounded LRU Cache & iOS Lockscreen Parity
- **iOS Lockscreen offline covers with Wi-Fi ON & server offline:** Introduced `musicLockscreenArtCache.ts` and `musicServerHealth.ts` so iPhone lockscreen artwork continues resolving locally even when the device is connected to Wi-Fi while the PC server is unreachable or powered off.
- **Bounded persistent cover LRU cache & storage bar:** Added `musicPersistentCoverCache.ts` with bounded IndexedDB LRU eviction and lockscreen artwork normalization, paired with an upgraded `MusicStorageBar.tsx` so users can inspect and manage offline cover cache usage clearly.
- **External cover proxy & null-cover backfill:** Added `GET /api/music/metadata/external-cover` (guarded by `cover_guard.py` with atomic temp-file writes) so external music artwork can be cached safely for offline use, automatically backfilled missing `null` covers across the library, fixed Liked Songs cover resolution, and precached `/app-icon.png` offline (Service Worker `imagex-app-shell-v64`).

#### 📱 Adaptive Multi-Platform Detection & Mobile-First UI (`INV-029`)
- **Deterministic `clientPlatform` vs `serverHost` separation:** Added `clientPlatform.ts` distinguishing `windows_desktop`, `android_apk`, `ios_pwa`, `ios_web`, `android_web`, and `web_desktop` from the backend host so PC/Windows controls, keyboard shortcuts, and QR pairing never leak onto mobile devices, and Desktop App / Android APK never show spurious Web Push `"Blocked"` errors.
- **Device-tailored Settings & `PcServerAdvancedSection`:** Refined `SettingsView`, `NotificationsSettingsSection`, `SafeModeSettingsSection`, `MusicPreferences`, `OverlayHotkeySettingsCard`, `TailscaleRemoteAccessCard`, and `PlayerSettingsSheet` to adapt cleanly to each device form factor while keeping mobile-first layouts crisp.
- **Enforced mobile-first guardrails:** Documented and registered `INV-029` across the repository's multi-AI guardrail files so future changes design and validate mobile-first by default.

#### 🔒 Privacy & Packaging
- **Source-mode telemetry disabled by default:** Updated `src/core/telemetry_service.py` so telemetry pings remain disabled by default when running IMAGEX directly from source code.
- **Expanded automated test coverage:** Added dedicated unit and E2E suites covering Save Queue & Play Related (`test_music_save_queue_and_play_related_unit.cjs`), external cover proxy (`test_music_external_cover_proxy.py`), persistent cover LRU cache (`test_music_persistent_cover_cache_unit.cjs`), iOS lockscreen offline covers (`test_music_ios_lockscreen_offline_cover_unit.cjs`, `test_music_offline_covers_e2e.py`), and deterministic platform detection (`test_client_platform.cjs`, `test_notifications_client_event.py`).
- **Essential release artifacts:** Ships the Windows Installer (`IMAGEX-Setup-6.6.2.exe`), standalone `IMAGEX.exe`, signed Android APK (`IMAGEX-Android-6.6.2.apk`), OTA web bundle, `FFprobe-Source.zip`, `SHA256SUMS.txt`, and SLSA Build Provenance attestations.

### ⚡ UI & Performance Improvements
- **Atomic playlist imports & smoother Now Playing controls:** Saving large queues runs in atomic IndexedDB transactions with zero corrupted entries, and related tracks can be started, paused, or resumed directly from the Now Playing panel with clear toast feedback.
- **Instant offline covers with bounded storage:** Persistent LRU cover caching avoids redundant network refetches while keeping local storage consumption predictable and visible inside `MusicStorageBar.tsx`.
- **Cleaner per-device Settings UI:** Hides irrelevant desktop-only or browser-only controls on mobile/APK/Desktop clients, keeping every Settings screen focused and clutter-free.
- **Full bilingual parity (`pt-BR` / `en-US`):** Added localized strings for Play Related actions, offline empty states, queue priority hints, cover storage management, and adaptive platform settings.

### 🛠️ Bug Fixes
- **Missing or blank iOS lockscreen covers while offline on Wi-Fi:** Fixed cases where iOS Safari/PWA attempted to fetch lockscreen artwork from an offline PC server just because Wi-Fi was connected, and normalized artwork fallbacks including offline precached `/app-icon.png`.
- **External & Liked Songs cover caching failures:** Fixed external music covers failing to persist offline, backfilled `null` cover references, repaired Liked Songs cover display, and fixed a missing `musicCoverArt` import in the release merge test suite.
- **Legacy orphan recordings in playlists:** Added automatic recovery and corruption repair paths inside `musicOfflineDb.ts` and `MusicPlaylist.tsx` for playlists referencing incomplete or orphaned recording entries.
- **Platform-specific Settings leaks & false Web Push warnings:** Eliminated desktop/QR/hotkey controls leaking onto phones and stopped Desktop App / Android APK builds from showing irrelevant Web Push `"Blocked"` warnings.
- **Unintended source-mode telemetry pings:** Disabled default telemetry pings when launching from source so local development and source runs stay completely quiet.

---

## Português (BR)

A versão **6.6.2** é uma grande atualização para o **Music Hub**, **capas offline** e **interface adaptativa multiplataforma** construída diretamente sobre a **6.6.1**. Ela traz **Salvar Fila como Playlist** com importação atômica no IndexedDB e **Reproduzir Relacionadas em 1 toque** no Now Playing, reconstrói as capas offline com um **cache LRU persistente limitado**, proxy de capas externas (`GET /api/music/metadata/external-cover`), preenchimento automático de capas nulas e **capas offline na tela de bloqueio do iOS mesmo com Wi-Fi ligado e servidor desligado**, entrega **detecção determinística de plataforma (`INV-029`)** com Configurações adaptadas para Windows Desktop, Android APK e iOS PWA, desativa pings de telemetria em modo código-fonte por padrão e atualiza o cache atômico do Service Worker para **`v64`**.

### Novidades

#### 🎵 Music Hub — Salvar Fila como Playlist e Reproduzir Relacionadas
- **Salvar fila ativa como playlist:** Novos helpers canônicos de conversão `QueueEntry <-> MusicRecording` (`musicQueueRecording.ts`), operações atômicas `createPlaylistWithTracks`, `bulkImportPlaylistTracks` e `repairCorruptedRecordings` em `musicOfflineDb.ts`, e recuperação de itens órfãos legados em `MusicPlaylist.tsx` para salvar filas de reprodução sem perdas.
- **Reproduzir Relacionadas em 1 toque no Now Playing:** Controles diretos de **Tocar / Pausar / Retomar** para músicas relacionadas em `MusicNowPlaying.tsx` e `MusicQueue.tsx`, com detecção de modo offline (oferecendo apenas relacionadas baixadas quando offline), aviso de prioridade da fila do usuário (`"{count} na fila tocarão antes"`) e paridade bilíngue 100% (`pt-BR` / `en-US`).
- **Host unificado de "Adicionar à Playlist":** `musicQueueRecording.ts` agora é compartilhado entre `MusicQueue` e `MusicGlobalAddToPlaylistHost`, eliminando lógica duplicada e prevenindo referências corrompidas ou órfãs.

#### 🖼️ Music Hub — Capas Offline, Cache LRU Persistente e Tela de Bloqueio do iOS
- **Capas offline na tela de bloqueio do iOS com Wi-Fi ligado e servidor offline:** Adicionados `musicLockscreenArtCache.ts` e `musicServerHealth.ts` para que a arte da tela de bloqueio no iPhone continue carregando localmente mesmo quando o aparelho está no Wi-Fi com o servidor do PC desligado ou inacessível.
- **Cache LRU persistente limitado e barra de armazenamento:** Novo `musicPersistentCoverCache.ts` com descarte LRU limitado em IndexedDB e normalização de artes para a tela de bloqueio, acompanhado do `MusicStorageBar.tsx` aprimorado para acompanhar e gerenciar o espaço ocupado pelas capas.
- **Proxy de capas externas e backfill de capas nulas:** Adicionado `GET /api/music/metadata/external-cover` (protegido por `cover_guard.py` com escrita atômica em arquivo temporário) para cachear capas externas com segurança para uso offline, preenchimento automático de capas `null`, correção das capas de Músicas Curtidas e pré-cache offline de `/app-icon.png` (Service Worker `imagex-app-shell-v64`).

#### 📱 Detecção Adaptativa Multiplataforma e UI Mobile-First (`INV-029`)
- **Separação determinística entre `clientPlatform` e `serverHost`:** Novo `clientPlatform.ts` diferenciando `windows_desktop`, `android_apk`, `ios_pwa`, `ios_web`, `android_web` e `web_desktop` do servidor, impedindo que controles de PC/Windows, atalhos de teclado e pareamento por QR Code vazem no celular, e evitando falsos erros `"Bloqueado"` de Web Push no App Desktop e no APK Android.
- **Configurações adaptadas por dispositivo e `PcServerAdvancedSection`:** `SettingsView`, `NotificationsSettingsSection`, `SafeModeSettingsSection`, `MusicPreferences`, `OverlayHotkeySettingsCard`, `TailscaleRemoteAccessCard` e `PlayerSettingsSheet` agora se adaptam ao tipo real do aparelho, mantendo layouts mobile-first limpos.
- **Guardrails mobile-first reforçados:** `INV-029` documentado e registrado nas regras multi-IA do repositório para que futuras alterações nasçam e sejam validadas pensando primeiro no mobile.

#### 🔒 Privacidade e Empacotamento
- **Telemetria em modo código-fonte desativada por padrão:** Atualizado `src/core/telemetry_service.py` para manter pings de telemetria desligados por padrão ao rodar o IMAGEX direto pelo código-fonte.
- **Cobertura de testes ampliada:** Novas suítes unitárias e E2E cobrindo Salvar Fila e Reproduzir Relacionadas (`test_music_save_queue_and_play_related_unit.cjs`), proxy de capas externas (`test_music_external_cover_proxy.py`), cache LRU persistente (`test_music_persistent_cover_cache_unit.cjs`), capas offline na tela de bloqueio do iOS (`test_music_ios_lockscreen_offline_cover_unit.cjs`, `test_music_offline_covers_e2e.py`) e detecção determinística de plataforma (`test_client_platform.cjs`, `test_notifications_client_event.py`).
- **Artefatos essenciais de release:** Publica o Instalador Windows (`IMAGEX-Setup-6.6.2.exe`), executável avulso `IMAGEX.exe`, APK Android assinado (`IMAGEX-Android-6.6.2.apk`), pacote web OTA, `FFprobe-Source.zip`, `SHA256SUMS.txt` e attestations SLSA Build Provenance.

### ⚡ Melhorias de Interface e Desempenho
- **Importação atômica de playlists e controles mais fluidos no Now Playing:** Salvar filas grandes executa em transações atômicas no IndexedDB sem entradas corrompidas, e músicas relacionadas podem ser iniciadas, pausadas ou retomadas diretamente pelo Now Playing com toasts claros.
- **Capas offline instantâneas com espaço controlado:** O cache LRU persistente evita buscas repetidas na rede mantendo o consumo de armazenamento previsível e visível no `MusicStorageBar.tsx`.
- **Tela de Configurações mais limpa em cada aparelho:** Oculta controles irrelevantes de desktop ou navegador nos clientes mobile, APK e Desktop App, deixando cada tela focada e sem poluição visual.
- **Paridade bilíngue completa (`pt-BR` / `en-US`):** Textos localizados para ações de Reproduzir Relacionadas, estados vazios offline, aviso de prioridade da fila, gerenciamento de espaço de capas e configurações adaptativas.

### 🛠️ Correções
- **Capas ausentes na tela de bloqueio do iOS offline no Wi-Fi:** Corrigidos casos em que o iOS Safari/PWA tentava buscar a capa em um servidor offline apenas por estar conectado ao Wi-Fi, além da normalização de fallbacks incluindo `/app-icon.png` em pré-cache offline.
- **Falhas no cache de capas externas e Músicas Curtidas:** Corrigido o salvamento offline de capas externas, preenchidas referências `null`, corrigida a exibição das capas de Músicas Curtidas e corrigido o import ausente de `musicCoverArt` na suíte de testes de merge de releases.
- **Gravações órfãs legadas em playlists:** Adicionada recuperação automática e reparo de registros incompletos ou órfãos em `musicOfflineDb.ts` e `MusicPlaylist.tsx`.
- **Vazamentos de controles entre plataformas e falsos avisos de Web Push:** Removidos controles de desktop/QR/atalhos que apareciam no celular e eliminados avisos irrelevantes de Web Push `"Bloqueado"` no App Desktop e no APK Android.
- **Pings indevidos de telemetria em código-fonte:** Telemetria desligada por padrão ao iniciar a partir do código-fonte, mantendo execuções locais totalmente silenciosas.
