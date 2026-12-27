# IMAGEX — Protocolo de Context Engineering & Harness Engineering (Porteiro)

> **Complemento sem sobrescrita:** Este arquivo complementa o [`AGENTS.md`](AGENTS.md) pré-existente na raiz (UI/UX, movimento "Híbrida Viva", som seletivo e Design System) e o [`PROJECT_RULES.md`](PROJECT_RULES.md) (módulos imutáveis e i18n). O `AGENTS.md` raiz permaneceu intocado nesta Fase 1.

---

## 1. Visão Geral (5 linhas)
1. **Produto:** IMAGEX v6.6.0 — suíte local-first de extração, galeria, Timeline/Profile Hub, Music Hub, Smart Shorts e Safe Mode.
2. **Backend:** Python / FastAPI / Uvicorn (`src/main.py`, `src/server/server.py`), SQLite, Playwright, `yt-dlp`, FFmpeg/Mutagen e classificador visual ONNX ViT.
3. **Frontend:** React 18 / TypeScript 5.6 / Vite 6 / Tailwind CSS v3.4 / Zustand 4 (`frontend-mobile-preview/`), 23 views e 15 stores.
4. **Superfícies:** Windows Desktop PyWebView + Overlay Win32 (`imagex-build.spec`, `installer/imagex.iss`), PWA standalone iOS/Android (`frontend-mobile-preview/public/sw.js`).
5. **Companheiros:** App Android WebView Kotlin (`android-app/`), extensão Chrome MV3 para X (`chrome-x-connector/`) e site estático (`website/`).

## 2. Mapa de Pastas de Alto Nível
- `src/main.py` — CLI unificada, runner Uvicorn (`--server`) e host desktop PyWebView/Win32 (tray + overlay).
- `src/core/` — caminhos de runtime (`runtime_paths.py`), servidor single-instance, perfis de rede/HLS, modelos e telemetria.
- `src/server/` — API FastAPI (16 routers + 136 rotas em `server.py`), proxies, Safe Mode, Profile Hub e Timeline.
- `src/server/music_sources/` — proxy de áudio zero-disk, remux DASH→M4A em RAM, `ytdlp_guard.py`, catálogo InnerTube e importadores.
- `src/agent/`, `src/browser/`, `src/scout/`, `src/learning/`, `src/updater/` — agentes IA, Playwright, descoberta, aprendizado e updater.
- `frontend-mobile-preview/src/` — SPA React/TS (`components/`, `services/`, `store/`, `hooks/`, `i18n/`, `types/`).
- `frontend-mobile-preview/public/` — `manifest.webmanifest`, `sw.js` (App Shell atômico) e ícones PWA.
- `android-app/`, `chrome-x-connector/`, `installer/`, `website/` — wrapper APK, conector X MV3, Inno Setup e landing page.
- `config/` — conectores empacotados/locais (não commitar segredos nem dados de usuário).
- `docs/architecture/` — memória arquitetural (`CAPABILITY_INDEX.md`, `INVARIANTS_AND_ADRS.md`, `REGRESSION_TEST_ROADMAP.md`).
- `scripts/`, `tests/` — guardrails, 76 suítes Node `.cjs`, verificadores Playwright/PS1 e 132 suítes `pytest`.

## 3. Protocolo Obrigatório Antes de Codar (Reuse-First & Safety Gate)
1. **Regra 1 (Reuse-First):** Antes de propor ou implementar nova feature, rota, hook, serviço, store ou tabela, **LER [`docs/architecture/CAPABILITY_INDEX.md`](docs/architecture/CAPABILITY_INDEX.md)** e reaproveitar/adaptar a fonte da verdade existente em vez de reimplementar do zero.
2. **Regra 2 (Invariantes & Blindagem):** Antes de editar serviços compartilhados, bancos (SQLite/IndexedDB/OPFS), player/proxy, offline, Safe Mode ou build/PWA, **LER [`docs/architecture/INVARIANTS_AND_ADRS.md`](docs/architecture/INVARIANTS_AND_ADRS.md)** e [`PROJECT_RULES.md`](PROJECT_RULES.md).
3. **Regra 3 (Scoped Rules):** Se a pasta sendo editada contiver um `AGENTS.md` local, **LER esse arquivo primeiro**:
   - [`src/server/AGENTS.md`](src/server/AGENTS.md)
   - [`src/server/music_sources/AGENTS.md`](src/server/music_sources/AGENTS.md)
   - [`frontend-mobile-preview/AGENTS.md`](frontend-mobile-preview/AGENTS.md)
   - [`frontend-mobile-preview/src/components/music/AGENTS.md`](frontend-mobile-preview/src/components/music/AGENTS.md)
   - [`frontend-mobile-preview/src/components/profile-hub/AGENTS.md`](frontend-mobile-preview/src/components/profile-hub/AGENTS.md)
   - [`frontend-mobile-preview/src/components/video-player/AGENTS.md`](frontend-mobile-preview/src/components/video-player/AGENTS.md)
4. **Regra 4 (Integração EGM / Spec-First):** Para mudanças que cruzam 2+ módulos, alteram contratos de API/banco/headers `X-ImageX-*`, ou portam funcionalidades entre páginas (ex.: offline/player/Safe Mode para Timeline), **não codar direto**: escrever especificação curta listando explicitamente o que será reutilizado e rodar revisão crítica (`/egm-review-loop` do Elephant-Goldfish Model) antes da implementação.
5. **Regra 5 (UI/UX & Imutabilidade):** Seguir integralmente [`AGENTS.md`](AGENTS.md) (Híbrida Viva, 0px altura, 5 temas, som seletivo) e nunca editar módulos imutáveis (`src/server/smart_shorts_detector.py`, `frontend-mobile-preview/src/components/views/ShortsView.tsx`, `frontend-mobile-preview/src/components/common/VideoPlayerModal.tsx`, `src/server/profile_hub_comment_pages.py`, `src/server/profile_hub_comments.py`, `src/server/profile_hub_comment_sources.py`, `src/server/profile_hub_watch.py`, `frontend-mobile-preview/src/components/profile-hub/timeline/SourceComments.tsx`) sem consentimento escrito do usuário.

## 4. Comandos Oficiais de Validação (Verificados)
- **Portão Unificado de Regressão (`gate_fast` — Fase 2):**
  `python scripts/run_regression_gate.py` *(roda guardrails + `tsc` + 116 `pytest` + 65 `.cjs` + 5 `.test.ts`; flags úteis: `--list`, `--only`, `--tier live_or_e2e`, `--include-quarantine`, `--json`, `--self-test-fail`)*
- **Guardrails determinísticos (docs + segredos):**
  `python scripts/verify_ai_guardrails.py --docs-only`
- **Guardrails em arquivos escopados (diff-aware):**
  `python scripts/verify_ai_guardrails.py --paths <arquivo1> <arquivo2>`
- **TypeScript baseline (`PASS`):**
  `node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json`
- **Gate Music Hub (`pytest`, 38 passed):**
  `python -m pytest tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py -q`
- **Paridade bilíngue (`pt-BR` / `en-US`):**
  `python -m pytest tests/test_translation_integrity.py tests/test_music_ui_regression.py -q`
- **Gate Profile Hub (somente quando autorizado):**
  `python -m pytest tests/test_profile_hub_manifest.py tests/test_video_portal_profiles_and_directory.py tests/test_video_portal_engine.py tests/test_profile_hub_pagination.py tests/test_connector_autodiscover.py -q`
- **Gate Safe Mode:**
  `python -m pytest tests/test_content_safety_core.py tests/test_content_safety_api.py tests/test_content_safety_library_and_media.py tests/test_content_safety_network_gate.py -q`
- **Suítes unitárias Frontend Node (76 arquivos em `scripts/`):**
  - 35 suítes `node:test`: ex. `node --test scripts/test_music_safe_mode_policy_unit.cjs`
  - 41 suítes diretas: ex. `node scripts/test_music_offline_boot_unit.cjs`
- **Observações de baseline:** `ruff`, `mypy`, `flake8`, `eslint`, `prettier` e `vitest` não estão instalados; `scripts/verify_full_app_translations.py` sai com código `0` mas emite aviso de parse JS (`musicHubTranslationsPtBR` não definido), portanto valide i18n via `pytest` acima.

## 5. Protocolo Obrigatório de Fechamento (Anti-Amnésia)
1. **Nova capacidade reutilizável criada** → adicionar 1 linha na tabela correspondente em [`docs/architecture/CAPABILITY_INDEX.md`](docs/architecture/CAPABILITY_INDEX.md).
2. **Causa-raiz crítica ou workaround de plataforma** (Windows/PyInstaller/iOS Safari/Android WebView/codecs/rede) → registrar entrada `INV-XXX` em [`docs/architecture/INVARIANTS_AND_ADRS.md`](docs/architecture/INVARIANTS_AND_ADRS.md).
3. **Encerramento da tarefa** → executar `python scripts/run_regression_gate.py` (ou `python scripts/verify_ai_guardrails.py --paths ...` para mudanças puramente de docs) e reportar o status real PASS/FAIL/QUARANTINED.

## 6. Referências de Arquitetura & Fase 2
- Índice de capacidades reutilizáveis: [`docs/architecture/CAPABILITY_INDEX.md`](docs/architecture/CAPABILITY_INDEX.md)
- Invariantes, ADRs e cicatrizes reais: [`docs/architecture/INVARIANTS_AND_ADRS.md`](docs/architecture/INVARIANTS_AND_ADRS.md)
- Roadmap priorizado de testes (Fase 2): [`docs/architecture/REGRESSION_TEST_ROADMAP.md`](docs/architecture/REGRESSION_TEST_ROADMAP.md)
- Portão unificado e manifesto de regressão: `scripts/run_regression_gate.py` e `scripts/regression_manifest.json`
- Hook `pre-commit` opcional (não instalado automaticamente): `scripts/install_git_hooks.py`

## 7. Movimento Obrigatório & Pontes Multi-IA
- **Identidade Tátil Obrigatória:** O IMAGEX (Windows Desktop + Android APK + iOS Safari PWA) exige animações fluidas e gestos de swipe 120Hz (`frontend-mobile-preview/src/services/motionGestures.ts` + `frontend-mobile-preview/src/services/motionConfig.ts`). Consulte sempre [`docs/motion-system.md`](docs/motion-system.md) e `INV-024` — nunca remover ou degradar no Android/iOS.
- **Zero Vazamento de Fontes (Obrigatório):** Proibido citar nomes literais de portais de vídeo/sites adultos em commits, `README.md`, `docs/**`, `website/**` ou novos arquivos/testes (ver `PROJECT_RULES.md` §4 e Check 6 de `scripts/verify_ai_guardrails.py`).
- **Pontes Multi-IA (Single Source of Truth):** Não duplique regras fora dos arquivos canônicos (`AGENTS.md`, `AGENTS.context.md`, `PROJECT_RULES.md`, `docs/motion-system.md`, `docs/architecture/CAPABILITY_INDEX.md`, `docs/architecture/INVARIANTS_AND_ADRS.md`).
  - `GEMINI.md` (Gemini / Antigravity / Lune) · `.agents/rules/imagex-guardrails.md` (Antigravity `trigger: always_on`) · `CLAUDE.md` (Claude Code) · `.github/copilot-instructions.md` (GitHub Copilot)
  - `.cursor/rules/imagex-guardrails.mdc` (`alwaysApply: true`) · `.windsurf/rules/imagex-guardrails.md` (`trigger: always_on`)
