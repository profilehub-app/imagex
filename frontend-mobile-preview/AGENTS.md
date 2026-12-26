# Escopo Local — `frontend-mobile-preview/` (SPA, PWA & Estado)

> Leia também [`AGENTS.md`](../AGENTS.md), [`AGENTS.context.md`](../AGENTS.context.md), [`docs/architecture/CAPABILITY_INDEX.md`](../docs/architecture/CAPABILITY_INDEX.md) e [`docs/architecture/INVARIANTS_AND_ADRS.md`](../docs/architecture/INVARIANTS_AND_ADRS.md).

## Responsabilidade
SPA React 18 / TypeScript 5.6 / Vite 6 / Tailwind CSS v3.4 (`frontend-mobile-preview/src/App.tsx`, 23 views hash-synced `#/<view>`, 15 stores Zustand) + PWA standalone (`frontend-mobile-preview/public/sw.js`, `frontend-mobile-preview/public/manifest.webmanifest`) + bundle embutido do APK Android e Overlay Windows (`#/overlay-notifications`).

## Reutilizar Obrigatoriamente (Fonte da Verdade)
- **URLs Android/Remoto & ambiente:** `frontend-mobile-preview/src/services/apiBase.ts` (`resolveApiUrl`, `isAndroidEmbeddedApp`, `isIosStandalonePwa`, `installAndroidFetchInterceptor`).
- **Offline (OPFS / IDB):** `frontend-mobile-preview/src/services/videoOfflineDb.ts` + `frontend-mobile-preview/src/services/videoOfflineOpfsWorker.ts`, `frontend-mobile-preview/src/services/photoOfflineDb.ts`, `frontend-mobile-preview/src/services/musicOfflineDb.ts`, `frontend-mobile-preview/src/services/timelinePlaylistOffline.ts`.
- **Concorrência HTTP/1.1 & Atividades:** `frontend-mobile-preview/src/services/networkPriorityGate.ts` (reserva sockets para áudio) e `frontend-mobile-preview/src/services/backgroundActivityStore.ts` (pub-sub sem ciclo de stores).
- **Safe Mode & boot offline:** `frontend-mobile-preview/src/store/useContentSafetyStore.ts`, `frontend-mobile-preview/src/services/safeModeRuntime.ts`, `frontend-mobile-preview/src/services/safeModeTeardown.ts`, `frontend-mobile-preview/src/services/offlineBootPolicy.ts`.
- **UI, diálogos, gestos, háptica, som & i18n:** `frontend-mobile-preview/src/components/common/AppDialog.tsx`, `frontend-mobile-preview/src/services/motionGestures.ts`, `frontend-mobile-preview/src/services/haptics.ts`, `frontend-mobile-preview/src/services/soundEffects.ts`, `frontend-mobile-preview/src/i18n/translations.ts`.
- **Regras locais de subdomínio:** [`frontend-mobile-preview/src/components/music/AGENTS.md`](src/components/music/AGENTS.md), [`frontend-mobile-preview/src/components/profile-hub/AGENTS.md`](src/components/profile-hub/AGENTS.md), [`frontend-mobile-preview/src/components/video-player/AGENTS.md`](src/components/video-player/AGENTS.md).

## NÃO Fazer (Armadilhas Reais)
- **Não** omitir `resolveApiUrl(...)` em `<img src>`, `<video src>` ou `<audio src>` — o interceptor `window.fetch` do Android APK só reescreve chamadas `fetch('/api/...')`.
- **Não** chamar `.getState()` no escopo de módulo entre stores circulares (`useAppStore` ↔ `useContentSafetyStore` ↔ `safeModeTeardown.ts`).
- **Não** confiar em `__imagexSafeModeLocked` no import inicial (pode ser `undefined` antes de `hydrate()`).
- **Não** cachear `/api/*`, `/ws/*`, `Range`, ou `audio`/`video` em `frontend-mobile-preview/public/sw.js`, nem publicar mudança visual sem incrementar `APP_SHELL_CACHE`.
- **Não** definir `--app-desktop-shell-max-width: none` (use `100%`; `calc(none + 16px)` invalida a regra CSS), nem trocar `<header class="imagex-top-header-inner glass-panel">` por `<div>`.
- **Não** importar `timeline-theme.css` antes de `index.css` em `frontend-mobile-preview/src/main.tsx`.
- **Não** usar utilitários ausentes do Tailwind v3.4 (`w-13`, `h-13`, `xs:`, `/12`).
- **Não** ler `useContentSafetyStore.enabled` cru dentro do Music Hub (use `selectIsMusicLockedBySafeMode`).
- **Não** alterar sem consentimento escrito: `frontend-mobile-preview/src/components/views/ShortsView.tsx`, `frontend-mobile-preview/src/components/common/VideoPlayerModal.tsx`, `frontend-mobile-preview/src/components/profile-hub/timeline/SourceComments.tsx`.
- **Não** duplicar lógica de download offline, detecção de HLS/CDN volátil, fallback HTTP `470`/expiração ou formatação de erro fora de `frontend-mobile-preview/src/services/videoOfflineDb.ts`, nem mutar `video.streamUrl` in-place (ver `INV-019` em `docs/architecture/INVARIANTS_AND_ADRS.md`).

## Blast Radius (Quem Depende)
- Todas as 23 views em `frontend-mobile-preview/src/App.tsx`, além da rota `#/overlay-notifications` (`OverlayNotificationsShell.tsx`).
- Build de desktop PyWebView (`imagex-build.spec` empacota `frontend-mobile-preview/dist`).
- APK Android (`build_apk.bat` espelha `dist/` em `android-app/app/src/main/assets/web/`).
- PWA iOS Safari e Android (validação obrigatória: `tsc --noEmit` + suítes `scripts/test_*.cjs` afetadas).
