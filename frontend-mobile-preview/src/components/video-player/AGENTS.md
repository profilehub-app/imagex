# Escopo Local — `frontend-mobile-preview/src/components/video-player/`

> Leia também [`AGENTS.md`](../../../../AGENTS.md), [`frontend-mobile-preview/AGENTS.md`](../../../AGENTS.md) e [`docs/architecture/INVARIANTS_AND_ADRS.md`](../../../../docs/architecture/INVARIANTS_AND_ADRS.md) (`INV-014`).

## Responsabilidade
Player universal de vídeo (`ui/UniversalVideoPlayer.tsx`), host persistente zero-reload (`engine/PersistentPlayerHost.tsx`), coordenação de attach HLS/progressivo (`engine/streamAttachCoordinator.ts`), pilha de `Escape`/overlays em capture-phase (`engine/playerOverlayStack.ts`), MediaSession com prioridades (`engine/useMediaSession.ts`) e `FloatingMiniPlayer.tsx`.

## Reutilizar Obrigatoriamente (Fonte da Verdade)
- **Instância única de `<video>`:** `engine/PersistentPlayerHost.tsx` + `engine/PersistentPlayerPortal.tsx` + `frontend-mobile-preview/src/store/usePersistentPlayerStore.ts` + `frontend-mobile-preview/src/store/useMiniPlayerStore.ts` (prioridade: `modal` > `watch` > `mini` > `parking`).
- **Motor & HLS:** `engine/useUniversalVideoEngine.ts`, `engine/streamAttachCoordinator.ts`, `engine/sessionBufferTracker.ts`, `engine/playbackDiagnostics.ts`.
- **Teclado, overlays & back Android:** `engine/playerOverlayStack.ts` (`registerPlayerOverlayLayer`, `PLAYER_OVERLAY_LAYER_ATTR`), `frontend-mobile-preview/src/services/overlayBackStack.ts`.
- **MediaSession, Fullscreen, PiP & Destaques:** `engine/useMediaSession.ts` (`clearAllMediaSessions`), `engine/playerFullscreen.ts`, `engine/useExternalPictureInPicture.ts`, `engine/pipVideoTransfer.ts`, `engine/playerHighlights.ts`.

## NÃO Fazer (Armadilhas Reais)
- **Não** usar `e.stopPropagation()` na fase bubble para `Escape` em menus/modais do player — registrar na pilha capture-phase `engine/playerOverlayStack.ts` (evita fechar Watch View/Modal junto com o menu).
- **Não** envolver botões `<button>` dentro de `<div role="button">` (use `<div data-video-surface>`; evita hijack de clique inline e quebra WCAG 4.1.2).
- **Não** aplicar `touch-action: none` em superfícies inline de vídeo — manter `touch-action: pan-y` (preserva scroll do feed e cancela hold-`2x` se `|Δx|` ou `|Δy| > 10px`).
- **Não** trocar layout CSS `@container` por flags hardcoded `isDesktop`.
- **Não** alterar `engine/useMediaSession.ts` sem validar tanto o Music Hub (`frontend-mobile-preview/src/services/musicPlaybackSession.ts`, prioridade `10`) quanto Modal/Watch/Mini-Player.
- **Não** tocar sem consentimento escrito nos marcadores de destaque de `frontend-mobile-preview/src/components/common/VideoPlayerModal.tsx` (módulo imutável).
- **Não** ignorar o guard de saída `<dialog>` (`[data-closing="true"]`) para Firefox Bug 1882408.

## Blast Radius (Quem Depende)
- `frontend-mobile-preview/src/components/common/VideoPlayerModal.tsx`, `frontend-mobile-preview/src/components/profile-hub/timeline/TimelineWatchView.tsx`, `frontend-mobile-preview/src/components/video-player/FloatingMiniPlayer.tsx`, `frontend-mobile-preview/src/components/views/ShortsView.tsx`, `frontend-mobile-preview/src/components/views/VideosView.tsx`.
- `frontend-mobile-preview/src/services/musicPlaybackSession.ts` e `frontend-mobile-preview/src/services/safeModeTeardown.ts` (desmonta mini/persistent players no lock).
- Contratos backend: `src/server/player_highlights.py`, `src/server/server.py` (`/api/proxy-video-stream`, `/api/video-stream-qualities`).
