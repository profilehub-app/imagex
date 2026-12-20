# Auditoria Completa & Plano Offline do Music Hub (Verificado)

> **Gates automatizados executados e aprovados:**
> - `tsc --noEmit`: **0 erros**
> - `npm --prefix frontend-mobile-preview run build` (`tsc && vite build`): **OK** (`23.17s`)
> - `python -m pytest tests/test_offline_session_and_stream_errors.py tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py tests/test_music_stream_export.py -q`: **61 passed**
> - Todas as suítes Node `scripts/test_music_*.cjs`: **40 passed, 0 failed (40/40)** (incluindo `test_music_ios_offline_playback_unit.cjs`: 14/14)

## Fase 1 — Identidade Offline, IndexedDB & Engine Cross-Platform
- [x] **A1–A5:** `musicPlaybackIdentity.ts` (contrato estrito de `d52ba98` preservado + `normalizeMusicProvider`, `classifyOfflineRecord`, `shouldUseDeviceRefForOfflineSong`, `resolveMatchingOfflineBlobKey`, `hasMatchingOfflineCopy`), roteamento `device` para faixas pessoais/legadas em `MusicLibrary.tsx`, `MusicPlaylist.tsx`, `MusicSong.tsx`, `musicHome.ts`, `useMusicStore.ts`, normalização em `musicActions.ts`, `musicAlbumDownload.ts`, `MusicLabView.tsx`, e correção em `MusicImports.tsx:381`.
- [x] **A6–A8, A10:** `musicOfflineDb.ts` (`db.onclose`, `db.onversionchange`, `request.onblocked`, `resetMusicOfflineDbConnection()`, sniffing MIME `ftyp`/WebM/Ogg/FLAC, `ArrayBuffer` cross-realm, proteção read-only de tombstone em `applySyncedEntitiesDb`, merge em `saveOfflineTrack`, sanitização em `replaceOfflineTrackAudio`), `useMusicStore.ts` (`listOfflineIndex().catch(...)`), e hidratação offline no boot em `MusicAudioEngine.tsx`.
- [x] **B1–B13:** `MusicAudioEngine.tsx` e `MusicPlayerBar.tsx` com detecção `navigator.onLine === false`, listeners `online`/`offline`, códigos separados (`offline_unavailable`, `offline_blob_error`, `stream_network_offline`, `stream_rate_limited`, `stream_playback_error`), fim do loop de `Tocar cópia offline` (preserva fila e oculta em `offline_blob`), botão dispensável (`X`), `flex-wrap` e toque mobile `44px`, `promoteStandbyToActive` atualizando `playbackSource`, Effect #6c limpando timers/banner e protegendo cache RAM, manual retry recarregando `offline_blob`, `handleDeckError` com `isReconnectingReloadRef`, `preloadNextOfflineBlob` revalidando após `await`, `executeRemoteReconnectRef` com `AbortSignal` + probe HTTP (`429`/`503`), `clearStandby()` resetando `preload = 'metadata'`, `rc.cancel(true)` zerando estado, e alinhamento de `L1466`/`L1554`/`L3212`.
- [x] **D1–D4:** `MusicLibrary.tsx` (chips de origem ocultos na aba `Offline`, filtro `'collab'` real via `collaborationMeta.enabled`, capas `MusicCoverMosaic` com `idb-cover:` primeiro, remoção de download via menu `...` + confirmação sem rótulo de "lixeira"), `MusicPlaylist.tsx` (`WifiOff` consistente em `<= 80` e status alinhado ao botão), `MusicRelease.tsx` (status alinhado ao botão), `MusicSong.tsx` (`WifiOff` emerald), `MusicLibraryRail.tsx` (setas `34px`, `aria-label` bilíngue, `WifiOff`, `language` dep) e paridade bilíngue em `musicHubTranslations.ts`.

## Fase 2 — Servidor, Logs Efêmeros de Sessão (TTL 24h) & Remux/Stream
- [x] **C1:** Novo `src/core/session_log.py` conectado em `src/server/server.py` (`startup`/`shutdown`): log efêmero `session_server.log` (teto rígido 2 MiB), **redação de tokens/segredos**, **poda automática a cada 24h** e **exclusão ao fechar o app**.
- [x] **C2:** `src/server/music_sources/stream_proxy.py`: classificação `stream_network_offline` para DNS/rede/offline, interrupção imediata antes do fallback `ios_music`, e erro imediato em `httpx.ConnectError`/`ConnectTimeout` sem repetir `yt-dlp`.
- [x] **C3:** `src/server/music_router.py`: HTTP `503` (`Retry-After: 10`) para `stream_network_offline` + cache negativo curto (4s offline / 8s `429`/`503`) protegendo `extraction_slots = Semaphore(3)`.
- [x] **C4:** `src/server/music_sources/youtube_music_catalog.py`: `art_dns_failed` -> `503 CatalogProviderUnavailableError`.
- [x] **C5:** `src/server/music_sources/stream_proxy.py` `_ensure_remuxed_m4a`: timeout global de 15s, cooldown negativo de 45s em erro, reuso de `prefix` no fallback e bypass de download completo em `HEAD`.
- [x] **C6:** `src/server/music_sources/mp4_remux.py`: `trex_sample_desc_idx` em `stsc`, suporte a box 64-bit (`size == 1`) e `size == 0`, e checagem de `stts` vazio em `has_fragmented_dash_moov`.
- [x] **C7:** `src/server/server.py` (`DynamicUIStaticFiles`): `Cache-Control: no-cache` em `sw.js`/`index.html`/`manifest` e `immutable` em `/assets/*`.
- [x] **B14 & B15:** `musicPlaybackCache.ts`, `musicDeviceHandoff.ts`, `musicCatalogApi.ts` (fallback para snapshot IDB em `502` e em `home()` `200 partial` com `catalog_provider_unavailable`) e `MusicHome.tsx` (não sobrescrever shelves cacheadas offline).

## Fase 3 — UX Offline Estilo Spotify & Itens Menores
- [x] **S1:** Faixas não baixadas offline esmaecidas (`opacity-45`) e não clicáveis em `MusicTrackList.tsx` (sem `<CloudOff>`) e `MusicPlaylist.tsx` (`<= 80`).
- [x] **S2:** Faixa discreta `"Você está offline"` na base em `MusicHubShell.tsx`.
- [x] **S3:** Seção `"Músicas recomendadas"` em playlists pessoais offline (`"Fique online para ver as músicas recomendadas."`).
- [x] **S4:** Tela `"Você não tem downloads"` + CTA `"Gerenciar downloads automáticos"` em `MusicRelease.tsx` quando offline sem faixas salvas.
- [x] **S5 (Preferência & UI):** `autoDownloadSavedPlaylists` em `useMusicPreferencesStore.ts` + toggle `MusicToggleSwitch` em `MusicPreferences.tsx`. *(Adiado para a próxima release — ver seção "Pendência Adiada para a Próxima Release" abaixo.)*
- [x] **S6:** Remoção permanente mantida, sempre rotulada como `Remover cópia offline` / `Remover dos baixados` (zero "lixeira").
- [x] **B16 & M1:** Hook `useBrowserOnline.ts` conectado em `MusicHome.tsx`, `MusicRelease.tsx`, `MusicPlaylist.tsx`, `MusicHubShell.tsx`; `MusicLibraryRail.tsx` listando playlists com faixas offline em `filter === 'offline'` e podcasts em `filter === 'podcasts'`.

## Pendência Adiada para a Próxima Release: Worker de `autoDownloadSavedPlaylists`
- [ ] **Conectar worker em segundo plano de downloads automáticos** (preferência `autoDownloadSavedPlaylists`, toggle em `MusicPreferences.tsx` e CTA `"Gerenciar downloads automáticos"` em `MusicRelease.tsx` já existem; falta apenas o executor/agendador).
  - **Motivos de ficar fora desta release:**
    1. **Risco de regressão pré-release:** priorizar os bloqueadores já resolvidos (185/185 faixas legadas offline quebradas, loop de `Conexão lenta`, ciclo de vida do IndexedDB, logs efêmeros 24h, `stream_proxy`/`mp4_remux`/`music_router`, UX offline estilo Spotify e suítes de regressão `61/61` pytest + `40/40` Node).
    2. **Consumo de dados móveis e limitação do iOS Safari:** não existe API confiável no iOS Safari (`navigator.connection?.type` indisponível) para distinguir Wi-Fi de 4G/5G com segurança, então `wifiOnlyDownloads` não consegue blindar totalmente contra consumo inesperado de franquia móvel na web/PWA do iPhone.
    3. **Cota de armazenamento e eviction:** baixar playlists/álbuns automaticamente sem limites/teto de espaço pode lotar o IndexedDB/armazenamento do aparelho e disparar despejo de dados pelo SO.
    4. **Risco de HTTP 429 no YouTube e saturação do backend:** downloads automáticos concorrentes podem amplificar rate limits (429) e disputar os 3 slots de `extraction_slots = Semaphore(3)` no `music_router.py`.
    5. **Respeito a remoções manuais:** é necessário persistir uma lista/marcação de faixas ou coleções removidas manualmente para o worker nunca re-baixar o que o usuário apagou de propósito.
    6. **Regra de disparo ainda em aberto:** definir se o worker será:
       - **Conservador (recomendado):** ao ligar, baixa apenas faixas **novas** adicionadas/sincronizadas em playlists/álbuns salvos (ou ao abrir a playlist online), com `concorrência = 1`, cooldown, e pausa imediata se offline / `offlineModeManual` / Safe Mode bloqueado.
       - **Completo:** além das novas, varre e baixa automaticamente tudo que estiver pendente nas playlists e álbuns já salvos quando online.
  - **Observação para o código atual:** avaliar se vale deixar o toggle em `MusicPreferences.tsx` visivelmente marcado como "Em breve" / desabilitado ou oculto até o worker entrar na próxima release, para evitar a impressão de que ligar a chave já dispara downloads sozinho.

## Pendências Opcionais / Fora do Escopo desta Rodada
- [ ] **Rebuild e reinstalação do `IMAGEX.exe`** no Windows para ativar as mudanças de backend/frontend no executável instalado (o `.exe` aberto antes não reflete o código-fonte novo até rebuildar).
- [ ] **Verificação visual/DOM real em Chromium/Playwright** (desktop Windows + mobile iOS/Android) e teste físico no iPhone/Safari + Android APK.
- [ ] **Itens P3 restantes:** auditar prefixos de `cover_blobs` antes de acionar `cleanupOrphanedOfflineAssets()` em produção, padronizar `sha256` em `MusicLabView`/podcasts, e revisar se prefere também botão rápido de remoção na linha da aba `Offline` (hoje está no menu `...` com confirmação).
- [ ] **Escopo:** esta rodada cobriu exclusivamente o **Music Hub + backend de áudio/catálogo + log efêmero** (Galeria e Vídeos não foram alterados).
