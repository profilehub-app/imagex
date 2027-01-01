# IMAGEX v6.6.3

## English

Version **6.6.3** is a major **server concurrency**, **notification privacy**, and **Music Hub navigation** update building directly on **6.6.2**. It introduces the **multi-lane backend runtime & dual-loop watchdog (`INV-031`)** (dedicated `video`/`music`/`watch`/`disk_io` executor pools, a separate background event loop for notifications, Copy-on-Write album snapshots that eliminate the 16s Safe Mode unlock freeze, strict `22s`/`28s` stream-quality deadlines with redacted `[STREAM-ERR]` diagnostics, and rotating `imagex_crash.log` tracebacks), adds **per-device In-App Notification Overlay Privacy** (`Full` / `Discreet` / `Off`) with subtle theme-colored bell arrival cues and music-aware notification sound controls, ships **clickable Music Hub artist credits** with an adaptive touch-friendly **multi-artist picker sheet** and smarter backend artist disambiguation, and bumps the atomic Service Worker App Shell cache to **`v68`**.

### What's New

#### ⚡ Multi-Lane Server Runtime, Strict Stream Deadlines & Dual-Loop Watchdog (`INV-031`)
- **Dedicated executor lanes & background event loop:** Added `src/server/runtime_lanes.py` isolating slow operations into 4 dedicated `ThreadPoolExecutor` pools (`video=6`, `music=6`, `watch=4`, `disk_io=4` with graceful `3.0s` write drain on shutdown) plus a dedicated daemon `BackgroundEventLoop` (`imagex-bg-loop`) for `NotificationsScheduler`, keeping Timeline, Music Hub, and video streaming responsive under heavy background work.
- **Cross-loop FIFO `HostPriorityGate`:** Upgraded `src/server/profile_directory_transport.py` with a leaf lock, per-iteration `asyncio.Event` FIFO queue, cooldown timeout handling, and `WeakKeyDictionary` inflight tracking so concurrent source reads never contend or stall across loops — without touching immutable Watch modules.
- **Copy-on-Write album snapshots (zero 16s unlock freeze):** Published `_albums_snapshot` as immutable `MappingProxyType` with async single-flight loading on `disk_io_pool`, and stopped Safe Mode unlock from forcing a synchronous full-disk album rescan (`_last_albums_dir_mtime = 0.0`).
- **Strict stream-quality deadline (`22s` backend / `28s` frontend) & `[STREAM-ERR]`:** Enforced strict budgets and atomic single-flight deduplication on `/api/video-stream-qualities`, added redacted `[STREAM-ERR]` observability logs (scrubbing secrets before truncation and masking hosts under Safe Mode), and introduced `qualitiesFetchClient.ts` so the video player displays specific failure diagnostics instead of generic unavailable messages.
- **Dual-loop `EventLoopWatchdog` & deterministic 6-stage shutdown:** Added `src/server/event_loop_watchdog.py` monitoring both `main_loop` and `bg_loop` with exclusive ping events and rotating `imagex_crash.log` `faulthandler` stack dumps (`server_log_buffer.py`, `> 5 MB` rotation) before emitting `[LOOP-STALL]`.

#### 🔔 In-App Notification Overlay Privacy & Subtle Bell Arrival
- **Per-device overlay privacy modes (`Full` / `Discreet` / `Off`):** Added `notificationPrivacy.ts` and upgraded `NotificationsSettingsSection.tsx`, `NotificationToastStack.tsx`, `MiniTaskDock.tsx`, and `NotificationDrawer.tsx` so you can keep full floating cards, show discreet redacted alerts, or disable the floating overlay completely per device — while keeping full history inside the user-opened Notification Center.
- **Configurable redaction scope (`Sensitive` vs `All`):** Choose whether discreet mode hides only creators, media, paths, URLs, and library alerts (keeping generic system/update notices) or redacts every floating overlay notification uniformly.
- **Subtle bell arrival cue & music-aware alert sound:** Added `notificationArrival.ts` driving a gentle bell swing with a subtle theme-colored ring (`NotificationBellButton.tsx`, `flyToBell.ts`), added **Normal / Soft / Mute** controls for notification sounds while music is playing (`soundEffects.ts`), included a **Live preview** with a **Test alert** button in Settings, and added a Notification Bell directly to `TimelineTopBar.tsx`.

#### 🎤 Music Hub — Clickable Artist Credits & Adaptive Multi-Artist Picker
- **Canonical clickable artist links across the player:** Added `musicArtistLinks.ts` and `MusicArtistLinks.tsx` powering direct artist navigation across `MusicNowPlaying`, `MusicQueue`, `MusicPlayerBar`, `MusicLyricsView`, `MusicContextPanel`, `MusicTrackList`, `MusicTrackMenu`, `MusicArtist`, `NotificationMusicCard`, and `MusicPopoutMiniPlayer`.
- **Adaptive desktop vs mobile multi-artist UX:** On desktop fine pointers (`>= 640px`), multi-artist tracks render individual inline `<button>` links separated by `, ` / ` feat. `; on mobile/touch (`< 640px` or coarse pointer), tapping opens `MusicArtistPickerSheet.tsx` (`>= 48px` rows inside the 120Hz top-layer `MusicBottomSheet` with swipe-to-dismiss and `Escape` isolation — zero nested `<button>`s).
- **Smarter backend artist disambiguation:** Updated `youtube_music_catalog.py` to require a unique normalized exact-name match before auto-linking a remote artist browse ID, and updated `ytmusic_innertube.py` to split comma-separated fallback credits cleanly instead of merging them into a single bogus artist slug.

#### 📦 Service Worker `v68`, Test Coverage & Packaging
- **Atomic App Shell cache `v68`:** Updated `frontend-mobile-preview/public/sw.js` to `imagex-app-shell-v68`.
- **Expanded automated test suites:** Added `test_runtime_lanes_and_watchdog.py`, `test_video_stream_qualities_observability.py`, `qualitiesFetchClient.test.mjs`, `test_music_artist_links_unit.cjs`, and `test_notification_overlay_privacy_unit.cjs`, plus updated Timeline/Music Hub UI contract checks.
- **Essential release artifacts:** Ships the Windows Installer (`IMAGEX-Setup-6.6.3.exe`), standalone `IMAGEX.exe`, signed Android APK (`IMAGEX-Android-6.6.3.apk`), OTA web bundle, `FFprobe-Source.zip`, `SHA256SUMS.txt`, and SLSA Build Provenance attestations.

### ⚡ UI & Performance Improvements
- **Responsive UI under heavy background work:** Dedicated thread pools and a separate notification event loop eliminate cascading stalls between background watchers, disk writes, Music Hub audio remuxing, and video quality extraction.
- **Zero-freeze Safe Mode unlock:** Copy-on-Write album snapshots remove the 16-second synchronous rescan previously triggered when turning Safe Mode off.
- **Faster, clearer video stream diagnostics:** Decoupled `28s` frontend timeout and single-read response parsing preserve exact error details all the way to the video player UI.
- **Cleaner notification controls & full bilingual parity (`pt-BR` / `en-US`):** Added localized copy for all overlay privacy modes, redaction scopes, music-aware sound controls, live preview, Timeline bell tooltips, and multi-artist picker labels.

### 🛠️ Bug Fixes
- **Cascading event-loop freezes & Safe Mode unlock stalls:** Fixed synchronous `_load_albums_from_disk()` (`16.12s`) running on the main loop during Safe Mode toggles while multiple background watchers woke simultaneously.
- **Opaque video stream failure errors:** Fixed the `15s` frontend abort cutting off `/api/video-stream-qualities` before backend timeouts and erasing diagnostic details in favor of a generic error string, and added redacted `[STREAM-ERR]` logging for every failure/cancellation path.
- **Unlinked or misattributed multi-artist credits in Music Hub:** Fixed comma-separated fallback credits collapsing into one fake artist link and prevented ambiguous artist search results from linking to the wrong channel.
- **In-app notification privacy leaks & double chimes:** Separated `NOTIFICATION_ARRIVAL_EVENT` from `BELL_IMPACT_EVENT` to prevent doubled notification chimes, enforced fail-closed redaction across `NotificationToastStack` and `MiniTaskDock` in discreet mode, and kept full history accessible inside the Notification Center.
- **Misaligned or missing Timeline bell indicator:** Added the Notification Bell with live unread count labels directly to `TimelineTopBar.tsx` and refined `timeline-theme.css` and `index.css` motion/ring styling.

---

## Português (BR)

A versão **6.6.3** é uma grande atualização de **concorrência no servidor**, **privacidade de notificações** e **navegação no Music Hub** construída diretamente sobre a **6.6.2**. Ela introduz a **arquitetura multi-trilhos e watchdog dual-loop (`INV-031`)** (pools dedicados `video`/`music`/`watch`/`disk_io`, segundo event loop exclusivo para notificações, snapshots Copy-on-Write de álbuns que eliminam o congelamento de 16s ao desativar o Modo Seguro, orçamentos estritos de `22s`/`28s` na busca de qualidades de vídeo com diagnósticos `[STREAM-ERR]` redatados e tracebacks rotativos em `imagex_crash.log`), adiciona **Privacidade do Overlay de Notificações no App** por aparelho (`Completo` / `Discreto` / `Desligado`) com sinalização sutil no sino e controle de som durante música, entrega **créditos de artistas clicáveis no Music Hub** com **seletor multi-artista adaptativo** para toque e desambiguação mais inteligente no backend, e atualiza o cache atômico do Service Worker para **`v68`**.

### Novidades

#### ⚡ Arquitetura Multi-Trilhos, Deadlines Estritos de Stream e Watchdog Dual-Loop (`INV-031`)
- **Trilhos dedicados e event loop em segundo plano:** Adicionado `src/server/runtime_lanes.py` isolando tarefas pesadas em 4 pools `ThreadPoolExecutor` dedicados (`video=6`, `music=6`, `watch=4`, `disk_io=4` com drenagem de escritas ativas por até `3,0s` no desligamento) e um `BackgroundEventLoop` daemon exclusivo (`imagex-bg-loop`) para o `NotificationsScheduler`, mantendo Timeline, Music Hub e streaming de vídeo responsivos mesmo sob carga.
- **`HostPriorityGate` FIFO entre loops:** Atualizado `src/server/profile_directory_transport.py` com lock folha, fila FIFO com `asyncio.Event` por iteração, tratamento de cooldown e rastreamento de leituras em voo com `WeakKeyDictionary` para evitar contenção ou travamentos entre loops — sem alterar módulos imutáveis do Watch.
- **Snapshots Copy-on-Write de álbuns (fim do travamento de 16s ao desbloquear):** Publicado `_albums_snapshot` como `MappingProxyType` imutável com carregamento assíncrono single-flight no `disk_io_pool`, impedindo que desativar o Modo Seguro force rescan síncrono completo em disco (`_last_albums_dir_mtime = 0.0`).
- **Orçamento estrito de qualidades de stream (`22s` backend / `28s` frontend) e `[STREAM-ERR]`:** Aplicados deadlines rígidos e deduplicação single-flight atômica em `/api/video-stream-qualities`, logs `[STREAM-ERR]` redatados (mascarando segredos antes de truncar e ocultando host no Modo Seguro) e novo `qualitiesFetchClient.ts` preservando diagnósticos específicos até a interface do player.
- **Watchdog dual-loop e shutdown determinístico em 6 etapas:** Novo `src/server/event_loop_watchdog.py` monitorando `main_loop` e `bg_loop` com eventos de ping exclusivos e despejo rotativo de tracebacks via `faulthandler` em `imagex_crash.log` (`server_log_buffer.py`, rotação `> 5 MB`) antes de registrar `[LOOP-STALL]`.

#### 🔔 Privacidade do Overlay de Notificações no App e Sinalização Sutil no Sino
- **Modos de overlay por aparelho (`Completo` / `Discreto` / `Desligado`):** Adicionado `notificationPrivacy.ts` e atualizados `NotificationsSettingsSection.tsx`, `NotificationToastStack.tsx`, `MiniTaskDock.tsx` e `NotificationDrawer.tsx` para escolher entre cards completos, avisos discretos sem detalhes sensíveis ou nenhum overlay flutuante — mantendo o histórico completo dentro da Central aberta pelo sino.
- **Escopo configurável de ocultação (`Sensíveis` vs `Todas`):** Permite ocultar no modo discreto apenas criadores, mídias, caminhos, URLs e alertas da biblioteca (mantendo avisos genéricos de sistema/atualização) ou sempre exibir texto genérico em qualquer notificação flutuante.
- **Sinal sutil no sino e som adaptado durante música:** Novo `notificationArrival.ts` animando o sino com balanço suave e anel discreto na cor do tema (`NotificationBellButton.tsx`, `flyToBell.ts`), opção **Normal / Suave / Silenciar** para sons de notificação enquanto há música tocando (`soundEffects.ts`), **Prévia ao vivo** com botão **Testar aviso** nas Configurações e botão do sino diretamente em `TimelineTopBar.tsx`.

#### 🎤 Music Hub — Créditos de Artistas Clicáveis e Seletor Multi-Artista Adaptativo
- **Links canônicos de artistas em todo o player:** Adicionados `musicArtistLinks.ts` e `MusicArtistLinks.tsx` habilitando navegação direta para o artista em `MusicNowPlaying`, `MusicQueue`, `MusicPlayerBar`, `MusicLyricsView`, `MusicContextPanel`, `MusicTrackList`, `MusicTrackMenu`, `MusicArtist`, `NotificationMusicCard` e `MusicPopoutMiniPlayer`.
- **Experiência adaptativa desktop vs mobile:** No desktop (`>= 640px`), faixas com múltiplos artistas exibem botões `<button>` inline individuais separados por `, ` / ` feat. `; no celular/toque (`< 640px` ou ponteiro grosso), o toque abre `MusicArtistPickerSheet.tsx` (linhas `>= 48px` no `MusicBottomSheet` 120Hz com swipe para fechar e isolamento de `Escape` — zero `<button>` aninhados).
- **Desambiguação mais precisa no backend:** `youtube_music_catalog.py` agora exige correspondência exata e única do nome normalizado antes de vincular automaticamente um ID de artista remoto, e `ytmusic_innertube.py` separa créditos separados por vírgula corretamente em vez de mesclá-los em um único slug inválido.

#### 📦 Service Worker `v68`, Testes e Empacotamento
- **Cache atômico do App Shell `v68`:** Atualizado `frontend-mobile-preview/public/sw.js` para `imagex-app-shell-v68`.
- **Cobertura de testes ampliada:** Adicionadas as suítes `test_runtime_lanes_and_watchdog.py`, `test_video_stream_qualities_observability.py`, `qualitiesFetchClient.test.mjs`, `test_music_artist_links_unit.cjs` e `test_notification_overlay_privacy_unit.cjs`, além da atualização dos testes de contrato de UI da Timeline e do Music Hub.
- **Artefatos essenciais de release:** Publica o Instalador Windows (`IMAGEX-Setup-6.6.3.exe`), executável avulso `IMAGEX.exe`, APK Android assinado (`IMAGEX-Android-6.6.3.apk`), pacote web OTA, `FFprobe-Source.zip`, `SHA256SUMS.txt` e attestations SLSA Build Provenance.

### ⚡ Melhorias de Interface e Desempenho
- **Interface fluida sob carga em segundo plano:** Pools de threads dedicados e loop separado para notificações eliminam travamentos em cascata entre watchers, gravações em disco, remux de áudio no Music Hub e extração de qualidades de vídeo.
- **Desbloqueio do Modo Seguro sem travamentos:** Snapshots Copy-on-Write de álbuns eliminam o rescan síncrono de 16 segundos que ocorria ao desligar o Modo Seguro.
- **Diagnósticos de vídeo mais rápidos e claros:** Timeout desacoplado de `28s` no frontend e leitura única da resposta preservam os detalhes exatos do erro até a tela do player.
- **Controles de notificação mais limpos e paridade bilíngue 100% (`pt-BR` / `en-US`):** Textos traduzidos para os modos de privacidade do overlay, escopo discreto, som durante música, prévia ao vivo, tooltips do sino na Timeline e seletor multi-artista.

### 🛠️ Correções
- **Congelamentos em cascata no event loop e travamento ao desligar o Modo Seguro:** Corrigido o `_load_albums_from_disk()` síncrono (`16,12s`) rodando no loop principal durante a alternância do Modo Seguro enquanto múltiplos watchers acordavam juntos.
- **Erros genéricos na busca de stream de vídeo:** Corrigido o abort de `15s` no frontend que cortava `/api/video-stream-qualities` antes do timeout do backend e descartava o diagnóstico real, com log `[STREAM-ERR]` redatado em todo caminho de falha ou cancelamento.
- **Créditos multi-artista incorretos ou sem separação no Music Hub:** Corrigidos créditos de fallback separados por vírgula que colapsavam em um único link falso e evitados vínculos ambíguos com canais errados.
- **Vazamento de detalhes no overlay e sons duplicados:** Separado `NOTIFICATION_ARRIVAL_EVENT` de `BELL_IMPACT_EVENT` para evitar chimes duplicados, aplicada ocultação fail-closed em `NotificationToastStack` e `MiniTaskDock` no modo discreto e preservado o histórico completo na Central.
- **Sino de notificações ausente na barra da Timeline:** Adicionado o sino com contador acessível de não lidas diretamente em `TimelineTopBar.tsx` e refinados os estilos de animação/anel em `timeline-theme.css` e `index.css`.
