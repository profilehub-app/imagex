# DIRETRIZES DE IMUTABILIDADE DO PROJETO (PROJECT RULES)

> [!IMPORTANT]
> **REGRA DE OURO PARA AGENTES, DESENVOLVEDORES E IAs:**
> Os componentes listados abaixo foram homologados, validados empiricamente por benchmarks e declarados **PERFEITOS E IMUTÁVEIS** pelo usuário em 17/10/2026.
> Nenhuma IA ou agente autônomo está autorizado a alterar, refatorar, reescrever ou degradar estes módulos sem consentimento explícito e por escrito do usuário.

> [!CAUTION]
> **LEITURA COMPLEMENTAR OBRIGATÓRIA (NÃO DAR SKIP):** Este arquivo **não** substitui [`AGENTS.md`](AGENTS.md), [`AGENTS.context.md`](AGENTS.context.md), [`docs/architecture/INVARIANTS_AND_ADRS.md`](docs/architecture/INVARIANTS_AND_ADRS.md), [`docs/architecture/CAPABILITY_INDEX.md`](docs/architecture/CAPABILITY_INDEX.md) nem os `AGENTS.md` locais das pastas editadas. Leia-os obrigatoriamente antes de planejar, sair do `plan_mode`, acionar `@swarm`/subagentes ou editar código, e nunca pule modificações ou validações solicitadas.

---

## 1. Módulos Blindados e Imutáveis

### ⚡ Inteligência de Melhores Momentos & Smart Shorts
- **Arquivo Principal Backend:** `src/server/smart_shorts_detector.py`
- **Integração de Vídeo Backend:** `src/server/video_service.py` (Métodos `get_or_detect_smart_highlight` e rotas de highlight em `server.py`)
- **Top 3 Highlights & NMS:**
  - `hl_gold`: Clímax Principal (Ouro)
  - `hl_silver`: Destaque Secundário (Prata)
  - `hl_bronze`: Gancho Dinâmico (Bronze)
  - Supressão Não-Máxima Temporal (NMS) com raio mínimo de 55s para garantir diversidade e evitar cortes sobrepostos.
- **Janela de Duração Configurável:** Suporte a 15s, 30s e 60s (padrão 30s).
- **Curva de Audiência Heatmap:** Prioridade para dados virais do `yt-dlp`.
- **Suíte de Benchmarks & Prova de Conceito:** `scripts/poc_moment_intelligence/`

### 📱 Experiência de Shorts & Player Frontend
- **Interface dos Shorts:** `frontend-mobile-preview/src/components/views/ShortsView.tsx`
  - Ciclagem de badges: `🥇 Clímax #1` $\rightarrow$ `🥈 Destaque #2` $\rightarrow$ `🥉 Destaque #3` $\rightarrow$ `▶️ Início (0:00)`.
  - Seletor de duração na gaveta de preferências (15s, 30s, 60s).
  - Autoplay contínuo com `playVideoSafely` (nunca travar a rolagem com `isPaused = true`).
- **Player Modal:** `frontend-mobile-preview/src/components/common/VideoPlayerModal.tsx`
  - Marcadores (notches) visuais no scrubber para os 3 destaques.
  - Conforme orientação posterior do usuário, mostrar somente as marcações na barra, sem botão ou ícone separado de Clímax.

### 💬 Comentários na Origem & Audiência do Criador (Watch View)
- **Declarado imutável pelo usuário em 24/11/2026.** Nenhuma IA ou agente autônomo está autorizado a alterar, refatorar ou degradar estes módulos sem consentimento explícito e por escrito do usuário:
- **Backend de Comentários Paginados:** `src/server/profile_hub_comment_pages.py`
  - Paginação progressiva read-only por cursor em memória, ordenação `popular` / `newest` para origens suportadas (`sort` + `supported_sorts`), decodificação de entidades HTML (`&nbsp;`, `&#039;`, `&amp;`, `<br>`), redirecionamentos same-origin e retry automático para falhas transitórias (`429`/`5xx`).
- **Backend de Comentários Legado & Adaptadores:** `src/server/profile_hub_comments.py` e `src/server/profile_hub_comment_sources.py`
  - Sanitização centralizada (`sanitize_comment_text`), extração de datas/curtidas e contratos polimórficos de ordenação (`supported_comment_sorts`, `comment_sort_page_url`) e audiência (`extract_profile_audience`).
- **Backend de Watch & Enriquecimento Genérico de Audiência:** `src/server/profile_hub_watch.py`
  - Enriquecimento agnóstico de origem (`_WatchAuthorProfileAdapter` + `_enrich_watch_audience`), sem nomes de sites hardcoded.
- **Componente Frontend de Comentários:** `frontend-mobile-preview/src/components/profile-hub/timeline/SourceComments.tsx`
  - Carregamento progressivo, cache por sessão/ordenação, alternador bilíngue `Popular` / `Newest` (`Populares` / `Mais recentes`) exibido somente quando a origem suporta ordenação, exibição de respostas e retry automático para falhas transitórias (`502`/`503`/`504`/`429`).
- **Cliente de API de Watch & Comentários:** `frontend-mobile-preview/src/services/profileHubWatchApi.ts` e `frontend-mobile-preview/src/services/profileHubComments.ts`

### 🎵 Módulo Music Hub & Backend (Proteção Anti-Regressão)
- **Protegido contra regressões em 03/12/2026.** Qualquer futura correção de bug, melhoria ou adição no Music DEVE preservar os contratos abaixo e passar na suíte de regressão antes de concluir:
- **Backend Music:** `src/server/music_router.py`, `src/server/music_library.py`, `src/server/music_import_service.py`, `src/server/music_sources/*`
- **Frontend Music Hub & Player:** `frontend-mobile-preview/src/components/music/hub/*`, `frontend-mobile-preview/src/components/music/player/*`, `frontend-mobile-preview/src/components/music/music-hub.css`, `frontend-mobile-preview/src/i18n/musicHubTranslations.ts`
- **Invariantes obrigatórios:**
  - Ordenação de playlists sempre via `MusicPlaylistSortMenu` (popover ancorado no desktop + `MusicBottomSheet` no mobile), com os 5 modos canônicos (`Ordem personalizada` / `Custom order` como padrão, `Título` / `Title`, `Artista` / `Artist`, `Álbum` / `Album`, `Adicionados recentemente` / `Recently added`). Nunca regredir para `<select>` nativo ou rotular `custom` como `Recentes`.
  - Paridade 100% bilíngue (`pt-BR` e `en-US`) em `musicHubTranslations.ts`, verificada automaticamente por `tests/test_music_ui_regression.py`.
- **Gate obrigatório antes de concluir qualquer alteração que toque o Music:**
  - `python -m pytest tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py -q`
  - `node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json`

### 🧩 Profile Hub — Descoberta Estrutural, Avatares/Banners & Thumbnails
- **Declarado IMUTÁVEL / PROTEGIDO pelo usuário em 06/12/2026.** Nenhuma IA ou agente autônomo está autorizado a editar, refatorar, reescrever ou alterar comportamento nestes módulos/funções sem **parar antes, explicar exatamente quais arquivos precisam mudar e por quê, e obter permissão explícita do usuário**:
  - **Extratores & Detecção Estrutural (`src/server/profile_hub_workers.py`):** `detect_structural_profile_platform`, `_extract_window_initials`, `extract_portal_state_*`, `extract_portal_tube_*`, `extract_portal_grid_*`, `normalize_portal_state_profile_base_url`.
  - **Serviço de Scan (`src/server/profile_hub_service.py`):** precedência da detecção estrutural sobre conectores `VideoPortalDescriptor` autodescobertos/sem `profile` em `_scan_profile`.
  - **Manifesto de Perfil (`src/server/profile_hub_manifest.py`):** `parse_profile_page` e `assemble_video_portal_profile` (sem fallback de `avatarUrl`/`bannerUrl` para thumbnail de vídeo).
  - **Motor Genérico de Vídeo (`src/server/video_portal_engine.py`):** `_pick_image_url` (suporte a `data-thumb`, `data-poster`, `data-srcset`, `srcset`, `<picture><source>`) e `parse_portal_profile_root` (com `extract_structured_profile_avatar`).
  - **Avatares & Catálogo de Origem:** `src/server/profile_hub_avatar_extractors.py` e `src/server/profile_hub_source_catalog.py`.
- **Invariantes obrigatórios:**
  - Conectores autodescobertos/mínimos (`not vp_conn.profile`) nunca podem sobrepor os extratores estruturais (`portal_state`, `portal_tube`, `portal_grid`).
  - Nunca usar thumbnail de vídeo (nem `og:image` genérico/de thumbnail) como `avatarUrl` ou `bannerUrl` de perfil.
  - Preservar resolução de imagens lazy-loaded (`srcset`/`data-srcset`/`<picture><source>`) e parsing robusto de `window.initials` (`raw_decode` + busca recursiva de `videoThumbProps`).
- **Gate obrigatório quando alterações forem explicitamente autorizadas:**
  - `python -m pytest tests/test_profile_hub_manifest.py tests/test_video_portal_profiles_and_directory.py tests/test_video_portal_engine.py tests/test_profile_hub_pagination.py tests/test_connector_autodiscover.py -q`

---

## 2. Regra de Não-Destrutividade
- **NUNCA** disparar reanálise ou sobrescrita em massa de metadados da biblioteca sem solicitação explícita do usuário.

---

## 3. Regra de Internacionalização e Multi-idioma Obrigatórios (100% i18n)
- **Nenhum texto visível ao usuário pode ser adicionado sem suporte bilíngue (`pt-BR` e `en-US`).**
- Todo componente novo, view, modal, drawer, filtro, slider, player, notificação toast ou diálogo DEVE:
  1. Registrar chaves correspondentes nos dois dicionários em `frontend-mobile-preview/src/i18n/translations.ts` (`pt-BR` e `en-US`).
  2. Ou aplicar guardas estritas de idioma (`isEn ? '...' : '...'`).
  3. Respeitar o idioma ativo em nomes canônicos e fallbacks (ex: `General` vs `Geral`, `Extracted` vs `Extraídos`, `Video` vs `Vídeo`, `Photo` vs `Foto`).
  4. Em `useAppStore.ts` e serviços com emissão de notificações (`addNotification`), checar `getIsEn()` ou `settings.language` antes de compor o título e mensagem.
- **Verificação obrigatória antes de concluir qualquer tarefa de interface:**
  - `node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json`
  - Garantir que não existam strings hardcoded em português desprotegidas no modo `en-US`.

---

## 4. Política Estrita de Neutralidade de Fontes (Proibido Vazar Nomes de Sites)
- **NENHUM agente, IA ou desenvolvedor está autorizado a escrever nomes literais de portais adultos ou fontes de vídeo de terceiros** em:
  - Mensagens de commit (`git commit -m ...`), títulos/descrições de PRs ou tags;
  - Documentação (`README.md`, `docs/**`, `AGENTS*.md`, `PROJECT_RULES.md`);
  - Notas de release (`docs/release-notes-*.md`) e site promocional (`website/**`);
  - Novos arquivos, comentários ou nomes de testes.
- Use sempre terminologia genérica e neutra: *"supported video portals"*, *"catalog sources"*, *"creator feeds"*, `portal_grid`, `portal_tube`, `portal_state`.
- Esta regra é aplicada automaticamente pelo **Check 6** de `scripts/verify_ai_guardrails.py` e pelos hooks `pre-commit` / `commit-msg` (`scripts/install_git_hooks.py`).
