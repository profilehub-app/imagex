# Plano Mestre de Execução Sequencial · IMAGEX Music Hub & Backend

> **Guia oficial de execução passo a passo (`Fase 1 → Fase 14`)** na branch `feat/music-backend`.  
> Unifica **100%** dos marcos de [docs/music-plan-2-catalog.md](music-plan-2-catalog.md) (`C1–C5`, `F1–F5`) e [docs/music-plan-3-uiux.md](music-plan-3-uiux.md) (`U1–U9`) em uma **trilha estritamente topológica** (zero dependências circulares, zero *forward references*), preservando integralmente a base já pronta em [docs/music-plan-1-core.md](music-plan-1-core.md) (`S1–S6`, gates `A1–A10`).

---

## 0. Regras Inegociáveis e Armadilhas Reais do Código (Ler Antes da Fase 1)

### 0.1 Restrições Globais (Valem para TODAS as 14 Fases)
1. **Branch e Escopo:** trabalhar exclusivamente em `feat/music-backend`. **Zero alteração** na `main`, em `data/albums/`, `data/videos/`, nem nos módulos intocáveis (`PROJECT_RULES.md`):
   - `frontend-mobile-preview/src/components/profile-hub/timeline/ProfileTimelineView.tsx`
   - `frontend-mobile-preview/src/components/video-player/*` *(consumir `useMediaSession` sem editar!)*
   - `frontend-mobile-preview/src/store/usePersistentPlayerStore.ts`, `useMiniPlayerStore.ts`
   - `src/server/content_safety_*.py`, `src/server/smart_shorts_detector.py`, `src/server/profile_hub_comment_*.py`
   - `frontend-mobile-preview/src/components/views/{VideosView,GalleryView,ShortsView}.tsx`
   - `frontend-mobile-preview/src/components/common/VideoPlayerModal.tsx`
   - `frontend-mobile-preview/src/components/profile-hub/{AllPlaylistsPanel,PlaylistsSection}.tsx`, `AddToPlaylistModal.tsx`, `SourceComments.tsx`
2. **Zero novas dependências externas:** proibido `npm install` ou `pip install` de bibliotecas novas. Usar somente o que já está em `requirements.txt` e `frontend-mobile-preview/package.json`.
3. **Produto honesto:** foco exclusivo em **Biblioteca Local IMAGEX, YouTube Music, Spotify (importação pública de playlists) e Podcasts RSS**. **Sem Deezer**, sem métricas inventadas (streams, ouvintes mensais ou seguidores).
4. **Visual, Motion & i18n:** 100% aderente aos tokens `--tl-*` nos 5 temas (`DESIGN.md`), animações GPU-only (`docs/motion-system.md`), Mobile-First adaptativo (`320 px → 1440 px+` em árvore React única) e 100% bilíngue (`pt-BR` e `en-US` via `i18n/musicHubTranslations.ts` acoplado a `translations.ts`, preservando `musicLab`).
5. **Safe Mode soberano:** qualquer recurso novo (cache, áudio, Dual-Deck, Pop-out PiP, SSE Connect/Jam, notificações) registra seu cleanup em `services/musicSafetySession.ts`.

### 0.2 Armadilhas Reais Verificadas no Código (Obrigatório Respeitar)
| Arquivo real | Regra obrigatória para não quebrar testes ou recursos existentes |
|---|---|
| `src/server/music_router.py:493-503` + `tests/test_music_router.py:59,64` | `GET /api/music/tracks/{id}/lyrics` **sem query param** DEVE continuar retornando `{"text": ...}` ou `404 lyrics_not_available`. Usar **`?format=structured`** para o JSON `{mode, lines, plain_text, source_label}` em U7 (Fase 11). |
| `src/server/music_library.py:175` + `tests/test_music_library.py:127` | Exportar `CURRENT_SCHEMA_VERSION` (`3` na Fase 2, `4` na Fase 7, `5` na Fase 13), encadear migrações `1→2→3→4→5`, rejeitar `version > CURRENT_SCHEMA_VERSION` (mantendo a proteção `version=99` da L107) e atualizar L127 para `== CURRENT_SCHEMA_VERSION`. |
| `frontend-mobile-preview/src/components/music/MusicLabView.tsx` + `scripts/test_music_release_merge_unit.cjs:159` | O teste lê o código-fonte de `MusicLabView.tsx` e exige `/await\s+hydrateOfflineLibrary\(\);[\s\S]{0,160}await\s+listReleasesApi\(\)/`. Manter esse `useEffect` de bootstrap dentro de `MusicLabView.tsx` ao encapsular `MusicHubShell`. |
| `frontend-mobile-preview/src/services/musicOfflineDb.ts` + `scripts/test_music_offline_db_unit.cjs:30-36` | Manter `MUSIC_OFFLINE_DB_NAME = 'imagex_music_offline_v1'` (evoluir apenas `MUSIC_OFFLINE_DB_VERSION` `1→5`). O teste fatia o arquivo de `removeOfflineTrack` até o EOF e proíbe menção a `liked_tracks`/`user_playlists` ali: **inserir TODAS as novas funções v2–v5 ACIMA de `removeOfflineTrack`**. |
| `frontend-mobile-preview/src/store/useMusicStore.ts` + `types/musicLab.ts` | Preservar o nome exato **`likedTracks`** (não renomear para `likedIds`) e, em `MusicPlaylistEntryV2`, preservar **`playlist_position: number`** e **`added_at: number`** (Unix ms) no IDB/frontend. |
| `frontend-mobile-preview/src/App.tsx:146-181` + `TopHeader.tsx:135` | **`Ctrl/Cmd + Shift + L`** é o Quick Lock global do Safe Mode e **`Ctrl/Cmd + K`** é o `CommandPalette` global. Usar **`/`** ou **`Ctrl/Cmd + Shift + F`** para Busca Musical e **`Ctrl/Cmd + Shift + B`** para filtro do Rail de Biblioteca. |
| `frontend-mobile-preview/src/components/layout/MiniTaskDock.tsx` + `NotificationToastStack.tsx` | Atualizar os **3 blocos** de `MiniTaskDock.tsx` (`mobilePillRef` L249, `desktopPillRef` L280, `expandedDockRef` L321-322) com `bottom: calc(var(--music-bottom-offset, env(safe-area-inset-bottom, 0px)) + 12px)`. `NotificationToastStack.tsx` fica no topo (`fixed top-16`) e recebe `top: calc(env(safe-area-inset-top, 0px) + 64px)`. |
| `src/server/music_lan_app.py:26-33` | Incluir `"app-icon.png"`, `"apple-touch-icon.png"`, `"favicon-16x16.png"`, `"favicon-32x32.png"` em `_ALLOWED_ROOT_FILES` e headers `Cache-Control: no-cache`, `X-Accel-Buffering: no` nos endpoints SSE. |

### 0.3 Gate Obrigatório ao Final de CADA Fase
Nenhuma fase é considerada concluída antes destes 4 comandos passarem 100% verdes:
```powershell
pytest tests/test_music_*.py -q
Get-ChildItem scripts/test_music_*_unit.cjs | ForEach-Object { node $_.FullName }
node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json
git diff --name-only 845ce12..HEAD
```

---

## Mapa Sequencial de Execução (`Fase 1 → Fase 14`)

| Fase | Nome | Origem (Planos 2 & 3) | Dependência | Camada |
|---|---|---|---|---|
| **01** | Contratos v1, Modelos Pydantic/TS e Engine de Catálogo | Plano 2 `C1` | Base Plano 1 | Backend + Types |
| **02** | SQLite v3, Adapter YouTube Music, `/catalog/v1` e `/local-folders` | Plano 2 `C2–C3` + Local Folders | Fase 01 | Backend |
| **03** | IDB v2, Cache de Descoberta, Cliente API, Preferências e Home Base | Plano 2 `C4` + base `U1–U3` | Fase 02 | Frontend Data |
| **04** | Shell Adaptativo Mobile-First/3-Painéis, App/PWA e Safe Mode Hook | Plano 3 `U1` | Fase 03 | Frontend Shell |
| **05** | Descoberta & Catálogo (Home, Explore/Mood, Search, Artist, Album) | Plano 3 `U2` + Plano 2 `F1` | Fase 04 | Frontend UI |
| **06** | Importação Completa (Spotify/YT/Local/`.m3u`/`.csv`) & Biblioteca | Plano 2 `F2` + Plano 3 `U3` | Fase 05 | Full-Stack |
| **07** | Podcasts RSS de Primeira Classe, Busca Agregada e IDB v3 | Plano 2 `F3/P1` + Podcasts | Fase 06 | Full-Stack |
| **08** | Player 3 Camadas, Painel Direito, Recomendações R1 e Notificações N1 | Plano 2 `F4/R1/N1` + Plano 3 `U4` | Fase 07 | Full-Stack |
| **09** | Equalizador Base (SVG), Perfil, Histórico, Recap, Preferências e Atalhos | Plano 3 `U5` | Fase 08 | Frontend UI |
| **10** | Áudio Avançado Dual-Deck (Crossfade, Gapless, LUFS `ebur128`, Timer) | Plano 3 `U6` + `telemetry.py` | Fase 09 | Full-Stack |
| **11** | Letras Sincronizadas (LRC/SYLT), Palco Imersivo, `.m4b`, Pré-save e IDB v4 | Plano 3 `U7` | Fase 10 | Full-Stack |
| **12** | `IMAGEX Connect` LAN (Handoff/Controle Remoto) & Saída Local (`setSinkId`) | Plano 3 `U8` | Fase 08/10 | Full-Stack |
| **13** | Colaborativas LAN (ACL/QR/`409`), Share PNG, `Jam` e SQLite/IDB v5 | Plano 3 `U9` | Fase 12 | Full-Stack |
| **14** | Homologação Live, Estresse 1.000+ Linhas e Gate Final Multiplataforma | Plano 2 `C5/F5` + Plano 3 §9 | Fase 13 | QA / Release |

---

## Detalhamento Executivo Fase por Fase

### Fase 1 · Contratos v1, Modelos Pydantic/TS e Engine de Catálogo (`C1`)
- **Referências:** Plano 2 §2, §3, §6.
- **Backend (criar):**
  - `src/server/music_catalog_models.py`: DTOs Pydantic v1 (`Ref`, `Art`, `Credit`, `Song` incl. `explicit`, `Album` incl. `explicit`, `Artist`, `Playlist`, `Mood`, `Podcast`, `Episode`, `Page`, `Shelf` incl. `eyebrow/has_more`, `Feed`, `Search`, `ArtistDetail`, `AlbumRow`, `Entry`, `AlbumDetail` incl. `alternate_editions`, `PlaylistDetail`, `PodcastDetail`, `Radio`, `Descriptor`, `MediaAccess`, `Issue`, `Result`).
  - `src/server/music_catalog_engine.py`: `MusicCatalogProvider`, `PodcastCatalogProvider`, `MusicCatalogRegistry`, classificador editorial (música vs clipe/vídeo/mista), cache LRU (`128` snapshots / `16 MiB`, TTLs §6), cursores opacos (`10 min` → `410`), coalescing + semáforo (`2` concorrentes / `8` fila → `429`), orçamento de `8` validações por chamada.
  - `tests/fixtures/music_catalog_v1/all_variants.json`.
- **Frontend (criar):**
  - `frontend-mobile-preview/src/types/musicCatalog.ts` (espelho snake_case + type guards por `ref.kind`).
- **Testes novos:** `tests/test_music_catalog_contract.py` (2 provedores fake com IDs homônimos, coleções mistas, duplicatas, conflito de evidência, 410/429/budget) e `scripts/test_music_catalog_types_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 1 catalog v1 contract, engine and shared fixtures (C1)`.

---

### Fase 2 · SQLite v3, Adapter YouTube Music Real, `/catalog/v1` e `/local-folders` (`C2–C3`)
- **Referências:** Plano 2 §4, §5, §9.2–§9.4; Plano 3 §10.3.
- **Backend (criar/alterar):**
  - **Alterar** `src/server/music_library.py`: `CURRENT_SCHEMA_VERSION = 3`, migração `2 → 3` (`catalog_aliases`, `import_jobs`, `import_entries`, `local_music_folders`) + CRUD de aliases e pastas locais. Atualizar `tests/test_music_library.py:127` para `== CURRENT_SCHEMA_VERSION`.
  - **Criar** `src/server/music_sources/youtube_music_catalog.py`: `YoutubeMusicCatalogProvider` anônimo (sem `IMAGEX_YOUTUBE_DATA_API_KEY`), usando `yt-dlp` + leitor público existente + SQLite local; fallback editorial `200 partial=True` em `home`/`explore` com os **12 slugs canônicos** (`focus`, `workout`, `relax`, `commute`, `energy`, `party`, `sleep`, `romance`, `pop`, `rock`, `hip_hop`, `mpb_brazil`); proxy seguro de retrato/banner (`2 MiB`, `8 MP`, anti-SSRF por hop, reencodado).
  - **Criar** `src/server/music_catalog_router.py`: sub-router `/catalog/v1` (`/providers`, `/{p}/home`, `/{p}/explore`, `/{p}/collections/{id}`, `/{p}/moods/{id}`, `/{p}/search`, `/{p}/artists/{id}`, `/{p}/artists/{id}/{section}`, `/{p}/albums/{id}`, `/{p}/playlists/{id}`, `/{p}/radio/{id}`, `/{p}/art/{id}`, `/{p}/songs/{id}/actions`, `POST /{p}/songs/{id}/offline`, `POST /{p}/songs/{id}/export` anunciando `can_export=False` / `409 catalog_capability_unavailable` sem `track_id` local).
  - **Criar** `src/server/music_local_folders.py`: sub-router `/local-folders` (`GET`, `POST` loopback-only bloqueando symlinks e `data/albums`/`data/videos`, `PATCH`, `POST /{id}/scan`, `DELETE` sem apagar arquivos do disco).
  - **Alterar** `src/server/music_router.py`: extrair `MusicRouterDeps`, derivar `owner_scope` (`loopback:<device_id>` / `lan:<sha256[:16]>`), adicionar kwarg opcional `catalog_registry: MusicCatalogRegistry | None = None`, incluir `music_catalog_router` e `music_local_folders`.
  - **Alterar** `src/server/music_lan_app.py`: adicionar `app-icon.png`, `apple-touch-icon.png`, `favicon-16x16.png`, `favicon-32x32.png` em `_ALLOWED_ROOT_FILES`.
- **Testes novos:** `tests/test_youtube_music_catalog.py`, `tests/test_music_catalog_router.py`, `tests/test_music_local_folders.py` (Origin, 401 LAN, Safe Mode 403 durante fetch, art inválida, 410/429/502, zero escrita ao navegar/tocar, paridade em `music_lan_app.py`).
- **DoD & Commit:** `feat(music): phase 2 sqlite v3, youtube music catalog adapter, catalog v1 and local folders api (C2-C3)`.

---

### Fase 3 · IDB v2, Cache de Descoberta, Cliente API, Preferências e Home Base (`C4`)
- **Referências:** Plano 2 §4 (Home local), §6.4; Plano 3 §4.1, §4.4, §10.1.
- **Frontend (criar/alterar):**
  - **Criar** `frontend-mobile-preview/src/types/musicHub.ts` (todos os tipos de §10.1 do Plano 3, preservando `playlist_position: number` e `added_at: number` em `MusicPlaylistEntryV2`).
  - **Alterar** `frontend-mobile-preview/src/services/musicOfflineDb.ts`: `MUSIC_OFFLINE_DB_VERSION = 2` (mantendo `'imagex_music_offline_v1'`), adicionando as 11 stores v2 (`listening_history`, `listening_events`, `last_player_session`, `saved_albums`, `saved_artists`, `playlist_folders`, `pinned_items`, `recent_searches`, `import_links`, `entity_aliases`, `recommendation_feedback`) com **todas as funções novas ACIMA de `removeOfflineTrack`**.
  - **Criar** `frontend-mobile-preview/src/services/musicCatalogCache.ts` (`imagex_music_catalog_cache_v1`, cap 20 páginas / 2 MiB / 24h, lock Safe Mode + `clear()`).
  - **Criar** `frontend-mobile-preview/src/services/musicCatalogApi.ts` (`AbortController`, dedupe de promises, `X-ImageX-Device-Id`, decode `401/403/410/429/5xx`).
  - **Alterar** `frontend-mobile-preview/src/services/musicApi.ts` (wrappers `/local-folders`).
  - **Criar** `frontend-mobile-preview/src/services/musicHome.ts` (compositor base da Home local + remota) e `frontend-mobile-preview/src/services/musicActions.ts` (dispatcher Stream / Save Offline / Export + reconciliação idempotente de aliases).
  - **Criar** `frontend-mobile-preview/src/store/useMusicPreferencesStore.ts` (`localStorage` chave `imagex_music_preferences_v1` com `try/catch`, espelho bidirecional com `useMusicStore.preferredQuality`).
  - **Alterar** `frontend-mobile-preview/src/store/useMusicStore.ts`: adicionar coleções v2 + `resetSensitiveRamState()` preservando 100% dos campos/assinaturas existentes (`likedTracks`, etc.).
- **Testes novos:** `scripts/test_music_idb_v2_unit.cjs`, `scripts/test_music_catalog_client_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 3 idb v2, catalog client/cache, preferences store and home composer (C4)`.

---

### Fase 4 · Shell Adaptativo Mobile-First/3-Painéis, Integração App/PWA e Safe Mode (`U1`)
- **Referências:** Plano 3 §1, §2, §3, §7.3, §10.2, §10.4.
- **Frontend (criar/alterar):**
  - **Alterar** `frontend-mobile-preview/index.html` (`viewport-fit=cover` sem `user-scalable=no`, `apple-mobile-web-app-status-bar-style="black-translucent"`).
  - **Criar** `frontend-mobile-preview/src/i18n/musicHubTranslations.ts` e **alterar** `translations.ts` (`sidebar.music` + `musicHub` `pt-BR`/`en-US`, preservando `musicLab`).
  - **Criar** `services/musicNavigation.ts` (allowlist 19 telas, `p ↔ provider`, `pushState`/`replaceState`, sanitização de deep link frio/inválido, restauração de scroll/foco).
  - **Criar** `services/musicSafetySession.ts` (`registerMusicSafetyCleanup`, `runMusicSafetyTeardown`) e **alterar** `services/safeModeTeardown.ts` (`h.includes('music-lab')` em `scrubLocationHash` + chamada síncrona de `runMusicSafetyTeardown()` antes do 1º `await`).
  - **Criar** `hooks/useMobileViewport.ts` (`visualViewport` `--music-kb-offset`, `data-keyboard-open`, paisagem curta `max-h: 480px`, sync `<meta name="theme-color">` revertendo em Safe Mode).
  - **Criar** `components/music/music-hub.css` (Mobile-First base `<640px` + `@container music-shell` 640/960/1080/1260px + paisagem curta + tokens Model B + animações GPU).
  - **Criar** `components/music/hub/parts/{MusicBottomSheet,MusicScreenState}.tsx` (snap `50/85dvh`, drag `rAF`, dismiss por velocidade, zero pull-to-refresh, `<24px` iOS edge-swipe guard) e `components/music/hub/{MusicHubShell,MusicTopBar,MusicLibraryRail,MusicMobileNav}.tsx`.
  - **Alterar** `MusicLabView.tsx` (preservando `await hydrateOfflineLibrary(); await listReleasesApi();` para `test_music_release_merge_unit.cjs` + renderizando `MusicHubShell` com sheet de Pareamento LAN em `401`).
  - **Alterar** `components/music/MusicAudioEngine.tsx`: respeitar `bottom: var(--music-nav-height, 0px)` e publicar `--music-dock-height`/`--music-bottom-offset` até a Fase 8.
  - **Alterar** `Sidebar.tsx` (mover `music-lab` para `t.profileHub`, sem badge `LAB`, safe-area drawer + `h-[100dvh]`), `MiniTaskDock.tsx` (**3 blocos** com `--music-bottom-offset`), `NotificationToastStack.tsx` (safe-area `top`), `App.tsx` (ocultar `TopHeader`/`TopTabBar` em `music-lab`, guard do hash, `<main>` `overflow-hidden`, `onOpenMobileMenu`, boot offline-only).
- **Testes novos:** `scripts/test_music_navigation_unit.cjs`, `scripts/test_music_safety_teardown_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 4 adaptive mobile-first shell, navigation and safe mode hook (U1)`.

---

### Fase 5 · Descoberta & Catálogo Navegável (`U2 / F1`)
- **Referências:** Plano 3 §2.2, §3.4, §5.1–§5.5, §7.1, §10.5.
- **Frontend (criar/alterar):**
  - **Criar** `hooks/useMusicVirtualList.ts` (~120 LOC zero-dep: O(1) `48/60px` desktop + `ResizeObserver` + busca binária mobile; nunca desmonta `entry_id` focado ou com menu aberto).
  - **Criar** `components/music/hub/MusicSearchBar.tsx` (3 estágios mobile sem teclado forçado no Estágio 1, auto-blur ao rolar resultados, sugestões 100% locais, detecção de link Spotify/YT Music, atalho `/`).
  - **Criar** `components/music/hub/parts/{MusicQuickAccessGrid,MusicQuickPicksGrid,MusicCategoryCardGrid,MusicShelf,MusicEntityCard,MusicCoverMosaic,MusicHero,MusicTrackList,MusicTrackMenu}.tsx` (atmosfera via `extractDominantColors`/`extractSpatialDualColors`, 3 barras GPU tocando agora, hover-tint 4×2, Quick Picks 3×4 desktop / 85vw mobile, cards coloridos de categorias/seções com **capa quadrada real inclinada `rotate(22deg)`** em Explorar e Busca vazia, `can_export=false` ocultando Exportar, card “Comece em 10 segundos” em visita fria, chip `Ir para faixa atual`, índice A–Z `>80`).
  - **Criar** `components/music/hub/screens/{MusicHome,MusicExplore,MusicSearch,MusicCollection,MusicArtist,MusicRelease}.tsx` (incluindo Hero Horizontal Full-Width + sticky header + seletor *Outras versões* no Álbum, `Shuffle` + card *Curtidas deste artista* no Artista, `Só na minha biblioteca` na Busca).
  - **Alterar** `MusicHubShell.tsx` e `musicHubTranslations.ts`.
- **Testes novos:** `scripts/test_music_discovery_ui_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 5 discovery screens, album hero, search and virtualized tracklist (U2/F1)`.

---

### Fase 6 · Importação Completa (Spotify/YT/Local/`.m3u`/`.csv`) e Minha Biblioteca (`F2 / U3`)
- **Referências:** Plano 2 §8 I1; Plano 3 §5.5–§5.6, §7.2.
- **Backend (criar/alterar):**
  - **Alterar** `src/server/music_sources/youtube.py`: enumerador paginado em lotes de 50 (preservando `public_playlist_preview` intacto).
  - **Criar** `src/server/music_sources/spotify_import.py`: leitor público/embed Spotify, detecção parcial vs completo, `403 source_not_public` para privadas.
  - **Criar** `src/server/music_import_service.py`: jobs idempotentes por `(owner_scope, request_id)`, matching priorizado (manual anterior → ID → ISRC → título/versão + artistas + duração ±3s), duplicatas/indisponíveis preservados, checkpoints, `429 Retry-After`, `409` revisão.
  - **Criar** `src/server/music_import_router.py`: `POST /imports/preview`, `POST /imports`, `GET /imports/{job_id}`, `PATCH /imports/{job_id}/entries/{entry_id}`, `POST /imports/{job_id}/resume|cancel`; acoplar em `create_music_router()`.
- **Frontend (criar/alterar):**
  - **Criar** `services/musicPlaylistParser.ts` (zero-dep `.m3u/.m3u8/.csv`, teto 5 MiB / 2.000 linhas).
  - **Criar** `components/music/hub/parts/{MusicPlaylistDialog,MusicPlaylistFolderDialog,MusicAddToPlaylistModal,MusicImportWizard,MusicImportReport,MusicMatchReview,MusicTrackSwipeRow,MusicBatchActionBar}.tsx` (multi-seleção pré-marcada + duplicatas em lote em `MusicAddToPlaylistModal`, **`▶ Ouvir prévia`** em deck temporário em `MusicMatchReview`, `exclude_from_taste` em `MusicPlaylistDialog`, estimativa MB antes de baixar em lote, Pointer Events drag-and-drop em `sort==='custom'`, toast `Desfazer` 5s universal).
  - **Criar** `components/music/hub/screens/{MusicLibrary,MusicPlaylist,MusicImports}.tsx` (alternador Lista ↔ Grade 2 cols no mobile, `Só baixadas`, encontrar duplicatas, pular automaticamente `pending_match`/`unavailable`).
  - **Alterar** `MusicOfflineQueueDrawer.tsx` (`navigator.wakeLock` em lotes `>5` no mobile + `paused_offline`), `MusicHubShell.tsx`, `MusicLibraryRail.tsx`, `musicHubTranslations.ts`.
- **Testes novos:** `tests/test_music_import_service.py`, `tests/test_music_import_router.py`, `scripts/test_music_playlist_parser_unit.cjs`, `scripts/test_music_library_v2_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 6 full import pipeline (spotify/yt/local) and complete library/playlists (F2/U3)`.

---

### Fase 7 · Podcasts RSS de Primeira Classe, Busca Agregada e IDB v3 (`F3 / P1`)
- **Referências:** Plano 2 §5, §8 P1, §9.1–§9.2; Plano 3 §4.4, §5.7.
- **Backend (criar/alterar):**
  - **Alterar** `src/server/music_library.py`: `CURRENT_SCHEMA_VERSION = 4`, migração `3 → 4` (`podcast_feeds`, `podcast_episodes`).
  - **Criar** `src/server/music_sources/podcast_rss.py`: stdlib XML + bloqueio pré-parse `<!DOCTYPE`/`<!ENTITY` (`unsafe_xml_dtd`), streaming `≤ 2 MiB`, `follow_redirects=False` (até 5 hops HTTPS + anti-SSRF em feed/enclosure), `ETag`/`Last-Modified`, `selectolax`, `itunes` + `podcast:chapters` JSON (256 KiB), `PodcastRssCatalogProvider` + feeds seed.
  - **Alterar** `music_catalog_engine.py`, `music_catalog_router.py`, `music_router.py`: auto-registrar `PodcastRssCatalogProvider`, `GET /catalog/v1/search` agregado, `POST /catalog/v1/podcasts/feeds`, rotas `podcasts/{id}` e `episodes/{id}` (`/actions`, `/stream`, `/offline`).
- **Frontend (criar/alterar):**
  - **Alterar** `services/musicOfflineDb.ts`: `MUSIC_OFFLINE_DB_VERSION = 3` (`podcast_shows`, `podcast_episodes`, `podcast_subscriptions`, `podcast_progress` — **ACIMA** de `removeOfflineTrack`!).
  - **Criar** `components/music/hub/screens/{MusicPodcast,MusicEpisode}.tsx`.
  - **Alterar** `useMusicStore.ts`, `musicCatalogApi.ts`, `MusicHubShell.tsx`, `MusicLibrary.tsx` (`+ Adicionar por RSS` e `Seus episódios`), `MusicLibraryRail.tsx`, `MusicImports.tsx` e `MusicSearchBar.tsx` (auto-detecção RSS), `musicHubTranslations.ts`.
- **Testes novos:** `tests/test_music_podcast_rss.py` (XXE, SSRF, GUID com URL trocada, ETag 304), `tests/test_music_aggregated_search.py`, `scripts/test_music_podcasts_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 7 first-class rss podcasts, aggregated search and idb v3 (F3)`.

---

### Fase 8 · Player 3 Camadas, Painel Direito, Recomendações R1 e Notificações N1 (`F4 / U4`)
- **Referências:** Plano 2 §8 R1, N1; Plano 3 §3.2, §3.4, §4.1–§4.3, §6.
- **Backend (criar/alterar):**
  - **Alterar** `src/server/notifications_service.py` (categoria `"music"`, `"musicRoute"`, `"musicWatchBaselines"` em `poller_state`, flags opt-in), **criar** `src/server/music_notifications_poller.py`, **alterar** `notifications_pollers.py` (registrar quando `IMAGEX_MUSIC_LAB=1`) e `music_router.py` (fachada `/api/music/notifications/{feed,mark-read,preferences}` ativa em `server.py` e `music_lan_app.py`).
- **Frontend (criar/alterar):**
  - **Criar** `store/useMusicPlayerStore.ts` (3 camadas `userQueue`/`contextQueue`/`autoplayQueue`, `contextSource`, `last_player_session` reidratada sempre pausada) + delegação/espelho em `useMusicStore.ts`.
  - **Criar** `services/{musicPlaybackFocus,musicPlaybackResilience,musicPlaybackSession,musicListeningEvents,musicRecommendations,musicNotifications}.ts` (com regra iOS Lockscreen em `musicPlaybackSession.ts`: omitir `previoustrack`/`nexttrack` em `episode|chapter` para exibir `−15s/+30s`, sem tocar em `useMediaSession.ts`!).
  - **Criar** `components/music/player/{MusicAudioEngine,MusicPlayerBar,MusicNowPlaying,MusicPopoutMiniPlayer,MusicDriveMode,MusicTransport,MusicQueue}.tsx` (re-exportar em `components/music/MusicAudioEngine.tsx`; copiar `document.styleSheets` + `MutationObserver` no Pop-out PiP; layout fechado do `MusicDriveMode`; clique alternando duração/tempo restante no scrubber; `[♡ 44px]` no Mini-player `≥360px`; slot `Velocidade (1×)` no Now Playing mobile falado).
  - **Criar** `components/music/hub/parts/{MusicContextPanel,MusicEditorialPickCard,MusicRecommendationShelf,MusicNotificationSettings}.tsx` (card “Sobre o artista” factual sem bio falsa).
  - **Alterar** `App.tsx` (montar `MusicPlayerBar` persistente), `MusicHubShell.tsx` (auto-compactação Rail `248→72px` em `1080–1259px`), `MusicHome.tsx` (plugar R1: Estação Pessoal, Feito para Você, Saudade, Cards `3:4`), `NotificationDrawer.tsx`, `NotificationToastStack.tsx`, `types/index.ts`, `musicHubTranslations.ts`.
- **Testes novos:** `tests/test_music_notifications_poller.py`, `scripts/test_music_player_queue_unit.cjs`, `scripts/test_music_recommendations_r1_unit.cjs` (`<100ms` p95 p/ 500 candidatos).
- **DoD & Commit:** `feat(music): phase 8 3-layer player, context panel, R1 recommendations and N1 notifications (F4/U4)`.

---

### Fase 9 · Equalizador Base (SVG), Perfil, Histórico, Recap, Preferências e Atalhos (`U5`)
- **Referências:** Plano 3 §4.2, §5.8, §7.4.
- **Frontend (criar/alterar):**
  - **Criar** `components/music/player/{MusicEqualizer,MusicEqualizerCurve}.tsx` (5 bandas, 7 presets canônicos, curva SVG real 60 fps, inline em Preferências + modal `E`).
  - **Criar** `components/music/hub/parts/{MusicStorageBar,MusicShortcutsDialog}.tsx` e `screens/{MusicListeningProfile,MusicHistory,MusicRecap,MusicPreferences}.tsx` (conectando "Mostrar músicas de..." a `/api/music/local-folders`).
  - **Criar** `services/musicKeyboardShortcuts.ts` (`Espaço` seguro WCAG, `Ctrl/Cmd+K` preservado, **`Ctrl/Cmd+Shift+B`** para Rail preservando `Ctrl/Cmd+Shift+L` do Safe Mode, `I` Painel Direito, `H` Curtir).
  - **Alterar** `MusicHubShell.tsx`, `MusicTopBar.tsx`, `MusicMobileNav.tsx` (Menu do Avatar com **`Modo offline`**, **`Sessão privada`** com badge 1-toque para encerrar, Perfil, Histórico, Preferências), `musicHubTranslations.ts`.
- **Testes novos:** `scripts/test_music_shortcuts_unit.cjs`, `scripts/test_music_profile_recap_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 9 equalizer base, profile, history, recap, preferences and shortcuts (U5)`.

---

### Fase 10 · Áudio Avançado Dual-Deck (Crossfade, Gapless, LUFS `ebur128`, Timer) (`U6`)
- **Referências:** Plano 2 §9.1; Plano 3 §4.2, §10.3.
- **Backend (alterar):**
  - `src/server/music_sources/telemetry.py`: `integrated_lufs: float | None = None` e `true_peak_db: float | None = None` em `AudioStreamMetrics` + `measure_audio_loudness(ffmpeg, media_path)` via `ffmpeg -af ebur128=peak=true` (timeout 15s, falha → `(None, None)`).
  - `src/server/music_sources/offline.py`: anexar loudness medido ao `saved_file`.
- **Frontend (criar/alterar):**
  - **Alterar** `types/musicLab.ts`, `components/music/MusicTelemetryBadge.tsx`.
  - **Criar** `services/{musicAudioGraph,musicCrossfadeEngine}.ts` e `components/music/player/MusicSleepTimerMenu.tsx` (presets + Fim da faixa/episódio/capítulo + `+5 min` + fade-out 3s).
  - **Alterar** `player/{MusicAudioEngine,MusicEqualizer,MusicPlayerBar,MusicNowPlaying}.tsx` (até 10 presets customizados, mono, balanço, normalização + limiter `-1 dB`, inibição automática de crossfade em podcast/audiolivro/`<30s`/`repeat=one`/remoto, fallback nativo iOS), `musicHubTranslations.ts`.
- **Testes novos:** `tests/test_music_loudness_telemetry.py`, `scripts/test_music_audio_graph_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 10 dual-deck audio engine, crossfade, gapless, lufs and sleep timer (U6)`.

---

### Fase 11 · Letras Sincronizadas (LRC/SYLT), Palco Imersivo, `.m4b`, Pré-save e IDB v4 (`U7`)
- **Referências:** Plano 3 §4.4, §5.7, §6, §10.3.
- **Backend (criar/alterar):**
  - **Criar** `src/server/music_sources/lyrics_parser.py` (LRC + `SYLT`/`USLT` via `mutagen`).
  - **Alterar** `src/server/music_sources/{local,tagger}.py`: suporte `".m4b": "mov"` + `probe_audiobook_chapters(ffprobe, path)`.
  - **Alterar** `src/server/music_router.py`: `?format=structured` em `/tracks/{id}/lyrics` (**preservando legado sem query param!**), limite `500 MiB` para `.m4b` em `POST /tracks`, e `GET /tracks/{id}/chapters`.
- **Frontend (criar/alterar):**
  - **Alterar** `services/musicOfflineDb.ts`: `MUSIC_OFFLINE_DB_VERSION = 4` (`lyrics_cache`, `audiobooks`, `audiobook_bookmarks`, `presaved_releases` — **ACIMA** de `removeOfflineTrack`!).
  - **Criar** `services/musicLyricsService.ts`, `components/music/player/MusicLyricsView.tsx` (sincronizada, pill `Sincronizar`, Palco Imersivo `100dvh` + `AnalyserNode` opcional, Créditos), `screens/{MusicAudiobook,MusicPresave}.tsx`.
  - **Alterar** `MusicHubShell.tsx`, `MusicNowPlaying.tsx`, `MusicPlayerBar.tsx`, `MusicLibrary.tsx`, `MusicImports.tsx` (`.m4b`), `MusicSearch.tsx` (sublinha `Letra: "…"`), `MusicHome.tsx` (Pré-save condicional), `useMusicStore.ts`, `musicHubTranslations.ts`.
- **Testes novos:** `tests/test_music_lyrics_and_audiobooks.py`, `scripts/test_music_lyrics_lrc_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 11 synced lyrics, immersive stage, m4b audiobooks, presave and idb v4 (U7)`.

---

### Fase 12 · `IMAGEX Connect` LAN (Handoff/Controle Remoto) & Saída Local (`U8`)
- **Referências:** Plano 2 §9.3; Plano 3 §6, §10.3.
- **Backend (criar/alterar):**
  - **Criar** `src/server/music_devices_service.py` (`MusicDeviceRegistry` 100% RAM, lease 45s, purge Safe Mode) e `src/server/music_devices_router.py` (`/devices/register`, `/heartbeat`, `/devices`, `/devices/events` SSE com checagem `safe_mode_enabled()` ≤1s + `safe_mode_revoke`, `/{target}/handoff` cap 200 itens, `/{target}/command`).
  - **Alterar** `src/server/music_router.py`: montar `music_devices_router`.
- **Frontend (criar/alterar):**
  - **Criar** `services/musicDeviceHandoff.ts` (heartbeat 20s, SSE via cookie LAN / `fetch` streaming, ACK 5s, `awaiting_gesture`, cleanup registrado em `musicSafetySession.ts`) e `components/music/player/MusicDevicePicker.tsx` (`setSinkId` + AirPlay + LAN + gatilho Jam).
  - **Alterar** `MusicPlayerBar.tsx` (banner Controle Remoto + Pull banner `"Tocando em [PC] · [Ouvir aqui] [Controlar]"`), `MusicNowPlaying.tsx`, `MusicPreferences.tsx`, `musicHubTranslations.ts`.
- **Testes novos:** `tests/test_music_devices_connect.py`, `scripts/test_music_device_handoff_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 12 imagex connect LAN handoff, remote control and audio output picker (U8)`.

---

### Fase 13 · Colaborativas LAN (ACL/QR/`409`), Share PNG, `Jam` e SQLite/IDB v5 (`U9`)
- **Referências:** Plano 2 §9.2–§9.3; Plano 3 §5.6, §6, §10.3, §10.5.
- **Backend (criar/alterar):**
  - **Alterar** `src/server/music_library.py`: `CURRENT_SCHEMA_VERSION = 5`, migração `4 → 5` (`playlist_revisions`, `playlist_collaborators`, `playlist_invites`, `playlist_activity_log`).
  - **Criar** `src/server/music_collab_service.py`, `src/server/music_jam_service.py` (`MusicJamRegistry` 100% RAM, `jam_ended` em Safe Mode) e `src/server/music_collab_router.py`; montar em `create_music_router()`.
- **Frontend (criar/alterar):**
  - **Alterar** `services/musicOfflineDb.ts`: `MUSIC_OFFLINE_DB_VERSION = 5` (`collaboration_meta` — **ACIMA** de `removeOfflineTrack`!).
  - **Criar** `services/musicQrSvg.ts` (zero-dep `<svg>`), `services/musicCollaborationApi.ts` (cleanup em `musicSafetySession.ts`), `parts/{MusicCollaboratorsDialog,MusicShareDialog}.tsx` (cartão PNG local `<canvas>`), `screens/MusicJamSession.tsx`.
  - **Alterar** `MusicHubShell.tsx`, `MusicPlaylist.tsx`, `MusicDevicePicker.tsx`, `MusicTrackMenu.tsx`, `MusicRecap.tsx`, `useMusicStore.ts`, `musicHubTranslations.ts`.
- **Testes novos:** `tests/test_music_collab_and_jam.py`, `scripts/test_music_qr_svg_unit.cjs`, `scripts/test_music_collab_jam_unit.cjs`.
- **DoD & Commit:** `feat(music): phase 13 collaborative playlists, png share cards, jam sessions and schema v5 (U9)`.

---

### Fase 14 · Homologação Live, Estresse 1.000+ Linhas e Gate Final Multiplataforma (`C5 / F5`)
- **Referências:** Plano 2 §7 (`C5`), §8 (`F5`); Plano 3 §9 (Checklist Único).
- **Criar:**
  - `scripts/verify_music_catalog_live.py` (roteiro opt-in `pt-BR`/`en-US`, `market=BR`, sem salvar credenciais nem payloads brutos).
  - `scripts/test_music_virtual_1000_perf_unit.cjs` (virtualização 1.000+ linhas, busca em RAM `< 50 ms`, foco/menu preservados).
- **Gate Final Completo:**
  1. `pytest tests/test_music_*.py -q` (100% verde)
  2. `Get-ChildItem scripts/test_music_*_unit.cjs | ForEach-Object { node $_.FullName }` (100% verde)
  3. `node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json` (0 erros)
  4. `npm --prefix frontend-mobile-preview run build` (build de produção limpo)
  5. `python scripts/verify_music_catalog_live.py` (ambiente descartável + Safe Mode ON/OFF)
  6. `git diff --name-only 845ce12..HEAD` (zero toque em módulos intocáveis, `data/albums/` ou `data/videos/`)
  7. Homologação real (iPhone PWA, Android Chrome/PWA, Windows Desktop): 5 temas × 19 telas, viagem offline 17 faixas + episódio + `.m4b`, Connect + Collab + Jam e Safe Mode sob Dual-Deck.
- **DoD & Commit:** `chore(music): phase 14 live verification script, 1000+ track perf test and release gate (C5/F5)`.
