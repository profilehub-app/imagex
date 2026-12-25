# Escopo Local — `frontend-mobile-preview/src/components/music/`

> Leia também [`AGENTS.md`](../../../../AGENTS.md), [`frontend-mobile-preview/AGENTS.md`](../../../AGENTS.md) e [`docs/architecture/INVARIANTS_AND_ADRS.md`](../../../../docs/architecture/INVARIANTS_AND_ADRS.md) (`INV-004`, `INV-005`, `INV-006`).

## Responsabilidade
Shell do Music Hub (20 telas em `hub/MusicHubShell.tsx` + `hub/screens/`), motor de áudio headless dual-deck (`player/MusicAudioEngine.tsx`), fallback estrito de YouTube IFrame (`player/MusicYoutubeEmbedHost.tsx`), MediaSession de tela bloqueada, downloads offline em lote, Connect/Jam e biblioteca LAN.

## Reutilizar Obrigatoriamente (Fonte da Verdade)
- **Primitivos de UI & Híbrida Viva (`hub/parts/`):** `MusicActionButton.tsx`, `MusicPlayButton.tsx`, `MusicLikeButton.tsx`, `MusicActionMenu.tsx`, `MusicBottomSheet.tsx`, `MusicPlaylistSortMenu.tsx`, `MusicSafeImage.tsx`, `MusicCoverMosaic.tsx`, `MusicToggleSwitch.tsx`, `musicLivingMotion.ts`.
- **Motor, DSP & foco de áudio:** `player/MusicAudioEngine.tsx` (atenção: `frontend-mobile-preview/src/components/music/MusicAudioEngine.tsx` é apenas re-export parcial), `frontend-mobile-preview/src/services/musicAudioGraph.ts`, `frontend-mobile-preview/src/services/musicCrossfadeEngine.ts`, `frontend-mobile-preview/src/services/musicPlaybackFocus.ts`, `frontend-mobile-preview/src/services/musicPlaybackSession.ts`, `frontend-mobile-preview/src/services/musicPlaybackResilience.ts`, `frontend-mobile-preview/src/services/musicMp4DurationFix.ts`.
- **Offline & probe:** `frontend-mobile-preview/src/services/musicOfflineDb.ts`, `frontend-mobile-preview/src/services/musicAlbumDownload.ts`, `frontend-mobile-preview/src/services/musicPlaybackCache.ts`, `frontend-mobile-preview/src/services/musicCoverBlobCache.ts`, `frontend-mobile-preview/src/services/musicStreamProbe.ts`, `frontend-mobile-preview/src/services/youtubeIframeApiLoader.ts`.
- **Idioma & Safe Mode:** `frontend-mobile-preview/src/i18n/musicHubTranslations.ts`, `selectIsMusicLockedBySafeMode` (`frontend-mobile-preview/src/store/useContentSafetyStore.ts`).

## NÃO Fazer (Armadilhas Reais)
- **Não** mover `MusicYoutubeEmbedHost.tsx` via React Portal (recarrega o iframe) nem reduzir seu palco visível abaixo de `200×200px` (ToS do YouTube).
- **Não** ativar `youtubeEmbedFallback` por timeout, `AbortError`, `429` ou `502` — apenas com prova dupla `HTTP 503` + `X-ImageX-Stream-Error: stream_bot_check` (`isStrictBotCheckProbe`).
- **Não** conectar `<audio>` ao Web Audio `AudioContext` no iOS WebKit quando o DSP ativo (EQ/loudness/crossfade/espectro) estiver desligado (quebra áudio em segundo plano).
- **Não** usar apenas `el.readyState >= 1` antes de seek no iOS (exigir `el.seekable` TimeRanges) nem omitir `el.muted` ao sincronizar volume.
- **Não** armazenar `Blob` cru em `musicOfflineDb.ts` nem chamar `await blob.arrayBuffer()` dentro de transação IDB aberta (causa `TransactionInactiveError` / hang no WebKit).
- **Não** substituir `MusicPlaylistSortMenu` por `<select>` nativo nem rotular o modo `custom` como `Recentes`.
- **Não** deixar strings hardcoded ou sem paridade `pt-BR` / `en-US` em `frontend-mobile-preview/src/i18n/musicHubTranslations.ts`.

## Blast Radius (Quem Depende)
- Montagens globais em `frontend-mobile-preview/src/App.tsx` (`MusicAudioEngine`, `MusicPlayerBar`, `MusicNowPlaying`, `MusicYoutubeEmbedHost`, `MusicConnectHost`, `MusicPopoutMiniPlayer`, `MusicDriveMode`).
- `frontend-mobile-preview/src/components/layout/OverlaySyncHost.tsx`, `frontend-mobile-preview/src/store/useMusicStore.ts`, `frontend-mobile-preview/src/store/useMusicPlayerStore.ts`, `frontend-mobile-preview/src/services/musicSafetySession.ts`.
- Gates obrigatórios: `python -m pytest tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py -q` e suítes `scripts/test_music_*.cjs`.
