# Escopo Local — `frontend-mobile-preview/src/components/profile-hub/`

> Leia também [`AGENTS.md`](../../../../AGENTS.md), [`frontend-mobile-preview/AGENTS.md`](../../../AGENTS.md) e [`docs/architecture/INVARIANTS_AND_ADRS.md`](../../../../docs/architecture/INVARIANTS_AND_ADRS.md) (`INV-007`, `INV-010`, `INV-018`).

## Responsabilidade
Descoberta/diretório de perfis, execuções em lote, Timeline unificada (`timeline/ProfileTimelineView.tsx`), Watch View (`timeline/TimelineWatchView.tsx`), Biblioteca (`library/ProfileHubLibraryView.tsx`), avatares e comentários na origem.

## Reutilizar Obrigatoriamente (Fonte da Verdade)
- **Avatares:** `common/SourceAvatar.tsx` + `frontend-mobile-preview/src/store/useProfileAvatarStore.ts` (batching 40ms/20 itens + cache TTL; nunca `<img>` nu).
- **Offline de vídeos e playlists:** `frontend-mobile-preview/src/services/timelinePlaylistOffline.ts` (`timelineOfflineVideoId`, `listOfflineTimelinePlaylists`, `removeTimelinePlaylistOffline`) + `frontend-mobile-preview/src/services/videoOfflineDb.ts` (OPFS + worker iOS + Range 206).
- **Watch & comentários (somente leitura):** `frontend-mobile-preview/src/services/profileHubWatchApi.ts`, `frontend-mobile-preview/src/services/profileHubComments.ts`.
- **Movimento & estado:** `timeline/timelineLivingMotion.ts`, `timeline/timelineModel.ts`, `library/AddToPlaylistModal.tsx`, `frontend-mobile-preview/src/services/timelineCatalogCache.ts`, `frontend-mobile-preview/src/store/useProfileTimelineStore.ts`, `frontend-mobile-preview/src/store/useProfileHubLibraryStore.ts`.

## NÃO Fazer (Armadilhas Reais)
- **Não** editar `timeline/SourceComments.tsx` sem consentimento explícito por escrito do usuário (módulo imutável).
- **Não** dividir `frontend-mobile-preview/src/components/views/TimelinePreviewView.tsx` em árvores React separadas para desktop/mobile — preservar wrappers `display:contents` para não desmontar o `<video>` vivo no resize.
- **Não** enriquecer avatares do histórico Watch sem `{ enrichOnly: true }` (evita mutar a ordenação `watchedAt`).
- **Não** remover vídeos offline de playlists sem contagem de referências (`removeTimelinePlaylistOffline` evita quebrar outras playlists que compartilham o mesmo `offlineVideoId`).
- **Não** ignorar a prop `active` em `frontend-mobile-preview/src/components/views/ProfileHubView.tsx` (a view permanece montada com `display: none` após a primeira visita).
- **Não** persistir URLs assinadas de stream em `timelineCatalogCache.ts` nem ignorar o wipe do Safe Mode.
- **Não** usar `avatarUrl`/`bannerUrl` com fallback para thumbnail de vídeo.

## Blast Radius (Quem Depende)
- `frontend-mobile-preview/src/services/safeModeTeardown.ts` (limpa RAM de Timeline, Profile Hub, Avatares e `imagex_timeline_catalog`).
- `frontend-mobile-preview/src/components/video-player/engine/PersistentPlayerHost.tsx` (handoff de `<video>` entre `TimelineWatchView`, `VideoPlayerModal` e `FloatingMiniPlayer`).
- Contratos com `src/server/profile_hub_library.py`, `src/server/timeline_omni_service.py`, `src/server/timeline_video_save.py`.
- Verificação: suítes `scripts/test_timeline_*.cjs`, `scripts/timeline_overhaul_e2e.py` e `tests/test_timeline_*.py`.
