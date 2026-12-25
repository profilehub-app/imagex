# IMAGEX — Invariantes Arquiteturais, ADRs & Cicatrizes Reais

> Cada entrada documenta uma decisão que pode parecer "estranha" em leitura superficial, mas protege o app contra regressões graves já vistas em produção. **Antes de simplificar ou refatorar qualquer área abaixo, leia a invariante correspondente.**

---

### INV-001: Remux DASH MP4 → M4A `faststart` em RAM & Patch de Duração `moov` (iOS CoreMedia)
- **Regra / Contrato Intocável:** Streams de áudio DASH fragmentados (`itag 139/140`, `ftyp=dash`, `mvex` + `stts` vazio) DEVEM ser remuxados em RAM para M4A progressivo `faststart` (ou ter durações `mvhd`/`tkhd`/`mdhd` zeradas como fallback com prefixo byte-0 preparado). Requisições `HEAD` DEVEM ignorar remux completo quando não houver cache.
- **Por que existe (evidência real no código/git):** Commit `553431b` (*remux DASH m4a to faststart M4A in RAM and harden iOS watchdogs*); `src/server/music_sources/mp4_remux.py` (`has_fragmented_dash_moov`, `remux_dash_mp4_to_progressive_m4a`); `src/server/music_sources/stream_proxy.py` (`_ensure_remuxed_m4a` com timeout 15s e cooldown 45s, `_inspect_and_patch_dash_moov`, `_prime_patched_mp4_prefix`, bypass de `HEAD`).
- **O que quebra se mexer (blast radius):** Apple CoreMedia/AVFoundation (iOS Safari/PWA) soma `moov` + `moof`, reportando **2x a duração real** (segunda metade muda) e dispara dezenas de requests `Range` de ~160 KB (stalls >10s em LAN/Tailscale).
- **Arquivos afetados:** `src/server/music_sources/mp4_remux.py`, `src/server/music_sources/stream_proxy.py`, `tests/test_music_mp4_remux.py`, `tests/test_music_dash_duration_fix.py`.

### INV-002: `googlevideo.com` — `Range: bytes=0-` Sintético, Strip de `If-Range`, Tradução de Suffix Range e Passthrough `416`
- **Regra / Contrato Intocável:** Em GETs sem `Range` para `googlevideo.com`, enviar `Range: bytes=0-` upstream (convertendo `206` integral de volta para `200`). Nunca encaminhar `If-Range` nem `ETag`/`Last-Modified` do upstream. Traduzir suffix ranges (`bytes=-N`) em `bytes=start-end` via probe `0-1`. Repassar HTTP `416` com `Content-Range` e emitir `Cache-Control: private, max-age=300` em áudio `200`/`206`.
- **Por que existe (evidência real no código/git):** Commits `aaa5772` e `3b1de8e`; `src/server/music_sources/stream_proxy.py` (`open_proxied_audio_stream`: `Accept-Encoding: identity`, gate `If-Range`, `Range: bytes=0-`, tradução de suffix range, passthrough `416`, `Cache-Control: private, max-age=300`, normalização `206→200`).
- **O que quebra se mexer (blast radius):** GETs sem `Range` sofrem throttle para ~32 KB/s (travando em ~480 KB); `no-store` impede CoreMedia de costurar ranges `206`; converter `416` em `502` quebra EOF no AVFoundation; repassar `Last-Modified` vaza datas de 2007.
- **Arquivos afetados:** `src/server/music_sources/stream_proxy.py`, `tests/test_music_stream_eof_proxy.py`.

### INV-003: Isolamento de Cooldown `yt-dlp`, `_COOLDOWN_EPOCH`, Rotação Cookieless e Semáforo Shielded
- **Regra / Contrato Intocável:** `stream_bot_check` (HTTP 503) fica restrito a LRU por `video_id` (TTL 20s, máx 256) e NUNCA aciona o cooldown global. Cooldown global escalonado (`30s → 60s → 120s → 180s`) é exclusivo de HTTP `429` (`stream_rate_limited`) e protegido por `_COOLDOWN_EPOCH`. Classificar bot-check **antes** de `video unavailable`. Rotacionar clientes `("android_vr", "tv_simply", "ios")` sem `cookiefile` e segurar `extraction_slots = asyncio.Semaphore(3)` em task shielded até a thread `yt-dlp` terminar.
- **Por que existe (evidência real no código/git):** Commits `9746458` (*shield semaphore*) e WIP em `src/server/music_sources/ytdlp_guard.py` (`classify_ytdlp_youtube_error`, `build_youtube_client_variants`, `_validate_cookiefile` checando `is_symlink()` antes de `resolve()`, `get_ytdlp_cache_dir` sem fallback `/tmp`/`%TEMP%`, `check_youtube_bot_cooldown`, `record_youtube_bot_check`, `record_youtube_success`, `pace_youtube_offline_download`) + `src/server/music_router.py` (`_run_extracted`, `extraction_slots`).
- **O que quebra se mexer (blast radius):** Uma única faixa com challenge envenena todo o Music Hub; sucesso atrasado em voo apaga proteção `429` ativa; enviar cookies a `android_vr`/`ios` quebra extração; cancelar HTTP sem task shielded empilha threads `yt-dlp` sem limite.
- **Arquivos afetados:** `src/server/music_sources/ytdlp_guard.py`, `src/server/music_router.py`, `src/server/music_sources/stream_proxy.py`, `tests/test_ytdlp_guard.py`.

### INV-004: Gate Estrito `stream_bot_check` & Host YouTube IFrame Único (Sem React Portal)
- **Regra / Contrato Intocável:** `youtubeEmbedFallback` ativa SOMENTE após `HTTP 503` + `X-ImageX-Stream-Error: stream_bot_check` verificados — nunca em timeout, `AbortError`, rede lenta, `429` ou `502`. `MusicYoutubeEmbedHost` é montado **uma única vez** em `position: fixed` sobre `[data-music-yt-stage-slot="true"]` (mínimo `200×200px` para ToS do YouTube), nunca reparented por React Portal.
- **Por que existe (evidência real no código/git):** `frontend-mobile-preview/src/services/musicStreamProbe.ts` (`isStrictBotCheckProbe`, `probeStreamStatus`); `frontend-mobile-preview/src/components/music/player/MusicYoutubeEmbedHost.tsx` (`MIN_TOS_PX = 200`); `frontend-mobile-preview/src/App.tsx`.
- **O que quebra se mexer (blast radius):** Reparenting por Portal recarrega o iframe e corta a música ao abrir/fechar Now Playing; afrouxar o probe troca o usuário para iframe em oscilações normais de rede; tamanho `< 200×200px` viola ToS da API do YouTube.
- **Arquivos afetados:** `frontend-mobile-preview/src/services/musicStreamProbe.ts`, `frontend-mobile-preview/src/components/music/player/MusicYoutubeEmbedHost.tsx`, `frontend-mobile-preview/src/services/youtubeIframeApiLoader.ts`, `frontend-mobile-preview/src/App.tsx`.

### INV-005: Bypass Web Audio no iOS WebKit, `.volume` Somente Leitura e Gate `el.seekable`
- **Regra / Contrato Intocável:** Em `isIosWebKit()`, `MusicAudioEngine` DEVE ignorar `MusicAudioGraph` (`AudioContext`) sempre que DSP ativo (EQ/loudness/crossfade/espectro) estiver desligado, e definir `navigator.audioSession.type = 'playback'`. Sincronizar volume alterando também `el.muted`. Antes de fazer seek no iOS, checar `el.seekable` TimeRanges em vez de apenas `el.readyState >= 1`.
- **Por que existe (evidência real no código/git):** Commits `0208c59` e `90e0979`; `frontend-mobile-preview/src/components/music/player/MusicAudioEngine.tsx` (`canSeekElementTo`, `setIosAudioSessionType`, `ensureAudioGraphIfNeeded`, `applyVolumeAndMaster`); `frontend-mobile-preview/src/services/musicVolumePlatform.ts`.
- **O que quebra se mexer (blast radius):** Passar `<audio>` pelo `AudioContext` no iOS Safari suspende áudio em tela bloqueada; ignorar `.muted` quebra mudo em dispositivos onde `.volume` é somente leitura; seek com `readyState >= 1` falha silenciosamente no iOS.
- **Arquivos afetados:** `frontend-mobile-preview/src/components/music/player/MusicAudioEngine.tsx`, `frontend-mobile-preview/src/services/musicAudioGraph.ts`, `frontend-mobile-preview/src/services/musicVolumePlatform.ts`.

### INV-006: Serialização `ArrayBuffer` Antes da Transação IndexedDB & Autocura de Conexão (iOS WebKit)
- **Regra / Contrato Intocável:** Converter `Blob` → `ArrayBuffer` **antes** de abrir a transação IDB `readwrite`; armazenar `ArrayBuffer` e reconstruir `Blob` na leitura com sniffing de MIME (`ftyp`/WebM/Ogg/FLAC) e checagem cross-realm `isArrayBufferLike`. Registrar `db.onclose`, `db.onversionchange` e `request.onblocked` limpando `dbPromise`.
- **Por que existe (evidência real no código/git):** Commits `b187066` e `a12edc1`; `frontend-mobile-preview/src/services/musicOfflineDb.ts` (`resetMusicOfflineDbConnection`, `isArrayBufferLike`, `sniffAudioMimeFromBuffer`, `openMusicOfflineDb`).
- **O que quebra se mexer (blast radius):** `await blob.arrayBuffer()` dentro de transação IDB aberta dispara auto-commit no WebKit (`TransactionInactiveError`); gravar `Blob` cru trava downloads offline consecutivos no iOS Safari/PWA; handle fechado sem reset quebra leituras até recarregar a página.
- **Arquivos afetados:** `frontend-mobile-preview/src/services/musicOfflineDb.ts`, `frontend-mobile-preview/src/services/photoOfflineDb.ts`, `scripts/test_music_offline_db_unit.cjs`.

### INV-007: Vídeos Offline em OPFS — Nomes Únicos, `saveEpochs` Anti-Ressurreição e Ref-Count de Playlists
- **Regra / Contrato Intocável:** Cada escrita OPFS gera nome único (`safeOpfsFileName`); retomadas validam `existingFile.size` e `truncate(resumeAt)`. `readOpfsVideoFile` retorna `file.slice(0, file.size, mimeType)` (zero cópia integral em RAM). `removeOfflineVideo` incrementa `saveEpochs`. `removeTimelinePlaylistOffline` conta referências de `offlineVideoId` entre manifestos restantes antes de apagar bytes; `resolveDownloadSource` desenrola até 4 camadas de `/api/proxy-video-stream?url=...`.
- **Por que existe (evidência real no código/git):** Commits `bb284a6` (*HTTP Range 206 pause/resume across OPFS, worker, and IDB*) e `6fa7977` (*OPFS GC*); `frontend-mobile-preview/src/services/videoOfflineDb.ts` (`safeOpfsFileName`, `readOpfsVideoFile`, `sweepOrphanOpfsVideoFiles`, `removeOfflineVideo`, `streamResponseToOpfs`); `frontend-mobile-preview/src/services/timelinePlaylistOffline.ts` (`removeTimelinePlaylistOffline`, `resolveDownloadSource`).
- **O que quebra se mexer (blast radius):** Vídeos de centenas de MB em RAM causam crash OOM no mobile; sobrescrita in-place corrompe cópia offline existente em queda de rede; exclusão sem `saveEpochs` permite que download em voo ressuscite vídeo apagado; exclusão sem ref-count quebra outras playlists offline.
- **Arquivos afetados:** `frontend-mobile-preview/src/services/videoOfflineDb.ts`, `frontend-mobile-preview/src/services/videoOfflineOpfsWorker.ts`, `frontend-mobile-preview/src/services/timelinePlaylistOffline.ts`.

### INV-008: Proxy HLS — Não Substituir `master.m3u8` em Filha, Strip `Range` em Manifesto `206` e Variante H.264 no Slot 0
- **Regra / Contrato Intocável:** Se playlist/segmento filho HLS falhar, tentar 1 retry na URL exata e retornar o erro — NUNCA devolver `master.m3u8`. Se probe `Range` (ex.: `bytes=0-1` do iOS Safari) em `.m3u8` retornar `206`, descartar, remover `Range` e buscar manifesto inteiro. Remover `Content-Length` quando `Content-Encoding != identity`. Em `rewrite_hls_playlist`, remover codecs incompatíveis (`av01`/`vp09`/`hev1`/`hvc1`) havendo H.264/neutro e promover a variante mais próxima de `480..720p` para o slot 0.
- **Por que existe (evidência real no código/git):** Commit `89f00ba` (*prioritize H.264 HLS for iOS*); `src/server/server.py` (tratamento de filha HLS, strip de `Content-Length`, retry `206` de manifesto); `src/core/network_profiles.py` (`codec_compatibility_rank`, `rewrite_hls_playlist`).
- **O que quebra se mexer (blast radius):** Devolver `master.m3u8` em playlist filha viola RFC 8216 e dispara `MEDIA_ERR_DECODE` no AVFoundation; 2 bytes de `206` quebram parser `.m3u8`; AV1/VP9 ou 144p/4K no slot 0 falha decodificação ou trava boot do HLS nativo no iOS.
- **Arquivos afetados:** `src/server/server.py`, `src/core/network_profiles.py`, `tests/test_safari_hls_eporner_and_deleted_detection.py`, `tests/test_video_portal_ios_and_profile_pagination.py`.

### INV-009: Save de Vídeo da Timeline — Verificação Estrita de Áudio/URL HLS e Rastreamento por Inode (`st_dev:st_ino`)
- **Regra / Contrato Intocável:** `hls_master_has_audio_video` rejeita masters sem marcador HLS na URL (`.m3u8`, `/hls/`, `/hls_variant/`, `/hls_playlist/`) e exige que toda variante `#EXT-X-STREAM-INF` vincule grupo `TYPE=AUDIO` declarado ou `CODECS` muxado de vídeo+áudio. `TimelineVideoSaver.reserve_folder` persiste `st_dev:st_ino` em transação SQLite `BEGIN IMMEDIATE`.
- **Por que existe (evidência real no código/git):** `src/server/timeline_video_save.py` (`select_playable_format`, `hls_master_has_audio_video`, `reserve_folder`, `directory_identity`).
- **O que quebra se mexer (blast radius):** URL HLS sem marcador vai direto para `<video src>` e falha; salvar HLS sem faixa de áudio produz vídeos mudos; sem inode, renomear pasta do criador externamente divide vídeos em pastas duplicadas.
- **Arquivos afetados:** `src/server/timeline_video_save.py`, `tests/test_timeline_video_save_all_sources.py`, `tests/test_timeline_playlist_batch_and_offline.py`.

### INV-010: Ordem de Locks de Avatares (`host_sem` Fora de `_GLOBAL_SEMAPHORE`) & Não-Cache de Challenges
- **Regra / Contrato Intocável:** Adquirir sempre `host_sem` (`Semaphore(2)`) **fora** de `_GLOBAL_SEMAPHORE` (`Semaphore(6)`), colocando `asyncio.timeout(...)` **dentro** de ambos os locks. Páginas de challenge anti-bot (`looks_like_challenge_page`) retornam `confirmed_empty=False` (`status: "error"`, backoff 60s) e nunca entram no cache negativo `not_found` (900s). Watch history enriquece avatares apenas com `{ enrichOnly: true }`.
- **Por que existe (evidência real no código/git):** `src/server/profile_hub_avatar_service.py` (`_GLOBAL_SEMAPHORE`, `_host_semaphore`, `_resolve_uncached`); `docs/profile-hub-avatar-architecture.md`.
- **O que quebra se mexer (blast radius):** Inverter locks deixa um único host lento esgotar todos os 6 slots globais e estourar timeouts de outros provedores; cachear challenge como `not_found` deixa avatares em branco por 15 minutos; omitir `enrichOnly` bagunça ordem `watchedAt`.
- **Arquivos afetados:** `src/server/profile_hub_avatar_service.py`, `frontend-mobile-preview/src/components/profile-hub/common/SourceAvatar.tsx`, `frontend-mobile-preview/src/store/useProfileAvatarStore.ts`.

### INV-011: Proxy de Imagem — Validação por Magic Bytes & `MIN_IMAGE_BYTES = 16`
- **Regra / Contrato Intocável:** `/api/proxy-image` DEVE validar magic bytes reais de imagem (ou SVG sem `<script>`) via `sniff_image_mime` / `is_valid_image_response` (`MIN_IMAGE_BYTES = 16`) ANTES de gravar no cache imutável em disco, disparando retry anti-hotlink em `401`/`403` e em respostas `200 OK` HTML/JSON inválidas. Nunca reintroduzir piso mínimo de ~1 KB.
- **Por que existe (evidência real no código/git):** Commit `2e81175` (*imx.to 502 redirects*); `src/server/proxy_image_guard.py` (`MIN_IMAGE_BYTES = 16`, `sniff_image_mime`, `is_valid_image_response`); `docs/profile-hub-avatar-architecture.md`.
- **O que quebra se mexer (blast radius):** Respostas `200 OK` com HTML de bloqueio/Cloudflare envenenam permanentemente o cache em disco; piso de ~1 KB rejeita avatares raster pequenos legítimos.
- **Arquivos afetados:** `src/server/proxy_image_guard.py`, `src/server/server.py`.

### INV-012: Safe Mode — Isolamento Multi-Tenant de Domínios e Exclusão de Pastas Catch-All
- **Regra / Contrato Intocável:** `record_learned_domain` e `_canonical_learned_domain` NUNCA podem colapsar hosts multi-tenant (`github.io`, `blogspot.*`, `vercel.app`, `pages.dev`, `wordpress.com`, etc.) para o domínio raiz, nem aprender sufixos públicos ou fontes builtin `mixed`/`sfw`. `is_generic_folder` exclui baldes genéricos (`Geral`, `General`, `Downloads`, `Extracted`, `Default`, etc.) de propagar classificação NSFW para a pasta.
- **Por que existe (evidência real no código/git):** Commits `2e81175` e `a11898f`; `src/server/content_safety_service.py` (`_GENERIC_CATCHALL_FOLDERS`, `is_generic_folder`, `_SHARED_MULTI_TENANT_SUFFIXES`, `record_learned_domain`).
- **O que quebra se mexer (blast radius):** Um único link NSFW em `foo.github.io` bloquearia todo `github.io` sob Safe Mode; um item NSFW em `Downloads`/`Geral` ocultaria a biblioteca geral inteira do usuário.
- **Arquivos afetados:** `src/server/content_safety_service.py`, `tests/test_content_safety_core.py`, `tests/test_content_safety_review_fixes.py`.

### INV-013: Semáforos de Concorrência Desacoplados no Servidor
- **Regra / Contrato Intocável:** Manter `_interactive_extraction_semaphore` (`Semaphore(2)`), `_batch_photo_semaphore` (`Semaphore(3)`) e `_video_download_semaphore` (`Semaphore(3)`) como pools separados.
- **Por que existe (evidência real no código/git):** Commit `96a3c9f` (*prevent event-loop stalls during offline album saves*); `src/server/server.py`.
- **O que quebra se mexer (blast radius):** Unificar em um único semáforo permite que lotes de fotos ou downloads longos de vídeo travem extrações interativas imediatas no `ExtractorView`.
- **Arquivos afetados:** `src/server/server.py`.

### INV-014: Player Universal — Pilha `Escape` Capture-Phase, Zero Botões Aninhados & `touch-action: pan-y`
- **Regra / Contrato Intocável:** Todos os overlays do player (`MENU: 500` → `MINI_PLAYER: 100`) registram-se em um único listener `keydown` em capture-phase (`playerOverlayStack.ts`) com `stopImmediatePropagation()` e respeito a `<dialog open>` (`PLAYER_OVERLAY_LAYER_ATTR`). Superfícies de vídeo usam `<div data-video-surface>` (nunca `<div role="button">` contendo `<button>`), mantêm `touch-action: pan-y` (cancelando hold-`2x` em `>10px`) e layout por CSS `@container`. Animações de saída `<dialog>` exigem guard `[data-closing="true"]` (Firefox Bug 1882408).
- **Por que existe (evidência real no código/git):** `frontend-mobile-preview/src/components/video-player/engine/playerOverlayStack.ts` (`PLAYER_OVERLAY_PRIORITY`, `isExternalDialogBlocking`, `registerPlayerOverlayLayer`); `docs/video-player-architecture.md`.
- **O que quebra se mexer (blast radius):** `stopPropagation()` em bubble deixa `Escape` no menu de qualidade fechar também a Watch View/Modal; `role="button"` aninhado sequestra toque de Play e quebra WCAG 4.1.2; `touch-action: none` congela rolagem do feed mobile.
- **Arquivos afetados:** `frontend-mobile-preview/src/components/video-player/engine/playerOverlayStack.ts`, `frontend-mobile-preview/src/components/video-player/ui/UniversalVideoPlayer.tsx`, `docs/video-player-architecture.md`.

### INV-015: Régua Vertical Desktop 0.0px — Absorção de Scrollbar, Callback Ref, `<header>` e Trap `calc(none + ...)`
- **Regra / Contrato Intocável:** Absorver a scrollbar de `<main>` dentro do gutter direito de `16px` (`padding-right: max(0px, calc(G - S))`). Medir `<main>` com **callback ref + state (`setMainRef` / `mainEl`)** + `ResizeObserver` + `MutationObserver(['data-ambient-mesh', 'class'])`. Manter `<header class="imagex-top-header-inner glass-panel">` como `<header>` (não `<div>`). Nunca usar `--app-desktop-shell-max-width: none` (usar `100%`). Importar `timeline-theme.css` estritamente **após** `index.css` em `main.tsx`.
- **Por que existe (evidência real no código/git):** Commits `e4ad6e5`, `23b7382`, `4686926`; `frontend-mobile-preview/src/App.tsx` (`setMainRef`, `mainEl`, `data-ambient-mesh`); `docs/DESKTOP_LAYOUT_WIDTH_ARCHITECTURE.md`.
- **O que quebra se mexer (blast radius):** `useRef` falha no boot inicial enquanto `/api/content-safety/status` atrasa `<main>`; sem `MutationObserver`, alternar Ambient Mesh desloca páginas em 4px; `none` quebra `calc(none + 16px)` nas views; `<header>` como `<div>` aplica vidro 3D errado.
- **Arquivos afetados:** `frontend-mobile-preview/src/App.tsx`, `frontend-mobile-preview/src/main.tsx`, `frontend-mobile-preview/src/index.css`, `docs/DESKTOP_LAYOUT_WIDTH_ARCHITECTURE.md`.

### INV-016: Cache Atômico do Service Worker (`sw.js`) & `DynamicUIStaticFiles`
- **Regra / Contrato Intocável:** `sw.js` NUNCA cacheia `/api/*`, `/ws/*`, origens cruzadas, requisições `Range`, ou destinos `audio`/`video`. `refreshShellFromNetwork` confirma que TODOS os `/assets/*` JS/CSS retornaram `200` não-HTML ANTES de gravar `/index.html`, e todo release visual incrementa `APP_SHELL_CACHE`. O backend `DynamicUIStaticFiles` re-resolve `frontend-mobile-preview/dist` dinamicamente com `no-cache` em `index.html`/`sw.js`/`manifest` e `immutable` em `assets/*`.
- **Por que existe (evidência real no código/git):** Commits `06ebb1e` (*unify offline full-shell boot and prevent 404 denial poisoning*) e `144512c`; `frontend-mobile-preview/public/sw.js` (`APP_SHELL_CACHE`, `shouldBypassCache`, `refreshShellFromNetwork`); `src/server/server.py` (`_resolve_ui_directory`, `DynamicUIStaticFiles`).
- **O que quebra se mexer (blast radius):** Gravar `index.html` antes dos assets corrompe o boot offline em deploy parcial; cachear `Range`/mídia quebra streaming no Safari/Chrome; não incrementar `APP_SHELL_CACHE` prende browsers/WebView2 em bundles antigos.
- **Arquivos afetados:** `frontend-mobile-preview/public/sw.js`, `src/server/server.py`, `scripts/test_music_offline_boot_unit.cjs`.

### INV-017: Runtime PyInstaller Congelado — Limpeza de `_MEIPASS` & Separação `.imagex-installed`
- **Regra / Contrato Intocável:** Antes de relançar o `.exe` congelado após auto-update, `_clean_relaunch_env` DEVE remover `_PYI_*`, `_MEIPASS*` e entradas `PATH`/`PLAYWRIGHT_*` apontando para o `sys._MEIPASS` atual. Novos arquivos graváveis DEVEM usar `get_app_base_dir()` (`IMAGEX_DATA_DIR` → `.imagex-installed` → `%LOCALAPPDATA%\IMAGEX` → diretório portátil → raiz do repo).
- **Por que existe (evidência real no código/git):** `src/updater/updater.py` (`_clean_relaunch_env`); `src/core/runtime_paths.py` (`INSTALLED_MARKER_FILENAME`, `get_app_base_dir`); `tests/test_updater_safe_executable.py`.
- **O que quebra se mexer (blast radius):** Herdar `_MEIPASS` faz o novo `.exe` falhar ao iniciar quando o bootloader pai apaga a pasta temporária; gravar junto a `sys.executable` falha por permissão em instalações sob Program Files.
- **Arquivos afetados:** `src/updater/updater.py`, `src/core/runtime_paths.py`, `tests/test_runtime_paths_and_purity.py`.

### INV-018: Módulos Imutáveis, Precedência Estrutural, Zero-Remount Watch & Hitbox Estacionária
- **Regra / Contrato Intocável:** Módulos imutáveis (Smart Shorts, Source Comments/Watch Audience e descoberta estrutural do Profile Hub) exigem consentimento escrito do usuário. Conectores autodescobertos sem `profile` (`not vp_conn.profile`) nunca sobrepõem extratores estruturais (`portal_state`, `portal_tube`, `portal_grid`), nem usam thumbnail como `avatarUrl`/`bannerUrl`. `TimelinePreviewView` mantém árvore React única (`display:contents`) no resize. Botões Camada 2 mantêm `<button>` externo estacionário (animando apenas `.btn-shell` com `pointer-events: none`) e nunca aplicam `linear(...)` com overshoot em `opacity`.
- **Por que existe (evidência real no código/git):** `PROJECT_RULES.md`; `AGENTS.md` (Seção 4); `src/server/profile_hub_service.py`; `docs/profile-hub-watch-view.md`; `docs/motion-system.md`; commit `835ec66`.
- **O que quebra se mexer (blast radius):** Perda de extração de perfis em portais principais; remount no resize mata `<video>` ao vivo; mover o `<button>` externo causa cliques perdidos na borda superior (`y = 3px`); overshoot em `opacity` causa flicker de alpha clamping.
- **Arquivos afetados:** `PROJECT_RULES.md`, `AGENTS.md`, `src/server/profile_hub_service.py`, `frontend-mobile-preview/src/components/views/TimelinePreviewView.tsx`, `docs/motion-system.md`.

---

## Armadilhas Técnicas Observadas (Notas Não-Bloqueantes para Fases Futuras)

> Registradas em modo somente leitura na Fase 1 (nenhum arquivo existente foi alterado):
1. **Divergência de nome SQLite no poller de notificações musicais:** `src/server/music_notifications_poller.py` abre `library.sqlite`, enquanto `src/server/music_router.py` persiste o banco real em `catalogue.sqlite3`. O polling em segundo plano de lançamentos/podcasts pode retornar `0` silenciosamente quando `library.sqlite` não existe.
2. **Resolução dividida de `BASE_DIR`:** `src/core/runtime_paths.py` respeita `IMAGEX_DATA_DIR` e `.imagex-installed`, mas `src/server/server.py`, `src/server/video_service.py` e `src/server/trash_service.py` ainda possuem lógica legada derivada de `os.path.dirname(sys.executable)`.
3. **Montagem condicional de `/api/music`:** `src/server/server.py` só registra o Music Hub quando `IMAGEX_MUSIC_LAB=1` (definido por padrão apenas em `src/main.py`). Rodar `uvicorn src.server.server:app` diretamente sem essa variável omite as rotas musicais.
4. **Ciclo de imports entre stores Zustand:** `useAppStore.ts` ↔ `useContentSafetyStore.ts` ↔ `safeModeTeardown.ts` — qualquer chamada `.getState()` no escopo de módulo causa TDZ (`ReferenceError`). Use injeção de sink como em `frontend-mobile-preview/src/services/backgroundActivityStore.ts`.
5. **Drift de `theme-color`:** `frontend-mobile-preview/src/App.tsx` usa `#090b11` para `dark-slate`, enquanto `frontend-mobile-preview/src/hooks/useMobileViewport.ts` usa `#0b0f19`; `OverlaySyncHost.tsx` faz fallback `'dark'` (chave inexistente).
6. **Script de tradução com warning de parse JS:** `scripts/verify_full_app_translations.py` encerra com código `0`, porém emite `ReferenceError: musicHubTranslationsPtBR is not defined` (reportando 0 chaves). A checagem efetiva de paridade bilíngue está em `tests/test_translation_integrity.py` e `tests/test_music_ui_regression.py`.
