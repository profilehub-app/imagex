# Plano 3 · Music Hub e Reprodutor Completo do IMAGEX

> **Contrato unificado de arquitetura visual, navegação e interface** para a branch `feat/music-backend` (revisado em 2 de dezembro de 2026 após auditoria especializada e inspeção das 10 capturas reais de referência).  
> **Foco de produto:** experiência de aplicativo de música completo integrado ao IMAGEX (**Profile Hub → Música**), combinando o melhor da ergonomia do **YouTube Music** e do **Spotify** com a identidade visual, os 5 temas e o sistema de movimento do IMAGEX.  
> **Fontes suportadas:** Biblioteca local do IMAGEX, YouTube Music, Spotify (importação pública de playlists) e Podcasts RSS. **Sem Deezer**, sem métricas inventadas (nunca fabricar contagem de streams, ouvintes mensais ou seguidores) e sem interferir em `data/albums/`, `data/videos/`, Timeline, Shorts, PiP de vídeo ou regras de Safe Mode.

**Fluxo de ouro de ponta a ponta:** abrir **Profile Hub → Música**, buscar *Michael Jackson*, abrir *XSCAPE (Deluxe, 17 faixas)*, tocar *“Chicago (Original Version)”*, continuar navegando por outras telas/prateleiras, abrir o Painel Direito ou Letras, e voltar à mesma linha do álbum com música, fila e foco preservados. **Tocar** faz streaming sem gravar em disco; **Salvar offline** persiste cópia reproduzível no aparelho (iPhone/Android/Windows sem PC/internet); **Exportar** gera arquivo com tags/capa para outro player. Os três gestos têm destinos e feedbacks distintos.

---

## 1. Entrada, Navegação, Integração no Shell e Mapa de Rotas

### 1.1 Entrada no Menu Global (`Sidebar.tsx`) e Integração no `App.tsx` e PWA
- **Menu lateral global (`Sidebar.tsx`):** mover `music-lab` do grupo `t.libraryExplorer` para `t.profileHub`, imediatamente após `profile-hub`. Rótulo **Música / Music** (`pt-BR`/`en-US`), ícone Lucide `Music`, **sem badge `LAB`**. Preservar o `ViewId` (`'music-lab'`), o link antigo `#/music-lab` e a entrada restrita offline-only da PWA. Aplicar `pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]` no drawer mobile e `h-[100dvh]` no `<aside>` desktop.
- **Integração cirúrgica no `App.tsx` (seguindo o precedente de `timeline-preview` e `shorts`):**
  1. Quando `currentView === 'music-lab'`, **ocultar `TopHeader` e `TopTabBar`** (eliminando barra dupla, busca duplicada e perda de `96 px` verticais). Passar `onOpenMobileMenu={() => setMobileMenuOpen(true)}` ao `MusicHubShell`. No boot `shouldEnterOfflineMusicOnlyShell` (`onOpenMobileMenu === undefined`), ocultar o gatilho do drawer global e exibir badge compacta `Offline`.
  2. **`MusicTopBar` (`56 px`, Desktop)** e **`MusicMobileHeader` (`56 px + env(safe-area-inset-top)`, Mobile)** assumem os controles globais essenciais: `<SafeModeToggleButton variant="header" />` (ou `variant="mobile" className="min-w-[44px] min-h-[44px]"`) + Sino (`NotificationDrawer` filtrado por Música). No mobile, as 4 abas raiz (`home`, `explore`, `search` Estágio 1, `library`) exibem **`[ImagexAppMark 28px + Rótulo]`** (igual `TimelineMobileHeader.tsx`) para abrir o drawer global do IMAGEX em **1 toque**; telas internas exibem `[← Voltar 44px]`.
  3. **`<main>` em `music-lab` (shell normal e boot offline-only):** usa `overflow-hidden flex flex-col pb-0` (`height: 100dvh`). No desktop (`≥ 960 px`), entrega **3 painéis de rolagem independente**; no mobile (`< 640 px`), o canvas interno rola verticalmente com `overscroll-behavior-y: contain` (bloqueando *pull-to-refresh* acidental). Como `MobileBottomBar.tsx` já está depreciado (`return null`), `MusicMobileNav` é a **única** barra inferior no mobile dentro de `music-lab`.
  4. **Coexistência com `MiniTaskDock`, `NotificationToastStack` e `FloatingMiniPlayer`:** `MusicHubShell` e `MusicPlayerBar` publicam `--music-bottom-offset` em `document.documentElement` (`calc(var(--music-nav-height) + var(--music-dock-height))`, sem duplicar `env(safe-area-inset-bottom)`). Os **3 blocos** de `MiniTaskDock.tsx` (`mobilePillRef`, `desktopPillRef`, `expandedDockRef`) usam `bottom: calc(var(--music-bottom-offset, env(safe-area-inset-bottom, 0px)) + 12px)` (removendo `bottom-4`/`md:bottom-4`). `NotificationToastStack.tsx` fica no topo (`fixed top-16`) e aplica `top: calc(env(safe-area-inset-top, 0px) + 64px)` para não colidir com a status bar iOS.
  5. **Viewport PWA (`frontend-mobile-preview/index.html`):** atualizar `<meta name="viewport">` de `viewport-fit=contain, user-scalable=no` para **`width=device-width, initial-scale=1.0, viewport-fit=cover`** (mantendo zoom WCAG 200%, já que inputs têm `font-size: 16px` anti-zoom em `index.css`) e `apple-mobile-web-app-status-bar-style="black-translucent"` para gradientes atmosféricos edge-to-edge atrás da Dynamic Island/notch.
  6. **Persistência ao sair de `music-lab`:** ao navegar para Galeria, Vídeos ou Timeline, apenas `MusicPlayerBar` permanece persistente (no mobile, apenas o Mini-player flutuante `60 px` acima de `safe-area`, sem Bottom Nav musical). Em Watch/PiP e Shorts, cede o foco de áudio ao vídeo audível.
  7. **Guard do hash em `App.tsx`:** adicionar guard idêntico ao de `profile-hub` no efeito que escreve `window.location.hash`, preservando `?screen=...&...` para deep links e botão Voltar do Android/iOS.

### 1.2 Endereçamento (`#/music-lab`) e Disciplina de Histórico
- **Query allowlist:** `screen=home|explore|mood|search|artist|album|playlist|library|collection|podcast|episode|audiobook|presave|imports|profile|history|recap|preferences|jam` (`#/music-lab` sem `screen` abre `home`).
- **Identidade de entidade:** remota usa `p` e `id` da `Ref` do Plano 2; local/dispositivo usa `scope=device&id=...` (IDs locais nunca vão ao adapter remoto).
- **Parâmetros de filtro:** Busca usa `q` e `filter`; Biblioteca usa `tab=liked|playlists|albums|artists|podcasts|audiobooks|offline`, `origin=all|created|collab|imported|offline`, `folder=...`, `sort=...`.
- **Overlays deep-linkáveis:** `panel=queue|history|lyrics|related|devices|eq|context` e `dialog=collaborators|share|storage|shortcuts|folders|drive`.
- **Regras de `history.pushState` vs. estado efêmero:**
  - `App.tsx` reconhece a query musical no parser **e** no efeito que atualiza `window.location.hash`.
  - **Entram em `history.pushState`:** mudanças de `screen=*` e modais/telas cheias (`MusicNowPlaying`, `Palco Imersivo`, `Modo Direção`, `dialog=*` deep-linkáveis). Digitação na busca, correções de URL e higienização de deep link inválido/frio fazem `replaceState`.
  - **NÃO entram em `history.pushState`:** menus contextuais (`MusicTrackMenu`) e popovers leves (`MusicDevicePicker`, `MusicSleepTimerMenu`) fecham por estado local (`Esc`/backdrop), evitando corromper o botão Voltar no iOS/Android.
  - **Deep link inválido ou frio:** `?panel=lyrics` sem faixa ativa ou `?dialog=collaborators` fora de playlist válida descarta o parâmetro via `replaceState` e abre a tela pai sem erro fatal. Link de entidade inexistente exibe `MusicScreenState` com botão Voltar à tela musical pai.
  - **Restauração de contexto:** Back/Forward (tanto do navegador quanto os botões `< >` na `MusicTopBar`) restauram abas, scroll, card/linha focada e filtros.

### 1.3 Mapa Consolidado de Todas as 19 Telas (`screen=*`)

| `screen` | Marco | Destino / Função | Desktop (`≥ 960 px`) | Compacto (`< 640 px`) | Modo Offline |
|---|---|---|---|---|---|
| `home` *(padrão)* | U2 | Início personalizado + Atalhos 4×2 + Mixes + Estações | Grade 4×2 hover-tint + Quick Picks 3×4 + prateleiras + Painel Dir. | Grade 2×4 (≥360px) / 1×6 (320px) + carrosséis touch | Mostra atalhos, curtidas e salvos locais + aviso fino |
| `explore` | U2 | Lançamentos, Paradas, Momentos e Gêneros, Podcasts | 4 tiles topo + lançamentos + grade 4×N com barra lateral colorida 4px | 2×2 tiles + carrosséis + pills roláveis | Aviso offline com CTA para Biblioteca |
| `mood` *(modo de `MusicExplore`)* | U2 | Playlists/mixes de um humor ou gênero | H1 + grid `minmax(168px,1fr)` com retorno | H1 + grid `minmax(136px,1fr)` | Snapshot transitório se autorizado, senão aviso |
| `search` | U2 | Busca unificada + 7 filtros + sugestões locais | Campo na TopBar + Melhor Resultado + `Com [Artista]` + lista mista | Campo focado 48px + chips roláveis + busca vazia rica | Busca local identificada na Biblioteca + letras locais |
| `collection` | U2 | “Mostrar tudo” de prateleiras remotas ou locais | Grid paginado (`GET /{p}/collections/{id}` ou local) + Voltar | Grid 2 cols paginado | Somente coleções locais |
| `artist` | U2 | Página do artista | Hero 240px + Card Curtidas locais + Top 5 + Discografia + Relacionados | Hero 168px + lista compacta | Abre seleção local confirmada do artista |
| `album` | U2 | Detalhe de álbum / edição | **Hero Horizontal Full-Width** + gradiente contínuo + tracklist 100% + sticky header | Capa 192px centralizada + ações polegar + tracklist | Abre edição salva; faixas sem blob atenuadas (`CloudOff`) |
| `playlist` | U3 / U9 | Playlist pessoal, colaborativa ou externa | **Hero Horizontal Full-Width** + avatares collab + toolbar/virtualização | Empilhado + toolbar compacta | Toca disponíveis em ordem; edição collab bloqueada |
| `library` | U3 | Minha Biblioteca Musical completa | Abas + pins + pastas + busca interna + filtros + seleção em lote | Abas roláveis + busca interna + seleção em lote | 100% funcional para curtidas, playlists e offline |
| `imports` | U3 | Assistente de importação (Spotify/YT link + arquivos locais) | Painel central `max-width: 640px` com abas Link / Arquivos + revisão | Tela inteira + CTA inferior | Exibe jobs anteriores; novo link pede rede |
| `podcast` | U4 (F3) | Página do programa de podcast | Hero horizontal + Continuar episódio + lista paginada | Empilhado + lista de episódios | Mostra episódios salvos e progresso local |
| `episode` | U4 (F3) | Detalhe de episódio | Metadados + capítulos clicáveis + descrição segura | Empilhado + capítulos | Reproduzível se salvo offline |
| `audiobook` | U7 | Detalhe de audiolivro (`.m4b` / pasta local / catálogo) | Hero + progresso global + abas Capítulos / Marcadores | Empilhado + abas | Reproduzível com capítulos e bookmarks no IDB |
| `presave` | U7 | Lançamento futuro + contagem regressiva | Hero + contador `font-mono` + faixas liberadas/bloqueadas | Empilhado + contador | Exibe estado pré-salvo salvo no IDB |
| `profile` | U5 | Seu perfil musical (7/30/90 d) | Hero circular 176px + “Visíveis apenas para você” + Top Artistas/Faixas/Playlists | Hero compacto + prateleiras | 100% local a partir do histórico do dispositivo |
| `history` | U5 | Tocados recentemente (cronológico) | Lista agrupada (*Hoje / Ontem / Esta semana*) + limpar | Lista agrupada + filtro rápido | 100% local a partir do histórico do dispositivo |
| `recap` | U5 | Cartões interativos de resumo mensal/anual local | Cartões navegáveis + exportar PNG em `MusicShareDialog` | Tela inteira com setas/toque | 100% local (dados medidos no dispositivo) |
| `preferences` | U5 / U6 | Ajustes completos (EQ inline, fontes locais, `MusicStorageBar`) | Índice lateral 200px + coluna 720px dentro do shell | Seções expansíveis + sticky header | 100% utilizável (ações de rede sinalizadas) |
| `jam` | U9 | Sessão de escuta conjunta na LAN | Painel de sync + participantes + fila compartilhada | Abas Tocando / Fila / Participantes | Informa desconexão da LAN com botão Reconectar |

---

## 2. Sistema Visual Travado, Atmosfera Dinâmica e Movimento

### 2.1 Tokens Canônicos (5 Temas IMAGEX — Model B do `DESIGN.md`)
Origem única: variáveis globais em `frontend-mobile-preview/src/index.css`, aliases `--tl-*` em `components/profile-hub/timeline/timeline-theme.css` e utilities de `tailwind.config.js`. CSS estritamente escopado em `.music-hub`, `.music-player` e raízes dos portais musicais em `components/music/music-hub.css`. **Nunca criar tema musical global.** Caso `--tl-surface-glass` ou `--tl-accent-text-strong` não estejam presentes em algum preset, declarar fallbacks escopados em `.music-hub` (nunca em `:root`). Garantir carga no boot normal e no shell offline-only.

| Papel | Aplicação exata |
|---|---|
| Fundo, painéis e elevação | Fundo externo do shell 3-painéis: `--tl-bg` (`--bg-main`); painéis internos arredondados (`rounded-2xl`, `12 px` ou `16 px` no desktop com gap `8 px`): `--tl-surface` (`--bg-surface`); cards internos e hover: `--tl-surface-hover`; popovers/dock/menus: `--tl-surface-elevated` + `shadow-card-elevated` (uma única vez). Backdrop usa `--tl-scrim`. Superfície opaca ou `--tl-surface-glass` (`backdrop-filter: blur(16px)` com fallback opaco) sob texto sobre arte. |
| Bordas e proporções | Separadores `1 px` `--tl-border`; inputs, dock e painéis `1 px` `--tl-border-strong`. Pílulas `rounded-full`, controles `rounded-lg` (`8 px`), capas `rounded-xl` (`12 px`), painéis `rounded-2xl` (`16 px`). Retrato de artista **circular** (`rounded-full`); capa de álbum/playlist **quadrada 1:1 inteira** sem corte. |
| Texto e contraste | `--tl-text-primary` para títulos/dados, `--tl-text-secondary` para artista/ano/estados, `--tl-text-muted` apenas para info suplementar após passar contraste. **Nunca** reduzir `opacity` de texto descritivo para criar hierarquia. AA obrigatório: `≥ 4,5:1` texto normal, `≥ 3:1` texto grande (`24 px` normal ou `18,67 px` bold) e controles/foco nos 5 temas (`dark-slate`, `deep-oled`, `clean-light`, `cyber-studio`, `hub-violet`). |
| Ação primária e seleção | Botão Play principal e CTAs: `--tl-accent` + `--tl-accent-contrast` (hover conserva contraste AA + `shadow-glow-brand`). Aba ativa com traço inferior `2 px` `--tl-accent-text` e `aria-current`/`aria-selected`; chip/linha ativa em `--tl-accent-soft` + contorno `--tl-accent-border`. Like ativo com coração preenchido, `aria-pressed` e nome acessível. |
| Foco e estados | `:focus-visible` com outline sólido `2 px` `--border-focus` (ou `--tl-text-primary` se contraste `< 3:1`), offset `2 px`. Erro (`accent.rose`), concluído (`accent.emerald`) e alerta (`accent.amber`) sempre acompanhados de texto + ícone Lucide. Disabled usa borda base, texto secundário e justificativa próxima. |
| Tipografia | `font-sans`: Plus Jakarta Sans, Inter, -apple-system, sans-serif. Hero desktop `clamp(2rem, 3.2vw, 3.5rem)` 800 (mín. `32 px`, máx. `56 px` com `line-height: 1.08`), Hero mobile `24/30 px` 700, H1 interno `24/32 px` 700, H2 `20/28 px` 700, eyebrow `11/14 px` 700 uppercase `tracking-wider`, título de card/linha `14/20 px` 600, corpo `14/20 px` 400, metadados `12/16 px` 500. Inputs `16/24 px` (proteção anti-zoom iOS). Tempos, durações, frequências, contadores e telemetria em `font-mono` JetBrains Mono + `tabular-nums`. |

### 2.2 Atmosfera Dinâmica de Capa e Micro-Detalhes de Acabamento
- **Extração segura (`colorExtractor.ts`):** passar apenas imagem editorial autorizada (ou blob de capa IDB) para `extractDominantColors(url)`. Somente se retornar amostras reais (o helper `extractSpatialDualColors` devolve fallback fixo em erro), ler `{ center, lateral }` e atribuir `--music-atmo-center` e `--music-atmo-lateral`. Carregar uma vez por identidade de arte, ignorar resposta antiga ao trocar item, revogar `blob:` URLs e limpar chaves transitórias no teardown.
- **Onde a atmosfera atua:**
  1. **Hero de Álbum / Playlist / Artista / Perfil:** gradiente vertical contínuo de `180°` a partir de `--music-atmo-center` (`opacity 0,34` escuro / `0,14` claro) fundindo suavemente em `--tl-surface` atrás da barra de ações e do início da tracklist.
  2. **Home (Hover-Tint nos 8 Atalhos Rápidos):** passar mouse ou focar um card da grade `4×2` alterna duas camadas decorativas no topo da Home por `opacity` (`350 ms ease-out`, GPU-only), tingindo o fundo sutilmente com a cor daquela capa (zero transição sob reduced motion).
  3. **Now Playing & Palco Imersivo:** gradiente `120°` dual-color (`opacity 0,18` escuro / `0,08` claro). Em `clean-light`, o Palco Imersivo oferece modo claro adaptado ou `.media-stage-dark` opt-in.
- **Micro-detalhes honestos:**
  - **Indicador “Tocando agora”:** substitui o número da faixa na linha ativa por **3 barras verticais `2 px`** em `--tl-accent-text` animadas apenas com `transform: scaleY(...)` (GPU-only). Congela em altura baixa quando pausado; vira ícone estático `Volume2` (`14 px`) sob `disableAllAnimations` / `prefers-reduced-motion`.
  - **`MusicCoverMosaic` (Playlists):** `≥ 4` capas distintas → grade `2×2` com divisor interno `1 px` `--tl-border`; `1–3` capas → primeira capa inteira `1:1`; `0` capas → monograma musical (`Music` sobre gradiente suave `--tl-surface-elevated` → `--tl-accent-soft`).
  - **Badges estritamente verificados:** `E` (`16×16 px`, apenas se `explicit === true`), `Offline` (ícone esmeralda apenas após commit IDB), `Lossless` (`font-mono 10 px` apenas se `telemetry.saved_file?.is_lossless === true` ou `source.is_lossless === true` em stream direto — jamais inferido de bitrate), `RÁDIO` (pill `10 px` nos cards de estação), `Colaborativa` (pilha até 3 avatares `20 px` + `"+N"`).

### 2.3 Sistema Único de Movimento (`motion-system.md` + `motionConfig.ts`)
Todas as animações obedecem a `settings.disableAllAnimations`, `settings.animationSpeed` (`--anim-speed-duration`: `180/250/350/500 ms`), `getDrawerAnimationClass`, `settings.soundEnabled` e `@media (prefers-reduced-motion: reduce)`. **Regra rígida:** animar somente `transform` e `opacity`; curvas spring `linear(...)` (fallback `cubic-bezier(.34,1.56,.64,1)`) apenas em `transform`, nunca em `opacity`. Alvo de frame `≤ 16,7 ms` (60 Hz).

| Interação | Assinatura de movimento GPU-only |
|---|---|
| Botões, chips e cards | `.cute-press` em botões/chips, `.cute-icon-btn` em controles de ícone, `.cute-card-lift` em cards com hover fino (`@media (hover: hover)`). Resposta pressionada `< 100 ms`. |
| Capa viva no Now Playing | Tocando: `scale(1.0)` + `shadow-card-elevated`; pausada: contrai elasticamente para `scale(0.94)` com spring. |
| Morph de capa | Card → Álbum/Artista e Dock → Now Playing usam `startViewTransition()` quando suportado e animações ligadas, removendo `view-transition-name` em `.finished.finally(...)`. |
| Confirmações | Curtir: `.heart-pop` + `.cute-halo-pulse` (+ `soundEffects.star`); download concluído: `.bookmark-boing`; badges novos: `.cute-badge-pop`. Apenas em sucesso iniciado pelo usuário (sem som por faixa em lote). |
| Scrubber magnético | Hover/drag engrossa a trilha via `scaleY` e exibe pill flutuante `font-mono` com o tempo exato (`2:14`) via `useRef` + `requestAnimationFrame` (zero re-render React por frame). |
| Abas, cards e espectro | Sublinhado de abas desliza via `translateX/scaleX`; botão Play nos cards entra em `translateY(8px → 0)` + `opacity`; cards de gênero na Busca vazia inclinam a capa `rotate(20deg)` + `.cute-tilt-hop`; visualizador de espectro opcional (`AnalyserNode` em `<canvas>`) no rodapé do Palco Imersivo (desligado em background/reduced motion). |

---

## 3. Arquitetura de Layout, Breakpoints e Ergonomia Desktop ↔ Mobile

### 3.1 Anatomia do Shell 3-Painéis no Desktop
~~~text
┌─────────┬──────────────────────────────────────────────────────────────────────────┐
│ IMAGEX  │ [ < ] [ > ]   [🏠] [ 🔍 O que você quer ouvir?      | 🧭 ]  [🛡️][🔔][🕒][👤] │ ← MusicTopBar (56px)
│ Global  ├───────────────────┬───────────────────────────────────────┬──────────────┤
│ Sidebar │ Sua Biblioteca [+][⤢] │ [Tudo] [Música] [Podcasts] [Humores…] │ Tocando de:  │
│ (256px  │ [Playlists][Álb.] │ ┌────────┐┌────────┐┌────────┐┌────────┐ │ XSCAPE    [×]│
│  ou     │ [🔍]   Recentes ≡ │ │ Atalho ││ Atalho ││ Atalho ││ Atalho │ │ ┌──────────┐ │
│  80px)  │ ───────────────── │ └────────┘└────────┘└────────┘└────────┘ │ │ Capa 1:1 │ │
│         │ 📌 Músicas curt.  │ ┌────────┐┌────────┐┌────────┐┌────────┐ │ └──────────┘ │
│         │ 📌 Seus episódios │ │ Atalho ││ Atalho ││ Atalho ││ Atalho │ │ Título  [✓]  │
│         │ 📁 Pasta Rock     │ └────────┘└────────┘└────────┘└────────┘ │ Sobre artista│
│         │ 🎵 Playlist 1     │                                          │ Créditos     │
│         │ 🎵 Playlist 2     │ (scroll próprio — max-w 1440px interno)  │ A seguir     │
│         │ (scroll próprio)  │                                          │ (scroll próp)│
├─────────┴───────────────────┴───────────────────────────────────────┴──────────────┤
│ [Capa] Título · Artista [♡]   [🔀][⏮][▶][⏭][🔁] 1:50 ━━━━━━●─── 4:06  [ℹ][🎤][☰][🔊][PiP][⛶] │ ← MusicPlayerBar (80px)
└────────────────────────────────────────────────────────────────────────────────────┘
~~~

- **Ordem fixa do Rail de Biblioteca (`MusicLibraryRail` — 3 modos: Expandido `248 px`, Compacto só-capas `72 px`, Oculto):**
  1. Cabeçalho sticky: ícone/botão recolher (`248px ↔ 72px`), título **Sua Biblioteca**, botão `+` (menu: *Nova playlist · Nova pasta · Importar por link*).
  2. Chips horizontais roláveis: `Playlists · Álbuns · Artistas · Podcasts · Baixados` (ocultos no modo `72 px`).
  3. Linha de utilitários: busca interna expansível (`🔍` / `Ctrl+Shift+B`) + ordenação (`Recentes / A–Z / Criador`) + link rápido `Preferências` no rodapé discreto do rail.
  4. Lista rolável completa (sem teto artificial de 5 playlists!): `Músicas curtidas` (fixada), `Seus episódios` (se houver), até **4 Pins** do usuário, **Pastas expansíveis** e todas as playlists/álbuns/artistas salvos (virtualizados acima de 80 itens). No modo `72 px`, exibe apenas capas `48×48` com tooltip nativo e indicador de tocando agora.

### 3.2 Matriz Definitiva de Breakpoints (`@container music-shell`)
O wrapper do módulo mede sua **largura útil real (`W_mod`)** após a Sidebar global do IMAGEX.  
**Regra-chave de Auto-Compactação:** quando `1080 px ≤ W_mod < 1260 px` (ex.: laptop `1440 px` ou `1249 px` com a Sidebar global aberta em `256 px`), abrir o Painel Direito (`288 px`) **auto-compacta o Rail de Biblioteca de `248 px` para `72 px`**, preservando `~780 px` livres no canvas central sem esmagar a interface e sem obrigar o usuário a fechar a Sidebar global!

| Viewport | Sidebar Global | `W_mod` útil | Modo do Shell | Rail de Biblioteca | Canvas Central | Painel Direito (`Tocando Agora`) | Dock / Nav |
|---|---|---|---|---|---|---|---|
| **1440×900** | Recolhida (`80px`) | **1360 px** | **3 Painéis Plenos** | `248 px` (toggle p/ `72px`) | **`792 px`** (4 cols Quick Access, 5–6 cards) | **`288 px`** inline (sticky, scroll próprio) | Dock `80 px` completo |
| **1440×900** | Aberta (`256px`) | **1184 px** | **3 Painéis Inteligentes** | `248 px` (auto-compacta p/ `72px` se Painel Dir. abrir) | **`896 px`** (2 painéis) / **`792 px`** (3 painéis) | **`288 px`** inline via auto-compactação do Rail | Dock `80 px` completo |
| **1249×800** | Recolhida (`80px`) | **1169 px** | **3 Painéis Inteligentes** | `240 px` (auto-compacta p/ `72px` se Painel Dir. abrir) | **`889 px`** / **`777 px`** | **`288 px`** inline via auto-compactação do Rail | Dock `80 px` completo |
| **1249×800** | Aberta (`256px`) | **993 px** | **2 Painéis + Drawer Dir.** | `224 px` (recolhível p/ `72px`) | **`737 px`** | **Overlay Drawer** direito `300 px` (fecha ao redimensionar) | Dock `80 px` (volume compacto) |
| **1024×768** | Recolhida (`80px`) | **944 px** | **2 Painéis Compactos** | `72 px` por padrão (expande como drawer `260px`) | **`840 px`** | **Overlay Drawer** `300 px` ou `MusicNowPlaying` | Dock `72 px` |
| **1024×768** | Aberta (`256px`) | **768 px** | **Intermediário** | Faixa horizontal sticky (`Início · Explorar · Biblioteca · +`) | **`720 px`** (padding `24px`) | Abre `MusicNowPlaying` (nunca auto-abre no resize) | Dock `72 px` (volume popover) |
| **768×1024** | Aberta (`256px`) | **512 px** | **Compacto** | Oculto → **Bottom Nav `56px`** | **`480 px`** (padding `16px`, 2 cols Quick Access) | `MusicNowPlaying` `100dvh` Sheet | Mini-player `60px` + Bottom Nav |
| **768×1024** | Recolhida (`80px`) | **688 px** | **Intermediário** | Faixa horizontal sticky | **`640 px`** | `MusicNowPlaying` | Dock `72 px` |
| **390×844** *(iPhone)* | Mobile Drawer (`0px`) | **390 px** | **Mobile PWA** | **Bottom Nav `56px + safe-area`** (`Início · Explorar · Buscar · Biblioteca`) | **`358 px`** (padding `16px`, Quick Access `2×4`) | `MusicNowPlaying` `100dvh` Sheet | Mini-player `60px` flutuante + Bottom Nav |
| **320×568** | Mobile Drawer (`0px`) | **320 px** | **Mobile Ultra-Compacto** | Bottom Nav `56px + safe-area` (rótulos `10px`) | **`296 px`** (padding `12px`, Quick Access `1×6`) | `MusicNowPlaying` `100dvh` Sheet | Mini-player `60px` (capa, título, Play) |

### 3.3 Ergonomia Mobile-First (`< 640 px`), PWA (iOS/Android) e Paisagem Curta
**Filosofia Mobile-First em árvore React única:** `music-hub.css` define o layout mobile (`< 640 px`) como base CSS sem media query e escala progressivamente via `@container music-shell (min-width: ...)` até o shell Desktop 3-painéis (`§3.1–§3.2`), sem duplicar árvores de componentes.

- **Bottom Stack, Safe Areas e `<meta name="theme-color">` (`useMobileViewport.ts`):**
  - `Mini-player` flutuante (`60 px`, `mx-2 mb-1.5 rounded-xl`, tingido sutilmente pela capa, barra `2 px` na base, capa `44 px` + título/artista + **`[♡ 44px]`** + **`[▶/⏸ 44px]`** em `≥ 360 px`; em `320–359 px` mantém apenas capa `40 px` + título/artista + Play/Pause; swipe horizontal troca faixa, swipe up expande) diretamente acima da **Barra Inferior de 4 abas** (`56 px + env(safe-area-inset-bottom)`: `Início · Explorar · Buscar · Biblioteca`).
  - **Sincronia de `<meta name="theme-color">`:** segue a cor base dos 5 temas (`#0b0f19`, `#000000`, `#f8fafc`, `#080614`, `#0c0a13`) e mescla a cor atmosférica `--music-atmo-center` (28% escuro / 12% claro) enquanto `MusicNowPlaying` ou o topo de um `MusicHero` (`scrollTop < 48 px`) estiver visível; reverte imediatamente ao rolar, sair ou ativar **Safe Mode**.
  - **Teclado virtual (`window.visualViewport`):** publica `data-keyboard-open="true"` e `--music-kb-offset`. Quando o teclado abre, oculta `MusicMobileNav` (`--music-nav-height: 0px`), oculta temporariamente o Mini-player (sem parar o som) e limita `MusicBottomSheet` com input a `calc(100dvh - var(--music-kb-offset) - 24px)`.
  - **Proteção de gestos do SO:** qualquer gesto horizontal (carrosséis, `MusicTrackSwipeRow`, swipe de capa) ignora toques iniciados em `touchStartX < 24 px` da borda esquerda para preservar o *Swipe Back* nativo do iOS Safari.
  - **Pilha do botão Voltar do Android (`popstate`):** fecha na ordem: `MusicBottomSheet` pesado (`dialog=*`) / `MusicNowPlaying` Estado 2 → Estado 1 → Fechado → Busca Estágio 2 → Estágio 1 → Sub-tela → Aba pai → `home` → view anterior do IMAGEX.
- **Mobile Paisagem (`@media (orientation: landscape) and (max-height: 480px)`, ex.: `844×390` e `667×375`):**
  - `MusicMobileHeader` compacta para `44 px`; a Bottom Nav transforma-se automaticamente em **Rail vertical esquerdo de `56 px + env(safe-area-inset-left)`** (ícones `20 px` + indicador `3 px`); Mini-player reduz para `48 px`; `MusicNowPlaying` adota layout **Split 50/50** (capa `42%` à esquerda + controles/abas `58%` à direita).
- **Telas Estreitas (`320–359 px`):** padding lateral `12 px` (`W_útil = 296 px`), Atalhos Rápidos na Home em `1×6`, rótulos da Bottom Nav em `10 px`, zero overflow horizontal.
- **Alvos e `z-index` local:** alvos de toque/foco `≥ 44×44 px` (scrubber mobile envolve trilha `4 px` em hit-area `44 px`). Empilhamento: conteúdo `0`, header sticky `10`, nav/dock `20`, batch bar `25`, overlay drawer `30`, menu/popover `40` (Portal); `AppDialog` / `MusicBottomSheet` / Now Playing / Palco Imersivo / Modo Direção no top-layer nativo (`showModal()`). No desktop, `MusicOfflineQueueDrawer` (`400 px`) sobrepõe ou recolhe `MusicContextPanel` (`288 px`) sem comprimir o centro abaixo de `600 px`, e redimensionar abaixo de `1080 px` apenas colapsa o Painel Direito (nunca abre `MusicNowPlaying` sozinho).

### 3.4 Blueprint Mobile-First por Tela Chave (Zona do Polegar)
1. **Home Mobile:** header enxuto (`[IGX Música]` · `[🛡️][🔔][👤]`, sem busca fixa no topo) → chips snap → grade **`2×4`** (`h-[52px]`, capa `52×52` flush-left; `1×6` em `320 px`) → **Quick Picks em carrossel `85vw` (`scroll-snap-type: x mandatory`) com 4 faixas empilhadas por página e `~15%` de *peek* lateral** (zero setas `< >` no touch) → Estação Pessoal (`Play 48 px` à direita) → carrosséis snap `144 px` (`132 px` em `320 px`) → Cards Editoriais `3:4` (`min(74vw, 260px)`).
2. **Now Playing Mobile (2 Estados Retrato + Split Paisagem):**
   - **Estado 1 (Expandido):** top bar `[⌄] [Tocando de: XSCAPE] [⋯]` → capa `min(82vw, 38dvh, 340px)` com *peek* lateral `6%` no swipe e `scale 1.0 ↔ 0.94` → título com **marquee GPU suave apenas quando overflowar** (`mask-image` lateral, pausa `2,5 s`, truncado em 2 linhas sob reduced motion) + `[♡ 44px]` → scrubber `4 px`/`44 px` (toque no tempo direito alterna duração total ↔ restante) → transporte na zona do polegar (`Play/Pause 64 px`) → barra rápida (`Connect · EQ · Timer · Drive · Share`; em podcasts/audiolivros troca `EQ` por **`Velocidade (1×)`** de 1 toque) → **barra inferior fixa de 3 abas (`A SEGUIR · LETRA · RELACIONADOS`, `48 px + safe-area`)**.
   - **Estado 2 (Aba puxada para cima — padrão YouTube Music Mobile):** capa encolhe suavemente para um **Mini-Header fixo de `64 px`** (`[Capa 44px] [Título + Artista] [Play/Pause]` + barra `2 px`), liberando `85%` da altura para rolar Fila / Letra / Relacionados (que inclui **Sobre o artista** + **Créditos**).
3. **Busca Mobile em 3 Estágios:**
   - **Estágio 1 (Descoberta — sem abrir teclado à força!):** header `Buscar` + botão-gatilho estilizado como campo (`48 px`) + pill `Importar link` + **Buscas recentes** (6 visíveis) + grade **2 colunas** de Gêneros/Humores (`h-[88px]`, capa inclinada `rotate(20deg)`).
   - **Estágio 2 (Digitação Focada ao tocar no campo):** `[← 44px] [input 16px autoFocus] [× 44px]`, Bottom Nav oculta, lista de **Sugestões instantâneas 100% locais** (com botão `↖` para completar termo).
   - **Estágio 3 (Resultados):** campo compacto + 7 chips sticky roláveis; **primeiro scroll vertical `> 16 px` chama `input.blur()`** fechando o teclado e restaurando a Bottom Nav mantendo os resultados.
4. **Biblioteca Mobile:** header `[IGX] Sua Biblioteca [🔍] [+] [Avatar]` → chips roláveis + sub-chips de origem → barra `[↕ Recentes]` + alternador **Lista ↔ Grade 2 colunas** → `Músicas curtidas`, até 4 Pins, Pastas (acordeão em lista / card mosaico 2×2 em grade) e seleção em lote.
5. **Álbum / Playlist / Artista Mobile:** gradiente atmosférico edge-to-edge desde `top: 0` (atrás da status bar) → capa `192 px` (`160 px` em `320 px`) contraindo via `--hero-progress` (`rAF` GPU-only, sem scale em reduced motion) até virar **Sticky Header `56 px + safe-area`** (`[←] [Título] [Play 36px]`) → barra de ações para polegar direito (`[+/✓][↓][⋯]` à esquerda · `[Shuffle][Play 52px]` à direita) → linhas `64–72 px` (`measureElement`) com `MusicTrackSwipeRow`.

### 3.5 Primitivo Único `MusicBottomSheet` e Matriz de Continuidade Adaptativa (`320 px → 1440 px+`)
**`MusicBottomSheet.tsx`** renderiza o mesmo `children` como **Bottom Sheet arrastável no top-layer** no mobile (`< 768 px` ou `(pointer: coarse) and (max-width: 959px)` — alça `36×4 px` em zona `44 px`, `touch-action: none`, snap points `['auto']` ou `[0.5, 0.85]`, drag `60 fps` via `--sheet-drag-y` em `useRef + rAF`, fecha se `velocityY > 0.65 px/ms` ou `dragY > 35%`, `overscroll-behavior-y: contain` sem *pull-to-refresh*, transição de saída discreta `canTransitionDisplay` / `[data-closing]` + `containsInput` para teclado) e como **`AppDialog` centralizado** ou **`Popover` ancorado** no desktop (`desktopPresentation: 'dialog' | 'popover'`).

| Bloco | `320–359 px` | `360–479 px` *(iPhone/Android)* | `480–844 px` Paisagem *(`max-h: 480px`)* | `568–767 px` *(Dobrável)* | `768–959 px` *(Tablet)* | `960–1440 px+` *(Desktop §3.2)* |
|---|---|---|---|---|---|---|
| **Nav** | Bottom Nav `56px` (`10px`) | Bottom Nav `56px` (4 abas) | **Rail esq. `56px`** (ícones) | Bottom Nav `56px` | Faixa sticky ou Rail `72px` | **3 Painéis** (`248/72px` + Centro + Dir. `288px`) |
| **Atalhos Home** | `1×6` (`h-14`) | **`2×4`** (`h-[52px]` flush) | `2×4` (`h-[52px]`) | `2×4` (`h-[56px]`) | `3×2` / `4×2` | **`4×2`** (8 cards + hover-tint) |
| **Quick Picks** | Snap `88vw` × 4 | Snap **`85vw`** × 4 (peek `15%`) | Snap `48%` × 3 | `2 cols × 4` | `2 cols × 4` + `< >` | **`3 cols × 4`** + `Tocar tudo` |
| **Hero Álbum** | Empilhado `160px` → sticky | Empilhado **`192px`** → sticky | **Horizontal `120px`** | Empilhado `200px` | Horizontal `192px` | **Horizontal Full-Width `232px`** |
| **Biblioteca** | Lista / Grade `2 cols` | Lista / **Grade `2 cols`** | Lista / Grade `3 cols` | Lista / Grade `3 cols` | Lista / Grade `4 cols` | Lista / Grade `4–6 cols` + Rail |
| **Player / Now Playing** | Mini `60px` · Sheet `100dvh` | Mini **`60px`** · Sheet 2 Estados | Mini **`48px`** · **Split 50/50** | Mini `60px` · Sheet `540px` | Dock `72px` · Dialog `720px` | Dock **`80px`** · Dialog **`1040px`** + Painel Dir. |
| **Menus / Modais** | `MusicBottomSheet` | `MusicBottomSheet` | `MusicBottomSheet` (`max-w 560`) | `MusicBottomSheet` | `AppDialog` / `Popover` | `AppDialog` / `Popover` (§7.3) |

---

## 4. Arquitetura de Estado, Motor de Áudio, Persistência (IDB) e Contratos

### 4.1 Stores Isoladas e Compatibilidade com Testes Existentes (Zero Compartilhamento com Vídeo/Timeline)
1. **`useMusicStore` (existente — Dona da Biblioteca & Sincronização Reativa Global):**
   - **Preservar 100% dos campos e assinaturas existentes** (sem quebrar `scripts/test_music_*_unit.cjs`): `hydrated`, `hydrating`, `hydrationError`, `storageQuota`, `recordings`, `releases`, **`likedTracks: Record<string, LikedTrackRecord>`** *(manter exatamente esse nome — NÃO renomear para `likedIds`)*, `playlists`, `offlineIndex`, `offlineJobs`.
   - Acrescentar coleções v2–v5: `listeningHistory`, `savedAlbums`, `savedArtists`, `playlistFolders`, `pinnedItems`, `recentSearches`, `importLinks`, `podcastShows/Episodes/Subscriptions/Progress`, `audiobooks/Bookmarks`, `presavedReleases`, `collaborationMeta` + `resetSensitiveRamState()`.
   - Durante **U1–U3**, `useMusicStore.playRecording/setPlaying/playNext/playPrevious` continuam operacionais; a partir de **U4**, passam a **delegar** para `useMusicPlayerStore` e um subscriber único espelha `currentRecordingId`, `isPlaying`, `playbackSource`, `activeTelemetry` e `queue` de volta para leitura legada.
2. **`useMusicPlayerStore` (U4+ — Dona do Transporte, Fila em 3 Camadas & Áudio Avançado):**
   - **Fila em 3 camadas + Origem clicável:**
     - `contextSource`: `{ kind: 'album'|'playlist'|'artist'|'liked'|'search'|'radio'|'offline'|'mix'|'podcast'|'audiobook', id, title, ref }` — exibido no Painel Direito e no topo do Now Playing como link direto para voltar à origem.
     - **Camada 1 — `userQueue` (“Próximas na fila”):** itens de `Tocar a seguir` (`unshift`) e `Adicionar à fila` (`push`). Têm prioridade absoluta, **não são embaralhados** pelo Shuffle e têm botão próprio `Limpar fila` preservando o contexto.
     - **Camada 2 — `contextQueue` (“Próximas de: [Origem]”):** restante da coleção de origem; `shuffle` embaralha apenas esta camada e desligar recupera a ordem base com edições preservadas.
     - **Camada 3 — `autoplayQueue` (“Adicionadas pelo Autoplay”):** preenchida pelo motor R1 somente se `autoplayEnabled === true` (padrão `false` inicialmente, toggleável direto na fila e em Preferências) quando Camadas 1+2 tiverem `≤ 2` faixas restantes.
   - Duplicatas possuem `entry_id` único; `repeat` alterna `off → all → one` (`one` apenas no fim natural); `Anterior` reinicia se `> 3 s`, senão volta no `sessionHistory`.
   - Progresso de alta frequência (`currentTime`) fica no `HTMLMediaElement` + refs/seletores estreitos (zero re-render global por segundo). Blobs, URLs de objeto, credenciais e `AudioContext` **nunca** vão para Zustand persistido.
   - **Retomada após fechamento/suspensão do iOS/navegador (`last_player_session`):** fora de Sessão Privada e fora de Safe Mode, persistir snapshot leve em chave dedicada no IDB (`last_player_session`: `contextSource`, `currentEntry`, `positionSec`, `userQueue`, `contextQueue` até 200 itens, `shuffle`, `repeat`, salvo em `pause`, troca de faixa e checkpoint `15 s`). Ao reabrir o app, reidratar **sempre pausado** (`status: 'paused'`), pronto para continuar em 1 toque (nunca autoplay; nunca lido enquanto Safe Mode estiver locked).
3. **`useMusicPreferencesStore` (U1 base / U5–U6 completo — Dona das Preferências do Aparelho):**
   - Persiste exclusivamente em **`localStorage`** na chave versionada **`imagex_music_preferences_v1`** (via Zustand `persist` com wrapper `try/catch` para Safari Private; zero tokens, blobs, buscas, histórico ou títulos de fila).
   - `useMusicStore.preferredQuality` e `setPreferredQuality(q)` operam como espelho bidirecional com `useMusicPreferencesStore`. `privateSessionUntil` volta a `null` no Safe Mode teardown.

### 4.2 Ciclo de Vida Real de Streaming, Resiliência e Dual-Deck Web Audio
- **Resiliência de streaming (`musicPlaybackResilience.ts`):**
  1. **Pré-resolução `T−15 s`:** mesmo com Crossfade/Gapless desligados, o motor pré-resolve `MediaAccess` (ou valida blob IDB) da próxima faixa `15 s` antes do fim da atual, eliminando pausas de 2–3 s entre faixas remotas.
  2. **Refresh silencioso de URL expirada:** ao receber `MEDIA_ERR_NETWORK`, `MEDIA_ERR_SRC_NOT_SUPPORTED` ou HTTP `403`/`410` em stream remoto (comum após pausa longa ou troca Wi-Fi ↔ 4G), executa **1 re-resolução silenciosa** via `GET /catalog/v1/{p}/songs/{id}/actions` (backoff `500 ms`), restaura exatamente `currentTime` + `isPlaying` para a mesma geração e só transita para `error` se o refresh falhar.
  3. **Debounce de buffering + Stall Watchdog:** não piscar spinner em buffering `< 300 ms`; se `waiting`/`stalled` persistir `> 10 s`, mostrar aviso não-bloqueante `"Conexão lenta · tentando reconectar"` com botões `Tentar novamente`, `Tocar cópia offline` (se houver blob íntegro) e `Pular`.
  4. **Interrupções de SO:** respeitar `pause` nativo (fone Bluetooth desconectado, chamada telefônica) sem brigar pelo foco nem dar autoplay ao reconectar.
- **Motor Dual-Deck & Grafo Web Audio (`musicAudioGraph.ts` + `musicCrossfadeEngine.ts`):**
  - **Saída nativa por padrão:** enquanto EQ, crossfade (`0 s`), normalização, mono e balanço estiverem desligados/neutros, usa saída HTML nativa direta (economia de bateria e máxima estabilidade em tela bloqueada no iOS).
  - **Grafo conectado sob gesto do usuário (1 único `AudioContext`, 2 decks internos sob 1 única sessão MediaSession/foco):**
~~~text
Deck A (<audio> A) ──► Source A ──► DeckGain A ──┐
                                                 ├──► Preamp ──► 5× BiquadFilter (EQ) ──► LoudnessGain ──► Limiter (-1dB) ──► Mono/Balance ──► [AnalyserNode?] ──► destination
Deck B (<audio> B) ──► Source B ──► DeckGain B ──┘
~~~
  - **Crossfade (`0` a `8 s`, passo `0,5 s`, padrão `0 s`):** pré-carrega Deck B em `remaining <= crossfade + 1,5 s`; ao cruzar (exigindo `HAVE_FUTURE_DATA`), aplica curva **equal-power** (`cos`/`sin` via `setValueCurveAtTime`) e **promove `current_entry_id`, atmosfera e MediaSession no início do cruzamento** (para Pause/Seek/Like atuarem na faixa entrante). Se Deck B falhar durante o fade, aborta rampa e avança limpo sem silêncio morto.
  - **Inibição automática do Crossfade:** podcasts, audiolivros, faixas `< 30 s` ou sem duração, `repeat === 'one'`, controle remoto em outro aparelho, clique manual em Próxima (usa micro-fade anti-clique `60 ms`) ou plataforma onde Web Audio degrade background (fallback automático para saída nativa com aviso honesto em Preferências).
  - **Gapless:** ativo por padrão quando `crossfade === 0`; pré-carrega Deck B aos `T−10 s` e engata o início da faixa seguinte no fim natural sem lacuna de buffering.
  - **Normalização LUFS + Limiter:** `Desligado / Silencioso (-18 LUFS) / Normal (-14 LUFS) / Alto (-11 LUFS)` consumindo `integrated_lufs` real (extensão aditiva de `AudioTelemetry` em U6), ganho clamped em `[-12, +6 dB]` + `DynamicsCompressorNode` (`threshold -1 dB, ratio 20`) contra clipping. Sem medição `integrated_lufs` → ganho `0 dB` e aviso na telemetria (“Sem medição de loudness para esta faixa”).
  - **Equalizador 5 bandas + Curva SVG real:** `60 Hz` lowshelf, `230 Hz / 910 Hz / 3,6 kHz` peaking (`Q=1`), `14 kHz` highshelf (`-12` a `+12 dB`, passo `1 dB`, suavização `20 ms`). Curva SVG (`320×120` responsivo, 64 amostras log `20 Hz–20 kHz` via `BiquadFilterNode.getFrequencyResponse()`) com nós arrastáveis sincronizados aos sliders a 60 fps. **7 presets canônicos:** `Plano [0,0,0,0,0]`, `Graves [+5,+3,0,0,+1]`, `Voz/Podcast [-2,-1,+4,+3,+1]`, `Acústico [+2,+1,+1,+3,+2]`, `Eletrônica [+5,+2,-1,+2,+4]`, `Rock [+4,+2,-1,+3,+4]`, `Noite [+3,+1,0,-2,-3]` + até **10 presets personalizados** (U6). Mono soma `(L+R)*0.707` (`−3 dB`); Balanço `-100%..+100%` com detent em `0%`.
  - **Velocidade & Sleep Timer:** Música `0,5×–2,0×` (padrão `1×`, `preservesPitch = true`); Podcasts/Audiolivros presets rápidos `[0.75, 1, 1.25, 1.5, 1.75, 2, 2.5]` + ajuste fino `0,05×`, memorizado por programa/livro. **Sleep Timer unificado:** `Desligado · 5 · 15 · 30 · 45 · 60 min · Fim da faixa / episódio / capítulo`, chip regressivo `font-mono`, opção `+5 min`/`Cancelar`, fade-out suave de `3 s` ao pausar.

### 4.3 Exclusividade de Vídeo, MediaSession, Safe Mode e Offline Shell
- **Exclusividade de áudio (sem editar o player de vídeo):** coordenador no shell escuta em captura `play/playing/volumechange` de `HTMLMediaElement` no `document` e em janelas de Document PiP. Iniciar música pausa vídeo audível (mantendo PiP/posição); iniciar vídeo audível ou desmutar preview pausa ambos os decks musicais e cede sessão. Preview mudo da Timeline não interrompe música; fechar vídeo não dá autoplay musical.
- **MediaSession única (`musicPlaybackSession.ts`):** consome a pilha pública de `video-player/engine/useMediaSession.ts` com `id="music"` (sem editar o módulo nem manter setters diretos antigos). Metadados com artista, featuring, edição, capa validada (`data:` URL offline para iOS) e handlers completos (`play, pause, seekto`). **Regra crítica iOS Lockscreen:** para `kind === 'song'`, registrar `previoustrack`/`nexttrack`; para `kind === 'episode' | 'chapter'` (podcasts/audiolivros), registrar **`seekbackward`/`seekforward` (`−15s / +30s`) e omitir `previoustrack`/`nexttrack`** (impedindo o iOS de esconder os botões de salto de tempo na tela bloqueada).
- **Safe Mode (`runSafeModeTeardown`):** liga lock e incrementa geração antes do primeiro `await`; silencia/descarrega Deck A e Deck B, cancela curvas e timers, desconecta grafo Web Audio, libera MediaSession/lockscreen, fecha Pop-out PiP, encerra SSE de `IMAGEX Connect` e `Jam`, revoga `blob:` URLs, aborta fetches/downloads, limpa caches transitórios e estado em RAM, remove query musical do hash. Nunca purga downloads deliberados no IDB; bloqueia leitura enquanto locked; ao desbloquear, reidrata sem autoplay.
- **Boot Offline-Only:** preserva `shouldEnterOfflineMusicOnlyShell`, distinção entre *bloqueio confirmado* (persiste marcador de lock) vs. *servidor inalcançável*, Service Worker com bypass de `/api/*` e `Range`, `ArrayBuffer` no IDB, leitura de blobs legados e merge atômico de `putRelease`.

### 4.4 Evolução Unificada do IndexedDB (`imagex_music_offline_v1`) e Extensões sobre o Plano 2

**Regra crítica de nome de banco:** manter **exatamente** `MUSIC_OFFLINE_DB_NAME = 'imagex_music_offline_v1'` (já existente em `musicOfflineDb.ts`) em todas as versões `v1 → v5`, evoluindo apenas `MUSIC_OFFLINE_DB_VERSION` (`1 → 2 → 3 → 4 → 5`) com `if (oldVersion < N)` e guarda `if (!db.objectStoreNames.contains(...))` — jamais perder downloads v1!

| Versão IDB | Marco | Object Stores, `keyPath` e Índices exatos | Safe Mode | Cache vs. Biblioteca |
|---|---|---|---|---|
| **v1** *(atual)* | Plano 1 | `recordings` (`recording_id`; `by_artist` multiEntry, `by_isrc`), `releases` (`release_id`; `by_album_artist`, `by_status`), `liked_tracks` (`recording_id`; `by_liked_at`), `user_playlists` (`playlist_id`; `by_updated_at`), `offline_index` (`recording_id`; `by_release_id`, `by_saved_at`), `audio_blobs` (`blob_key`), `cover_blobs` (`cover_key`) | Oculto (nunca purgado) | Biblioteca permanente |
| **v2** | C4 / U3 | `listening_history` (`entity_key`, cap 100 retomada; `by_last_played_at`, `by_completed`), `listening_events` (`event_id`, log R1/Perfil/Recap cap 1.000/90d; `by_occurred_at`, `by_entity`), `last_player_session` (`session_key='active'`, retomada pausada após suspensão iOS/navegador), `saved_albums` (`album_key`; `by_saved_at`), `saved_artists` (`artist_key`; `by_followed_at`), `playlist_folders` (`folder_id`; `by_position`), `pinned_items` (`pin_key`, máx. 4; `by_position`), `recent_searches` (`query_norm`, máx. 12; `by_searched_at`), `import_links` (`import_id`; `by_playlist_id`, `by_updated_at`), `entity_aliases` (`ref_key`; `by_local_id`), `recommendation_feedback` (`entity_key`; `by_updated_at`) | Oculto (sessão privada não grava em `listening_*` nem `last_player_session`) | Biblioteca permanente (`recent_searches` limpável pelo usuário) |
| **v3** | F3 / U4 | `podcast_shows` (`show_key`; `by_title`), `podcast_episodes` (`episode_key`; `by_show_key`, `by_published_at`), `podcast_subscriptions` (`show_key`; `by_subscribed_at`), `podcast_progress` (`episode_key`; `by_updated_at`) | Oculto | Biblioteca permanente |
| **v4** | U7 | `lyrics_cache` (`lyrics_key`; `by_cached_at`, `by_origin`), `audiobooks` (`audiobook_id`; `by_updated_at`), `audiobook_bookmarks` (`bookmark_id`; `by_audiobook_id`, `by_created_at`), `presaved_releases` (`presave_key`; `by_release_date`) | Oculto | `lyrics_cache` (`origin='stream_cache'`) = Cache; restante = Biblioteca |
| **v5** | U9 | `collaboration_meta` (`playlist_id`; `by_updated_at`); campos opcionais em `user_playlists` (`folder_id`, `custom_cover_blob_key`, `entries[].added_by_id/name`) lidos com defaults sem reescrever v1 | Oculto e somente leitura | Biblioteca sincronizada |
| *(separado)* | C4 / U2 | **`imagex_music_catalog_cache_v1`** (v1): store `snapshots` (`cache_key`; `by_cached_at`, máx. 20 primeiras páginas / 2 MiB / 24 h; sem buscas, rádio ou credenciais) | **Purgado no teardown (`clear()`)** | Limpável em 1 clique (“Limpar cache de descoberta”) |

**Fronteira limpa com o Plano 2 (o que é Contrato v1 vs. API aditiva posterior):**
- **No Contrato v1 do Plano 2 (`C1–C5`):** `Song.explicit`, `Album.explicit`, `Shelf.eyebrow/has_more`, `GET /{p}/collections/{id}` (“Mostrar tudo”) e `AlbumDetail.alternate_editions` (`[]` default). Sugestões instantâneas na Busca são **100% locais** (sem endpoint remoto por tecla). Créditos extras (`isrc`, compositores, bio) exibem-se somente quando presentes nas tags locais ou retornados pela fonte.
- **Extensões aditivas fora de `C1–C5`:**
  - **U6:** `AudioTelemetry.integrated_lufs` / `true_peak_db` (backend `ffprobe`/`ebur128`, `null` quando não medido).
  - **U7:** `/api/music/tracks/{id}/lyrics` retorna `{ mode: 'synced'|'plain'|'unavailable', lines?: {start_ms, end_ms, text}[], plain_text?: string, source_label: string|null }` (e `/catalog/v1/{p}/songs/{id}/lyrics` opcional); audiolivros iniciam 100% locais (`.m4b`/pastas), sem alterar `Kind`/`Op` do Plano 2 v1; `availability_reason: 'available'|'unreleased'|'unavailable'` em pré-save.
  - **U8 (`IMAGEX Connect` LAN):** `/api/music/devices/{register,heartbeat,events}` e `/{target}/handoff|command`. **Autenticação SSE:** usa o mesmo cookie HTTPS LAN de pareamento (ou `fetch` streaming com header), evitando limitação de `EventSource`. Payload de `handoff` limita `queue_entries` a janela de até `200` itens ao redor de `current_index`.
  - **U9 (Colaboração & Jam LAN):** `/api/music/playlists/{id}/collaboration/{invites,members,activity,mutate}` (com `expected_revision` → `409 Conflict`, revogação → `403 collaboration_revoked`) e `/api/music/jam/{sessions,join,events,queue,control}`.

---

## 5. Especificação Definitiva Tela por Tela (Fonte Única — Desktop + Mobile)

### 5.1 Início (`screen=home` — Capturas 1, 7, 8 e 10)
1. **Faixa de Chips de Contexto:** `Tudo · Música · Podcasts` (+ até 5 humores reais do catálogo: *Treino, Trânsito, Energia, Relax, Foco, Festa...*; mais em Explorar). Filtrar altera apenas descoberta, mantendo a biblioteca intacta. Seleção `Podcasts` exibe episódios em andamento, programas seguidos e descoberta falada.
2. **Grade de Atalhos Rápidos (`4 cols × 2 linhas` = 8 cards no desktop; `2×4` em `≥360 px`; `1×6` em `320 px`):** cards horizontais `56 px` de altura, capa `56×56` **flush-left (sem padding)**, título bold até 2 linhas, botão Play `40 px` revelando no hover/foco (visível em touch) e **hover-tint atmosférico** suave no topo da Home. **Em primeira visita fria (zero histórico/biblioteca):** exibir 1 card descartável **“Comece em 10 segundos”** com chips dos 12 gêneros canônicos (alimenta a semente inicial de R1) + 2 atalhos diretos (`Importar playlist por link` e, no desktop host, `Adicionar pasta local`).
3. **Grade “Mixes de músicas / Quick Picks” (`MusicQuickPicksGrid` — Captura 1):** `3 cols × 4 linhas` (12 faixas no desktop, `2×4` intermediário, páginas deslizáveis de 4 faixas no mobile), capa `48×48`, título, badge `E`/`Offline`, `Artista · Álbum` (nunca contagem falsa de streams), botão **`Tocar tudo`** + setas `< >`.
4. **Cartão “Estação Pessoal / Mix Contínuo”:** 1 toque inicia fila personalizada pelo motor R1 com seletor rápido de humor (*Descoberta · Foco · Relax · Treino · Festa · Replay*) usando apenas faixas elegíveis (offline-only sem rede).
5. **Prateleiras ordenadas (cada uma com eyebrow opcional, H2, `Mostrar tudo` → `screen=collection` e setas `< >` no desktop):**
   - **Da sua biblioteca / Suas playlists** (mosaicos 2×2 ou capa customizada, `autor · N itens`);
   - **Pré-salve os próximos lançamentos** *(exibida apenas quando houver lançamentos futuros confirmados)*;
   - **Feito para [Nome]** (`Descobertas da Semana`, `Daily Mix 01..06` por cluster R1, `Radar de Novidades` de artistas seguidos);
   - **Recentes** (mistura playlists, `Músicas curtidas`, álbuns e estações tocadas recentemente);
   - **Suas músicas estão com saudade** *(gerada localmente a partir de curtidas/favoritas sem escuta há `> 30 dias`, exibida apenas com `≥ 4` faixas elegíveis)*;
   - **Estações recomendadas** (cards variante `kind="radio"`: faixa superior cromática + pill `RÁDIO` + retrato circular da semente + `"Com [Artista A], [Artista B] e mais"`);
   - **Descoberta contextual (máx. 1 seção de Cards Editoriais Altos `MusicEditorialPickCard` — Captura 7):** grade `4 cols` (desktop) / `2 cols` (intermediário) / carrossel `240 px` (mobile), `aspect-[3/4]` (máx. `320 px` altura), eyebrow externo com motivo real do motor R1 (`"Para fãs de..."`, `"Com base no que você ouviu"`), mini-capa `44 px` + título + tipo no topo sobre scrim AA, e barra inferior com **`Ouvir prévia`** (toca amostra rápida em deck temporário sem destruir a fila principal, pausando/retomando limpo), `⋯` (`Por que aparece?` / `Mostrar menos` + `Desfazer`), `+` (salvar) e `▶` (Play). **Fundo vivo no hover/navegação:** como loops proprietários do Spotify Canvas não existem em catálogos públicos anônimos, o card suporta dois modos honestos: (a) `<video muted loop playsInline preload="metadata">` no hover fino quando houver loop/clip local autorizado; (b) padrão para todas as playlists/estações — **navegação interna com seta `>`** pelas capas reais das faixas da playlist + movimento sutil GPU-only (*Ken Burns* `scale(1.0 → 1.06)` + crossfade de `opacity` no hover, desligado em `disableAllAnimations` / `prefers-reduced-motion`), tocando a prévia exata da faixa exibida ao clicar em `Ouvir prévia`. Preview visual mudo no hover **jamais** interrompe a música em reprodução.
- **Regra de cards de carrossel:** `168/152/136 px` por breakpoint; clique no card abre detalhe; Play é botão irmão (nunca aninhado); passo das setas = largura visível menos 1 card; skeletons preservam altura exata sem salto.

### 5.2 Explorar (`screen=explore`) e Humores (`screen=mood` — Capturas de Seções + Explorar)
- **Seção “Navegar por todas as seções” (`MusicCategoryCardGrid` — visual rico com imagem real em cada card):**
  - Grade responsiva (`4 cols` desktop grande / `3 cols` médio / `2 cols` mobile, `gap-3`, altura `112–128 px` desktop e `92–104 px` mobile, `rounded-xl overflow-hidden`).
  - Cada categoria/seção (**Música, Podcasts, Audiolivros *(quando houver)*, Feito para você, Lançamentos, Paradas, Energia, Treino, Foco, Relax, Hip-hop, Rock, Pop, Eletrônica, Indie, Jazz, MPB & Brasil, Anos 80/90, Para dormir...**) é um **card vibrante colorido** com título em bold branco no canto superior esquerdo (garantindo contraste AA `≥ 4,5:1`) e **capa quadrada real inclinada (`rotate(22deg)`, `shadow-card-elevated`)** ancorada no canto inferior direito com leve `.cute-tilt-hop` no hover fino.
  - **De onde vem a imagem de cada categoria (honesta e real):** o campo `Mood.art` (Plano 2) resolve a capa oficial da 1ª playlist/álbum/podcast verificado daquela categoria (ou capa local correspondente na biblioteca do usuário quando offline). Enquanto carrega ou se não houver capa vinculada, usa uma **capa geométrica ilustrada em SVG local** harmonizada com a cor do card (nunca um retângulo vazio sem arte).
  - Abrir qualquer seção/categoria ativa `screen=mood` (ou o destino correspondente `podcasts`/`collection`) mantendo H1, Voltar e grid paginável com capas reais.
- **Prateleiras ilustradas logo abaixo:** **Novos álbuns e singles** (capas quadradas reais com `Álbum / Single / EP · Artista` + badge `E`), **Paradas** (com mercado/data quando conhecidos) e **Episódios favoritos / Podcasts em destaque** (capas reais dos programas).

### 5.3 Busca (`screen=search` — Captura 4)
- **Campo na `MusicTopBar`** (`max-width: 560 px` desktop, `48 px` focado no mobile) com ícone lupa, botão `×` limpar e botão `Explorar` (`Compass`) na ponta direita. Debounce `300 ms`, `Enter` envia imediato, troca de filtro cancela request anterior. **Detecção automática de link colado:** se o usuário colar URL `spotify.com`, `music.youtube.com`, `youtube.com/playlist` ou link RSS na barra de busca, exibir banner instantâneo no topo *“Link detectado → [Importar / Abrir]”* que encaminha direto para `screen=imports` com o link preenchido.
- **Estado vazio (zero request remoto):**
  1. **Buscas recentes** (até 12 itens salvos no IDB com capa/avatar, clique reabre, botão `×` individual e `Limpar histórico`).
  2. **Navegar por gêneros e humores:** grade visual de cards coloridos com capa inclinada `rotate(20deg)` no canto inferior direito e `.cute-tilt-hop`.
- **Enquanto digita:** dropdown leve de **Sugestões instantâneas 100% locais** (biblioteca + histórico + humores em cache), navegável por `↑/↓/Enter`. A busca local também encontra faixas por **trecho de letra** indexada no IDB/SQLite, exibindo a sublinha `Letra: "…trecho encontrado…"` para confirmar o match.
- **Chips de filtro:** `Tudo · Músicas · Playlists · Álbuns · Artistas · Podcasts · Episódios` + toggle rápido **`Só na minha biblioteca`** (filtra resultados exclusivamente para o catálogo/IDB do usuário).
- **Resultados em `Tudo` (Captura 4):**
  1. **`TopResultBanner`:** exibido quando houver correspondência exata inequívoca (dois homônimos evitam destaque) — avatar/capa `56 px`, nome, tipo, botão `Seguir` (para artista) e botão `Play` circular à direita.
  2. **Carrossel `Com [Artista]`** (quando melhor resultado for artista): playlists/mixes/rádios com o artista.
  3. **Lista Mista escaneável:** combina Playlists, Músicas e Álbuns relevantes com capa `48 px`, título, artista/autor, **coluna explícita de Tipo** (`Música / Álbum / Playlist`) e botão inline `✓ / +` (curtir/salvar) + `⋯`.
  4. Em filtros específicos: `Músicas` exibe tracklist; demais exibem grid `repeat(auto-fill, minmax(min(100%, 160px), 1fr))` (`136 px` no compacto). Paginação por botão `Carregar mais` (em 410 ou erro preserva linhas carregadas). Voltar de um detalhe restaura query, filtro, scroll e foco exatos.

### 5.4 Artista (`screen=artist`)
- **Hero horizontal atmosférico** (`240/188/168 px` mínimos, banner opcional `object-fit: cover` ou gradiente da foto, avatar circular `128/96/76 px`, H1, ações sobre superfície legível): `Tocar` (enfileira principais verificadas), **`Ordem aleatória` (Shuffle)**, `Iniciar rádio`, `Seguir / Seguindo` (vínculo local por ref), `Sino` (notificar lançamentos) e `⋯`.
- **Card “Músicas curtidas de [Artista]”** (exibido somente se o usuário tiver `≥ 1` curtida local desse artista): avatar + coração + `"Você curtiu N músicas de [Artista]"` → abre lista filtrada.
- Seções: **Principais músicas** (top 5 com expandir/paginar), **Álbuns** (`release_type=album`), **Singles e EPs**, **Artistas relacionados**. Seção vazia válida é omitida; todas vazias exibem explicação honesta mantendo Voltar.

### 5.5 Álbum / Edição (`screen=album` — Captura 3) e Playlist (`screen=playlist`)
- **Hero Horizontal Full-Width (substituindo o antigo layout 2-colunas):**
  - Desktop: capa `232 px` (`rounded-xl shadow-card-elevated`) à esquerda + bloco de metadados à direita (`Álbum / Playlist / Playlist Colaborativa`, título gigante responsivo, linha de meta com mini-avatar `24 px` do artista/autor + ano + total de discos/faixas + duração total quando conhecida + pilha de até 3 avatares clicável se colaborativa) sobre **gradiente atmosférico contínuo** que esmaece até `--tl-surface`.
  - Mobile: capa `192 px` centralizada sobre gradiente + metadados abaixo.
- **Sticky Compact Header on Scroll:** ao rolar além do hero, fixa barra compacta (`56 px`) no topo do canvas tingida pela cor da capa com mini botão `Play` (`36 px`) + título truncado em 1 linha.
- **Barra de Ações:** esquerda com `Play` circular `56 px` (`52 px` mobile), `Shuffle`, `Salvar na biblioteca (+/✓)`, `Salvar offline (↓)` (em lote `> 1` faixa, confirma mostrando estimativa *“~X MB estimados · Y GB livres”*), seletor compacto de qualidade (ou em `⋯`), `Convidar` (owner colaborativa) e `⋯`; direita com busca rápida na lista, chip **`Só baixadas`**, seletor **“Outras versões / Edições”** (quando `alternate_editions.length > 0`, ex.: *XSCAPE Standard* ↔ *Deluxe*) e alternador **`Lista (60 px)` vs `Compacta (48 px)`**.
- **Tracklist 100% largura e contrato rígido de virtualização (obrigatória para `> 80` linhas):**
  - Cabeçalho: `# | Título | [Álbum / Adicionado por] | [Status Offline/Curtida] | ⏱`. (Zero coluna falsa de reproduções!)
  - **Estados de entradas importadas na tracklist:** linhas `pending_match` exibem badge clicável `Revisar versão` (abre `MusicMatchReview` naquela faixa); linhas `unavailable` exibem badge `Sem áudio` (clique abre `Escolher gravação / arquivo`). Na reprodução contínua, o player **pula automaticamente** entradas não resolvidas (sem travar a playlist).
  - **Geometria sem sobreposição (resolve conflito de altura fixa):**
    - `Compacta (desktop)`: altura fixa **`48 px`**, truncamento estrito em **1 linha** (título · artista inline).
    - `Confortável (desktop)`: altura fixa **`60 px`**, título 1 linha + artista/versão 1 linha (com tooltip/nome acessível completo).
    - `Mobile (< 640 px)` e `Colaborativa`: altura estimada `72 px` com medição dinâmica (`measureElement`) para suportar títulos de até 2 linhas + crédito/colaborador sem corte nem colisão.
  - **Navegação em listas grandes & drag-and-drop:** chaves sempre por `entry_id`; nunca desmontar a linha focada ou com menu aberto; quando a faixa em reprodução pertencer à lista atual e estiver fora da viewport, exibir chip discreto **`Ir para a faixa atual`** (`scrollToIndex` suave); exibir alça `GripVertical` **somente em `sort === 'custom'`** (em outras ordenações, mostrar dica *“Voltar à ordem personalizada para arrastar”*); exibir índice lateral **A–Z** discreto quando `sort === 'title' | 'artist'` e `count > 80`. **`MusicBatchActionBar`** (ancorada `12 px` acima do Dock/Mini-player) expõe ações fixas: `Tocar a seguir · Adicionar à fila · Adicionar à playlist · Salvar offline · Remover (se owner/editor) · Limpar seleção`.

### 5.6 Minha Biblioteca (`screen=library`) e Importação (`screen=imports`)
- **Biblioteca:** abas `Curtidas · Playlists · Álbuns · Artistas · Podcasts · Offline` (+ `Audiolivros` apenas se houver conteúdo). Toolbar com busca instantânea em RAM (`< 50 ms`), chips de origem (`Todas · Criadas por mim · Colaborativas · Importadas · Baixadas`), ordenação, **Pastas de Playlists** (`MusicPlaylistFolderDialog`), até **4 Pins** fixáveis no topo/Rail e modo **Seleção em lote**.
  - **Curtidas:** chips rápidos gerados localmente (gênero/artista/offline) + `Tocar tudo`.
  - **Playlist pessoal (`MusicPlaylistDialog`):** nome `1–120`, descrição até `500`, **capa personalizada** (upload quadrado validado ou capa de uma faixa da lista, com retorno ao mosaico 2×2), pasta opcional, toggle **`Ignorar no meu perfil de gosto`** (`exclude_from_taste?: boolean` — útil para ruído branco/treino, suprimindo gravação em `listening_events`), ação **Encontrar duplicatas** (opt-in), exclusão com confirmação nomeada. **`MusicAddToPlaylistModal`** opera em **multi-seleção com checkboxes pré-marcados** nas playlists onde a faixa já existe + botão `Concluir` (em adição em lote com duplicatas, prompt compacto *“N faixas já existem: Ignorar duplicatas / Adicionar todas”*).
  - **Colaborativas (`MusicCollaboratorsDialog`, U9):** ACL `owner / editor / viewer`, link de convite + **QR Code LAN** + validade (`24h/7d/Sem expiração`) + `Revogar link` instantâneo, aviso claro de que convidados precisam estar na mesma Wi-Fi/LAN autorizada, políticas (`editores reordenam / removem de outros`), lista de membros com remoção/revogação imediata (`403`), aba **Atividade**, concorrência otimista (`expected_revision` + reconciliação em `409`), bloqueio honesto de escrita offline.
  - **Offline & Telemetria:** ordenado por data de salvamento, bytes reais, nome do aparelho, remoção apenas da cópia local; em lotes `> 5` faixas no mobile, `MusicOfflineQueueDrawer` oferece toggle **`Manter tela acesa enquanto baixa`** (`navigator.wakeLock`, evitando suspensão do iOS durante a viagem); `MusicTelemetryBadge` separa **Fonte** e **Arquivo salvo** (codec, contêiner, bitrate, sample rate, canais, `stream_copy` vs `transcoded_fallback`, `integrated_lufs` quando medido, `null` → “Não informado”).
- **Importação (`screen=imports`):** 2 abas — **Por link público** (detecção visual automática **YouTube Music**, **Spotify** ou **RSS de Podcast** → prévia ordenada → confirmação com checkbox independente *“Também salvar disponíveis neste dispositivo”* + estimativa de MB → progresso vivo `N importadas · X tocáveis · Y salvas neste aparelho` → filtro **Revisar** lado a lado com botão **`▶ Ouvir prévia`** em deck temporário sem destruir a fila principal + `Pular` / `Manter sem áudio` → retomada após queda/quota) e **Arquivos locais / Lista** (Drag & Drop no desktop ou seletor de `.mp3/.m4a/.m4b/.flac/.opus/.wav` e listas `.m3u/.m3u8/.csv` ligados ao importador do Plano 1 — indexar `.m4b` revela automaticamente a aba `Audiolivros`).

### 5.7 Áudio Falado (`podcast`, `episode`, `audiobook`) e Pré-save (`presave`)
- **Podcasts (`screen=podcast`, `screen=episode`):** botão **`+ Adicionar por RSS`** no topo da aba `Podcasts` da Biblioteca (`POST /api/music/catalog/v1/podcasts/feeds`); **`Seus episódios`** (fixado no Rail/Biblioteca) reúne cronologicamente os programas seguidos em 3 sub-chips: `Novos (não ouvidos) · Em andamento · Salvos`. Página do programa exibe capa quadrada, editor, descrição expansível segura, `Seguir` + `Sino`, *Continuar episódio* e lista paginada recente/antiga. Episódio exibe data, duração, capítulos clicáveis, retomar do checkpoint (salvo a cada `15 s`, pausa e troca), salvar offline e `Marcar ouvido` (`≥ 95%` automático, reversível). Transporte falado: `−15 s / +30 s`, velocidade `[0.75..2.5×]` + passo `0,05×`, Sleep Timer. Episódios nunca poluem rádios musicais nem recomendações de música.
- **Audiolivros (`screen=audiobook`, U7):** aba oculta quando não há conteúdo; capa respeitando `1:1` ou `2:3`, autor, narrador, tempo restante `font-mono`, CTA `Continuar · Cap. N`, abas **Capítulos** e **Marcadores (Bookmarks)** com nota até `240 chars` salvos no IDB; transporte com pular capítulo e Sleep Timer `Fim deste capítulo`.
- **Pré-save (`screen=presave`, U7):** apenas com `release_date` futura confirmada; contador `font-mono tabular-nums` (`14d · 06h · 22m`), botão `Pré-salvar` (`.bookmark-boing`), singles já liberados tocáveis e faixas futuras visíveis com ícone `Lock`/`CalendarClock` (`disabled`, nunca clicáveis); notificação única no lançamento.

### 5.8 Perfil Musical (`profile`), Histórico (`history`), Recap (`recap`) e Preferências (`preferences` — Capturas 5, 6 e 9)
- **Perfil (`screen=profile` — Captura 9):** Hero horizontal atmosférico com avatar circular grande (`176 px` desktop / `112 px` mobile), eyebrow `Perfil`, nome editável localmente, resumo real (`N playlists · N salvas · Xh ouvidas`), seletor `7 / 30 / 90 dias`, botões `Ver Recap` (`screen=recap`) e `⋯` (pausar/apagar histórico, ocultar recomendações). Prateleiras com sublabel **`Visíveis apenas para você`**: **Artistas mais tocados** (retratos circulares), **Faixas mais tocadas** (top 10), **Suas playlists** e **Artistas tocados recentemente**. Zero seguidores ou métricas de terceiros.
- **Menu do Avatar:** `Seu perfil musical`, `Tocados recentemente` (`screen=history`), toggle **`Modo offline`** (força operação 100% sobre blobs locais — resolve “4G fantasma” na estrada), toggle **`Sessão privada`** (ícone `EyeOff`, badge clicável no header para encerrar em **1 toque**; expira em `6 h` ou ao fechar; não grava histórico, não altera R1 nem Continuar ouvindo) e `Preferências`.
- **Preferências (`screen=preferences` — Capturas 5 e 6):** índice lateral `200 px` + coluna `720 px` dentro do shell. Seções completas:
  1. **Reprodução e Áudio:** Crossfade (`0–8 s` com slider ao vivo + switch), Gapless, Autoplay, Normalizar volume (`Desligado/Silencioso/Normal/Alto`), Áudio Mono, Balanço L/R, Velocidade padrão.
  2. **Equalizador (INLINE na página — Captura 6):** switch + dropdown de presets + `MusicEqualizerCurve` SVG interativa + 5 sliders + `Salvar preset` + `Redefinir` (mesmo componente do modal `E`).
  3. **Biblioteca e Fontes Locais (Captura 5):** `Usar layout compacto no Rail`, `Mostrar arquivos locais`, seção **Mostrar músicas de...** (toggles de pastas indexadas no servidor/PC + botão `Adicionar pasta` no desktop host) e botão **`Importar biblioteca`** → `screen=imports`.
  4. **Exibição:** `Abrir painel Tocando Agora ao clicar no play`, `Notificação discreta ao trocar de faixa`, `Visualizador de espectro no Palco Imersivo`, `Densidade padrão de listas`.
  5. **Downloads e Armazenamento (`MusicStorageBar`):** perfil de qualidade padrão, `Só Wi-Fi` (com aviso quando navegador não informa rede), barra segmentada empilhada (`Áudio Offline` / `Capas e Letras` / `Cache de Descoberta` / `Livre`), blocos explícitos com botões independentes `Remover cópias offline`, `Limpar cache de descoberta`, `Limpar staging` e `Local de armazenamento` (desktop host).
  6. **Dispositivos (`IMAGEX Connect`), Descoberta/Explícito (`sim/não/desconhecido`), Notificações e Atalhos (`?`).**

---

## 6. Player Persistente, Painel Contextual, Letras, Connect e Jam

- **Dock Desktop (`MusicPlayerBar`, `80 px` / `72 px` intermediário):**
  - Esquerda: capa `56 px` (`48 px` interm.) + título/artista (clique navega ao álbum/artista) + botão Curtir.
  - Centro: `Shuffle · Anterior · Play/Pause · Próxima · Repeat` + scrubber magnético (`mm:ss` à esquerda e duração total / tempo restante alternáveis por clique à direita em `font-mono`).
  - Direita: **Painel Tocando Agora (`I`)**, **Letra (`L`)**, **Fila (`Q`)**, **Dispositivos (`D`)**, **Temporizador** (pílula regressiva quando ativo), **EQ (`E`)**, **Volume/Mute**, **Pop-out PiP**, **Tela cheia / Expandir**. Em modo controle remoto (`IMAGEX Connect`), exibe faixa superior `"Ouvindo em [Aparelho] · Trazer para este aparelho"`.
- **Painel Direito “Tocando Agora” (`MusicContextPanel`, `288 px` — Captura 3):**
  1. Cabeçalho: link clicável da origem (`Baseada em / Tocando de: [Nome]`) + botão Fechar (`×`).
  2. Arte quadrada `1:1` + título/artistas + Curtir (`✓`) + `⋯`.
  3. Card **Prévia da letra** *(exibido quando houver letra disponível em U7)*: bloco tingido pela cor atmosférica da capa exibindo **3 linhas ao vivo da letra sincronizada** (ou trecho inicial da letra plana); clicar expande direto para `MusicLyricsView` / Palco Imersivo.
  4. Card **Sobre o artista**: banner/retrato real, nome, resumo factual real + até 3 lançamentos (bio somente se extensão futura trouxer — jamais inventar ouvintes mensais) e botão `Seguir`.
  5. Card **Créditos**: `Mostrar tudo` + artistas principais, featuring, produtores/compositores comprovados + `Seguir`.
  6. Card **A seguir**: `Abrir fila` + próxima faixa real com capa `44 px`.
- **Tela Expandida (`MusicNowPlaying`):** Desktop `AppDialog` `min(1040px, 100% - 48px)` (capa viva até `360 px` à esquerda + abas **A seguir · Letra · Relacionados** à direita); Mobile Sheet `100dvh` em 2 Estados (§3.4).
- **Fila (`MusicQueue`):** exibe Camada 1 (`Próximas na fila` + `Limpar fila` com toast `Desfazer`), Camada 2 (`Próximas de: [Origem]`), Camada 3 (`Adicionadas pelo Autoplay` + switch inline), botão **`Salvar fila como playlist`** e alternador para sub-aba **Histórico**.
- **Pop-out Desktop (`MusicPopoutMiniPlayer`) e Modo Direção Mobile (`MusicDriveMode`):**
  - **Pop-out Desktop (Document PiP):** modo compacto `340×140` (capa `56px`, título/artista, `♡`, `⏮ ▶ ⏭`, scrubber clicável, botão `Voltar à aba` via `window.focus()`, botão `↕` expandir) e modo expandido `340×380` (acrescenta 3 linhas de letra sincronizada ou próximas da fila + volume), sem reiniciar áudio.
  - **Modo Direção Mobile (`MusicDriveMode`):** controles fechados em alto contraste: `[♡ 56px] [⏮ 60px] [▶/⏸ 72px] [⏭ 60px] [Fila 56px]`, linha `"A seguir: [Título]"`, botão `Sair` no topo e `navigator.wakeLock` opcional.
- **Letras (`MusicLyricsView` — U7):** modo **Sincronizado (LRC)** com linha ativa `22–26 px` bold, clique na linha executa `seekTo(start_ms)`, scroll manual pausa auto-scroll por `5 s` + pill `Sincronizar`, pausa instrumental (`> 8 s`) com 3 pontos discretos; modo **Texto plano** (`max-w-[60ch]`, `A−/A+`); **Palco Imersivo `100dvh`** (`Shift+L` ou `Maximize2`) com capa `400 px` + letra + visualizador de espectro opcional; cache offline em IDB; aba/modal de **Créditos completos**.
- **Dispositivos e Saída (`MusicDevicePicker` — U8):** popover `340 px` (desktop) / Bottom Sheet `[0.5, 0.85]` (mobile) com 2 seções + ação **`Iniciar / Entrar em uma Jam`**:
  1. **Saída deste aparelho:** `setSinkId` onde suportado (troca sem reiniciar faixa); fallback honesto `"Saída do sistema"` + `webkitShowPlaybackTargetPicker()` (AirPlay) no Safari/iOS.
  2. **`IMAGEX Connect` (LAN pareada):** presença via heartbeat `20 s` / TTL `45 s` (só mostra aparelhos alcançáveis); **Pull automático:** ao abrir o app em um aparelho e detectar outro dispositivo LAN tocando ativamente, exibir pill/banner discreto acima do Mini-player/Dock: **`"Tocando em [PC Windows] · [Ouvir aqui] [Controlar]"`**; **Handoff** pausa emissor imediatamente, transfere fila (até 200 itens) + `position_ms` com `ACK` em `5 s` (se o navegador móvel bloquear autoplay, receptor mostra banner `"Recebido de [PC] · Toque para continuar em 1:42"` com botão `48 px` e estado `awaiting_gesture`); **Controle Remoto** despacha comandos SSE sem áudio duplo; Safe Mode revoga presença e SSE imediatamente.
- **Escuta Conjunta (`MusicJamSession` — U9):** entrada via `MusicDevicePicker` ou menu `⋯` do Now Playing; código `6 dígitos` + QR LAN (aviso de mesma Wi-Fi/LAN autorizada); **Modo Sala** (só Host toca, todos editam fila) ou **Modo Sincronizado** (drift correction `±250 ms`, seek suave se `> 400 ms`); fila exibe `added_by_name` em cada item; moderação do Host (`Trancar fila`, `Apenas Host controla play/pause`, remover qualquer faixa da fila, expulsar participante na aba `Participantes`, `Encerrar`); Safe Mode encerra sessão para todos.
- **Compartilhamento (`MusicShareDialog` — U9):** copiar link interno, link público validado, `navigator.share` e gerador local em `<canvas>` de **Cartão PNG** (`1080×1350` / `1080×1080`) com capa autorizada e atmosfera dual-color.

---

## 7. Contratos Transversais: Menus, Otimismo, Rede, Overlays, Atalhos e Acessibilidade

### 7.1 Matriz Canônica de Menus Contextuais (Botão `⋯`, Right-Click Desktop e Action Sheet Mobile)

| Entidade | Ações em ordem canônica (ocultar/desabilitar com motivo quando sem capacidade/rede) |
|---|---|
| **Faixa (`song`)** | Tocar agora · Tocar a seguir · Adicionar à fila · Curtir / Remover curtida · Adicionar à playlist · Ir para o artista *(submenu se `feat.`)* · Ir para o álbum · Iniciar rádio · Créditos e telemetria · Salvar offline / Remover cópia · Corrigir metadados *(se local/backend)* · Exportar arquivo *(exclusivo da faixa; oculto se `can_export=false`)* · Compartilhar · Selecionar múltiplos · *(playlist pessoal/editor)* Mover acima/abaixo · Remover da playlist |
| **Álbum (`album`)** | Tocar · Ordem aleatória · Adicionar à fila · Salvar / Remover da biblioteca · Salvar disponíveis offline (`N faixas`) · Adicionar todas à playlist · Ir para o artista · Outras versões *(se houver)* · Fixar no topo · Compartilhar |
| **Artista (`artist`)** | Tocar principais · Iniciar rádio · Seguir / Seguindo · Sino de lançamentos · Minhas curtidas deste artista *(se > 0)* · Fixar no topo · Compartilhar |
| **Playlist (`playlist`)** | Tocar · Ordem aleatória · Adicionar à fila · Editar detalhes e capa *(owner)* · Convidar / Colaboradores *(owner/collab)* · Encontrar duplicatas *(owner/editor)* · Salvar disponíveis offline · Copiar para Minhas playlists *(externa/viewer)* · Mover para pasta · Fixar no topo · Compartilhar · Sair / Excluir playlist |
| **Podcast / Episódio / Audiolivro** | Tocar / Retomar · Adicionar à fila · Seguir / Sino *(podcast)* · Marcar ouvido / não ouvido · Salvar offline / Remover cópia · Capítulos / Marcadores *(audiolivro)* · Ir para o programa · Compartilhar |

### 7.2 Política de Optimistic Updates, Undo Universal, Pareamento LAN e Estados de Rede
- **Local IDB** (Curtir, Pin, Seguir, Pré-save, Reordenar playlist pessoal): atualização otimista imediata (`< 16 ms`) em todas as telas + rollback automático com toast de erro se a transação IDB falhar.
- **Toast `Desfazer` (5 s) universal:** padronizado para 4 ações reversíveis em desktop e mobile: **Descurtir**, **Remover da playlist (1 ou lote)**, **Remover item da fila** e **Limpar fila (`userQueue`)**.
- **Rede colaborativa (U9):** mutação otimista com indicador discreto `pending` e reconciliação automática em `409 Conflict` (toast `"Playlist atualizada por [Nome]"`).
- **Destrutivas** (excluir playlist, remover cópia offline, expulsar membro, revogar convite): sempre pessimistas após confirmação explícita.
- **4 estados de conectividade + Pareamento LAN (`401`):** `online` · `degraded` (retry por seção mantendo conteúdo) · `server_unreachable` (Wi-Fi ligado mas backend IMAGEX fora → banner fino, preserva biblioteca offline) · `offline` (modo avião ou toggle manual **`Modo offline`** → faixas sem blob atenuadas com `CloudOff`, player **pula automaticamente** faixas sem blob com 1 toast discreto, downloads entram em `paused_offline` com retomada ao voltar). Ao receber `401 lan_token_required`, abrir sheet/card claro de **Pareamento LAN** com 2 caminhos: `Conectar ao IMAGEX da rede local` (instrução/código) ou `Continuar só com músicas offline deste aparelho`.

### 7.3 Mapa Consolidado de Overlays (17 componentes — via `MusicBottomSheet` no Mobile)

Todos os menus, pickers e diálogos listados abaixo de `MusicNowPlaying` compartilham o primitivo adaptativo **`MusicBottomSheet`** (§3.5): Bottom Sheet arrastável com snap points (`['auto']` ou `[0.5, 0.85]`), compensação `--music-kb-offset` quando `containsInput=true` e `historyKey` apenas para overlays pesados/deep-linkáveis (evitando poluir o Voltar do Android com menus rápidos).

| Componente | Gatilho | Desktop / Mobile (`MusicBottomSheet`) | Foco inicial | Offline / Safe Mode |
|---|---|---|---|---|
| `MusicNowPlaying` | Capa/Expandir no Dock / Swipe up | `AppDialog` `min(1040px,100%-48px)` / Sheet `100dvh` (2 Estados + Split paisagem) | Recolher / Play | Offline OK · Safe Mode fecha |
| `MusicPopoutMiniPlayer` | Botão Pop-out no Dock | Document PiP `340×140` ou `340×380` / N/A | Play/Pause | Offline OK · Safe Mode fecha PiP |
| `MusicDriveMode` | Menu Now Playing → Modo Direção | N/A / Tela cheia `100dvh` (botões `56–64px`) | Play/Pause `64px` | Offline OK · Safe Mode fecha |
| `MusicLyricsView` (Palco) | `Shift+L` / Botão `Maximize2` | Fullscreen top-layer `100dvh` | Sair do palco | Cache IDB · Safe Mode fecha |
| `MusicContextPanel` | Botão `i` no Dock | Coluna `288px` (ou Drawer `300px`) / Aba `RELACIONADOS` no Now Playing | Cabeçalho | Local OK · Safe Mode oculta |
| `MusicEqualizer` | Ícone Sliders / `E` *(+ inline em Prefs)* | `dialog` `560px` / Sheet `[0.85]` (`containsInput`, `panel=eq`) | Switch Ativar | Local OK · Safe Mode desconecta |
| `MusicDevicePicker` | Ícone Dispositivos / `D` | `popover` `340px` / Sheet `[0.5, 0.85]` | Saída ativa | Só local · Safe Mode revoga LAN |
| `MusicSleepTimerMenu` | Ícone Temporizador | `popover` `260px` / Sheet `['auto']` | Opção ativa | Local OK · Safe Mode cancela |
| `MusicOfflineQueueDrawer` | Progresso de download | Drawer `400px` / Sheet `[0.5, 0.85]` | Fechar | Mostra pausados · Safe Mode aborta |
| `MusicPlaylistDialog` | Nova / Editar playlist (capa + pasta) | `dialog` `460px` / Sheet `[0.85]` (`containsInput`) | Input Nome | Local OK · Safe Mode fecha |
| `MusicPlaylistFolderDialog` | Nova / Gerenciar pasta | `dialog` `420px` / Sheet `['auto', 0.85]` (`containsInput`, `dialog=folders`) | Input Pasta | Local OK · Safe Mode fecha |
| `MusicAddToPlaylistModal` | Menu → Adicionar à playlist | `dialog` `460px` / Sheet `[0.5, 0.85]` (`containsInput`) | Busca/Criar | Local OK · Safe Mode fecha |
| `MusicCollaboratorsDialog` | Avatares / Convidar | `dialog` `520px` / Sheet `[0.85]` (`dialog=collaborators`) | Switch/Lista | Somente leitura · Safe Mode fecha |
| `MusicShareDialog` | Menu → Compartilhar | `dialog` `480px` / Sheet `['auto', 0.85]` (`dialog=share`) | Copiar link | Cartão PNG OK · Safe Mode bloqueia |
| `MusicMetadataFixModal` | Menu → Corrigir metadados | `dialog` `640px` / Sheet `[0.85]` (`containsInput`) | Campo Título | Exige backend · Safe Mode fecha |
| `MusicStorageBar` (Dialog) | Quota cheia / Preferências | `dialog` `560px` / Sheet `[0.85]` (`dialog=storage`) | Resumo espaço | Local OK · Safe Mode fecha |
| `MusicShortcutsDialog` & `MusicTrackMenu` | Tecla `?` / `⋯` / Right-click / Long-press | `dialog` `560px` & `popover` `240px` / Sheet `['auto']` + `headerSlot` | Fechar / 1º item | Local OK · Safe Mode fecha |

### 7.4 Matriz de Atalhos (Sem Conflito com `CommandPalette`) e Gestos Mobile
**Escopo rígido (`musicKeyboardShortcuts.ts`):** teclas simples nunca disparam em `<input>`, `<textarea>`, `<select>`, `[contenteditable]` ou quando Watch/Vídeo tem o foco de mídia. **`Espaço` nunca intercepta `<button>`, `<a href>`, `[role="button"]`, `[role="tab"]`, `[role="slider"]` ou `[role="menuitem"]`** (WCAG). **`Ctrl/Cmd + K` permanece livre para o `CommandPalette` global** e **`Ctrl/Cmd + Shift + L` permanece intocável para o Quick Lock do Safe Mode (`App.tsx:146`)!**

| Tecla | Ação musical | Tecla | Ação musical |
|---|---|---|---|
| `Espaço` *(fora de controles)* ou `K` | Tocar / Pausar | `S` | Alternar Shuffle |
| `←` / `→` | Recuar / Avançar `5 s` (`15/30 s` falado) | `R` | Alternar Repeat (`off → all → one`) |
| `Shift + ←` / `Shift + →` | Faixa anterior / Próxima faixa | `Q` | Abrir / focar Fila (“A seguir”) |
| `↑` / `↓` *(fora de lista rolável)* | Volume `+5%` / `−5%` | `L` / `Shift + L` | Alternar aba Letra / Abrir Palco Imersivo |
| `M` | Silenciar / Reativar som (Mute) | `E` | Abrir Equalizador |
| `/` ou `Ctrl/Cmd + Shift + F` | Focar Busca Musical | `D` | Abrir Dispositivos e Saída |
| `Ctrl/Cmd + Shift + B` | Focar filtro interno do Rail de Biblioteca | `I` / `H` | Alternar Painel Direito / Curtir faixa atual |
| `?` | Abrir mapa de atalhos (`MusicShortcutsDialog`) | `Esc` | Fechar camada superior restaurando foco |

**Gestos móveis (todos com botão acessível equivalente):**
- **Mini-player:** swipe up (`dy < −40 px`) expande `MusicNowPlaying`; swipe horizontal (`|dx| > 56 px`) troca faixa com preview elástico.
- **`MusicNowPlaying`:** swipe down na alça (`dy > 96 px`) recolhe; swipe horizontal na capa (`|dx| > 64 px`) avança/volta faixa; arrastar barra inferior de 3 abas abre fila/letra em tela cheia.
- **Linha de faixa (`MusicTrackSwipeRow`, mantendo `touch-action: pan-y`):** swipe direita (`+72 px`) → `Tocar a seguir` + toast com `Desfazer`; swipe esquerda (`−72 px`) → `Curtir` (em descoberta/álbum), `Descurtir` (em Curtidas, com `Desfazer`) ou `Remover da playlist` (em playlist pessoal, com `Desfazer`). Desabilitado durante modo seleção em lote.
- **Long-press (`420 ms`, cancela se mover `> 10 px`):** abre sempre `MusicTrackMenu` (Action Sheet com cabeçalho da faixa e opção *“Selecionar múltiplos”*); uma vez em modo seleção, toque simples marca/desmarca linhas.

### 7.5 Estados Padrão e Acessibilidade
- **Loading / Vazio / Erro:** skeletons reservam altura exata (zero CLS); nenhuma faixa fictícia clicável; `aria-busy` em regiões carregando; `aria-live="polite"` para resultado final, erro, mudança de posição na fila e fases de download (sem anúncio por tick).
- **Safe Mode absoluto:** voltar pelo histórico do navegador nunca pode revelar título, capa, busca ou player bloqueados.

---

## 8. Árvore Definitiva de Arquivos (`frontend-mobile-preview/src/`)

~~~text
../index.html                                viewport-fit=cover (sem user-scalable=no) + black-translucent
App.tsx                                      oculta TopHeader/TopTabBar em music-lab + guard de hash + --music-bottom-offset
components/layout/Sidebar.tsx                move music-lab para t.profileHub (sem badge LAB) + safe-area mobile + h-[100dvh]
components/layout/MiniTaskDock.tsx           bottom coordenado por --music-bottom-offset (zero colisão mobile/desktop)
hooks/useMobileViewport.ts                   visualViewport (--music-kb-offset), paisagem curta e sync <meta theme-color>
hooks/useMusicVirtualList.ts                 virtualizador zero-dependência (altura fixa desktop + ResizeObserver mobile)
i18n/musicHubTranslations.ts                 namespace musicHub (pt-BR/en-US) acoplado a translations.ts (preservando musicLab)
components/music/
  MusicLabView.tsx                           entrada compatível → MusicHubShell
  music-hub.css                              Mobile-First CSS base + @container music-shell (320px → 1440px+)
  MusicOfflineQueueDrawer.tsx                existente (estendido)
  MusicMetadataFixModal.tsx                  existente
  MusicTelemetryBadge.tsx                    existente (estendido p/ integrated_lufs)
  hub/
    MusicHubShell.tsx                        shell adaptativo (Mobile-First → 3 painéis desktop) + offline-only
    MusicTopBar.tsx                          < > · Home · Busca+Explorar · SafeMode · Sino · Histórico · Avatar
    MusicLibraryRail.tsx                     3 estados (248px / 72px / oculto) + busca/filtros/pins/pastas
    MusicMobileNav.tsx                       MusicMobileHeader (1-toque p/ IMAGEX) + Bottom Nav 4 abas / Rail 56px paisagem
    MusicSearchBar.tsx                       campo, busca mobile 3 estágios, sugestões locais, filtros e atalho "/"
    screens/{MusicHome,MusicExplore,MusicSearch,MusicArtist,MusicRelease,
             MusicPlaylist,MusicLibrary,MusicCollection,MusicPodcast,
             MusicEpisode,MusicAudiobook,MusicPresave,MusicImports,
             MusicListeningProfile,MusicHistory,MusicRecap,MusicPreferences,
             MusicJamSession}.tsx
    parts/{MusicBottomSheet,MusicQuickAccessGrid,MusicQuickPicksGrid,
           MusicCategoryCardGrid,MusicEditorialPickCard,MusicShelf,MusicEntityCard,
           MusicCoverMosaic,MusicTrackList,MusicTrackSwipeRow,MusicTrackMenu,
           MusicBatchActionBar,MusicHero,MusicScreenState,MusicContextPanel,
           MusicPlaylistDialog,MusicPlaylistFolderDialog,MusicAddToPlaylistModal,
           MusicImportWizard,MusicImportReport,MusicMatchReview,
           MusicRecommendationShelf,MusicStorageBar,MusicNotificationSettings,
           MusicCollaboratorsDialog,MusicShareDialog,MusicShortcutsDialog}.tsx
  player/
    MusicAudioEngine.tsx                     motor no shell (single → dual-deck em U6)
    MusicPlayerBar.tsx                       dock 80/72px + mini-player 60px + banner remoto
    MusicNowPlaying.tsx                      expandida desktop + sheet 100dvh mobile + gestos
    MusicPopoutMiniPlayer.tsx                mini-player pop-out desktop (Document PiP)
    MusicDriveMode.tsx                       modo direção mobile (botões 56–64px)
    MusicTransport.tsx                       scrubber magnético, tempos, volume, velocidade, timer
    MusicQueue.tsx                           fila 3 camadas + Autoplay + Salvar como playlist + Histórico
    MusicLyricsView.tsx                      LRC sincronizado, texto plano, palco imersivo e créditos
    MusicEqualizer.tsx                       diálogo EQ + versão inline p/ Preferências
    MusicEqualizerCurve.tsx                  curva SVG interativa (getFrequencyResponse)
    MusicDevicePicker.tsx                    setSinkId + IMAGEX Connect (LAN)
    MusicSleepTimerMenu.tsx                  presets, fim da faixa/episódio/capítulo e regressiva
store/{useMusicStore,useMusicPlayerStore,useMusicPreferencesStore}.ts
services/{musicNavigation,musicPlaybackFocus,musicPlaybackResilience,musicAudioGraph,
          musicCrossfadeEngine,musicPlaybackSession,musicDeviceHandoff,
          musicCollaborationApi,musicLyricsService,musicKeyboardShortcuts,
          musicQrSvg,musicPlaylistParser,musicActions,musicSafetySession}.ts
services/{musicCatalogApi,musicCatalogCache,musicHome,musicRecommendations,
          musicListeningEvents,musicNotifications}.ts        (Plano 2)
services/{musicApi,musicOfflineDb,musicReleaseMerge}.ts      (existentes)
~~~

---

## 9. Plano de Entrega Unificado (`U1–U9`) e Homologação Multiplataforma

Uma única tabela canônica cobrindo **100% dos arquivos da §8** e mapeada aos marcos do Plano 2 (`C1–C5` / `F1–F5`):

| Marco | Dependência | Arquivos principais (criar/atualizar) | Critério de aceite observável |
|---|---|---|---|
| **U1 · Shell Adaptativo & Mobile-First** | Base atual | `index.html`, `Sidebar.tsx`, `App.tsx`, `MiniTaskDock.tsx`, `useMobileViewport`, `MusicLabView`, `MusicHubShell`, `MusicTopBar`, `MusicLibraryRail`, `MusicMobileNav`, `MusicBottomSheet`, `musicNavigation`, `music-hub.css`, `translations.ts` | Única entrada em Profile Hub; `TopHeader`/`TopTabBar` ocultos em `music-lab`; `viewport-fit=cover` + `theme-color` dinâmico; `MusicBottomSheet` adaptativo; `SafeModeToggleButton` (44px mobile) e Sino acessíveis; rail alterna `248/72/oculto` (e `56px` em paisagem curta); `MiniTaskDock` sem colisão via `--music-bottom-offset`; hash/Back Android/boot offline-only funcionando. |
| **U2 · Descoberta & Catálogo** | C1–C4 | `MusicHome`, `MusicExplore` (incl. `mood`), `MusicSearch`, `MusicCollection`, `MusicArtist`, `MusicRelease`, `MusicSearchBar`, `MusicQuickAccessGrid`, `MusicQuickPicksGrid`, `MusicCategoryCardGrid`, `MusicEditorialPickCard`, `MusicShelf`, `MusicEntityCard`, `MusicHero`, `MusicTrackList`, `MusicTrackMenu`, `MusicScreenState` | Buscar *Michael Jackson* → Melhor Resultado + `Com Michael Jackson` + lista mista → abrir *XSCAPE Deluxe* (Hero Horizontal Full-Width + sticky header + seletor de edição) → tocar faixa 10 → voltar à mesma linha com scroll/foco preservados. Hover-tint 4×2, Quick Picks 3×4 e cards ilustrados com capa inclinada (`MusicCategoryCardGrid`) validados. |
| **U3 · Biblioteca & Importação** | F1–F2 + IDB v2 | `MusicLibrary`, `MusicPlaylist`, `MusicImports`, `MusicCoverMosaic`, `MusicPlaylistDialog`, `MusicPlaylistFolderDialog`, `MusicAddToPlaylistModal`, `MusicImportWizard`, `MusicImportReport`, `MusicMatchReview`, `MusicTrackSwipeRow`, `musicActions`, `musicOfflineDb` (v2) | Colar link Spotify/YT Music sem configurar serviços externos; importar duplicatas/versões, revisar *Chicago* vs *Original Version*, salvar offline, criar pasta/capa customizada, detectar duplicatas, importar arquivos locais/`.m3u`, reabrir sem rede/PC. |
| **U4 · Transporte, Fila 3 Camadas, Podcasts & Segurança** | F3–F4 + IDB v3 | `MusicAudioEngine`, `MusicPlayerBar`, `MusicNowPlaying`, `MusicPopoutMiniPlayer`, `MusicDriveMode`, `MusicTransport`, `MusicQueue`, `MusicContextPanel`, `MusicPodcast`, `MusicEpisode`, `MusicRecommendationShelf`, `MusicNotificationSettings`, `useMusicPlayerStore`, `musicPlaybackFocus`, `musicPlaybackResilience`, `musicPlaybackSession`, `musicSafetySession` | Fila 3 camadas + Autoplay + Salvar fila como playlist; refresh silencioso de URL expirada + pré-resolução `T−15s`; Painel Direito 3 cards com auto-compactação do Rail em 1440/1249px; 1 saída audível e 1 MediaSession com vídeo/PiP; Document PiP e Modo Direção; podcasts isolados de rádio musical; gates de Safe Mode 100% verdes. |
| **U5 · EQ Base, Perfil, Preferências & Acabamento** | U4 | `MusicEqualizer`, `MusicEqualizerCurve`, `MusicListeningProfile`, `MusicHistory`, `MusicRecap`, `MusicPreferences`, `MusicStorageBar`, `MusicShortcutsDialog`, `useMusicPreferencesStore`, `musicKeyboardShortcuts` | EQ 5 bandas + curva SVG real + 7 presets inline em Preferências e no modal `E`; Perfil circular + Sessão Privada + Histórico + Recap PNG; `Mostrar músicas de...` + `MusicStorageBar`; atalhos sem conflito com `Ctrl+K` global; 5 temas × contraste AA + motion/i18n. |
| **U6 · Áudio Avançado (Dual-Deck)** | U5 | `musicAudioGraph`, `musicCrossfadeEngine`, `MusicSleepTimerMenu`, presets customizados (máx. 10), mono/balanço, `AudioTelemetry.integrated_lufs` | Crossfade equal-power `4 s` e gapless sem áudio duplo; inibição automática em podcast/audiolivro; normalização LUFS + limiter sem clipping (0 dB sem medição); sleep timer com fade-out `3 s`; vídeo/Safe Mode silencia ambos os decks; fallback nativo limpo no iOS. |
| **U7 · Letras, Palco Imersivo, Audiolivros & Pré-save** | U5 + IDB v4 | `MusicLyricsView`, `musicLyricsService`, `MusicAudiobook`, `MusicPresave` | LRC sincronizada com clique para seek + pill `Sincronizar`; Palco Imersivo `100dvh` (`Shift+L`/`Esc`); letras em cache IDB offline; audiolivro com capítulos e bookmarks persistidos; pré-save com contagem regressiva real, faixas futuras travadas e notificação no lançamento. |
| **U8 · Troca de Aparelho (`IMAGEX Connect`) & Saída Local** | U4 + LAN API | `MusicDevicePicker`, `musicDeviceHandoff` + endpoints LAN `/api/music/devices/*` (SSE por cookie HTTPS) | Trocar saída local via `setSinkId` sem reiniciar faixa; handoff PC ↔ iPhone/Android preservando fila (até 200 itens) e posição (`±1 s`); banner `awaiting_gesture` no iOS; controle remoto sem som duplo; Safe Mode encerra SSE e oculta metadados. |
| **U9 · Colaborativas, Compartilhamento, Jam & 1.000+ Linhas** | U3 + LAN API + IDB v5 | `MusicCollaboratorsDialog`, `MusicShareDialog`, `MusicJamSession`, `MusicBatchActionBar`, `musicCollaborationApi`, virtualização `> 80` linhas | 2 sessões LAN na mesma playlist: convite QR, ACL `owner/editor/viewer`, atribuição por faixa, conflito `409` reconciliado, revogação imediata (`403`); cartão PNG local; Jam Modo Sala e Sincronizado; playlist de 1.000+ linhas a 60 fps com busca `< 50 ms`, 4 pins e seleção em lote. |

### Checklist Único de Homologação (CSS de Produção + Aparelhos Reais)
Registrar em cada prova: viewport + `W_mod`, estado da Sidebar global, tema, idioma (`pt-BR`/`en-US`), build, dado real e resultado.
- [ ] **Geometria & Continuidade Adaptativa:** `1440×900` e `1249×800` (Sidebar aberta/recolhida, testando auto-compactação do Rail `248→72px` ao abrir Painel Direito); `1024×768`; `768×1024`; Dobrável `568–767px`; iPhone `390×844` e `320×568` (retrato e paisagem `844×390` / `667×375` com rail esquerdo `56px` e Now Playing Split 50/50, zoom 200%). Zero overflow horizontal e zero alvo encoberto por Dock/Bottom Nav/`MiniTaskDock`/`NotificationToastStack`.
- [ ] **PWA, Safe Areas, Teclado e `MusicBottomSheet` (iOS Safari standalone + Android Chrome):** `viewport-fit=cover` + `black-translucent` sem faixa preta no notch/Dynamic Island; gradiente edge-to-edge atrás da status bar + `<meta name="theme-color">` revertendo em Safe Mode; Busca 3 estágios (sem teclado forçado no Estágio 1, Bottom Nav oculta no Estágio 2, auto-blur ao rolar resultados); snap `50/85dvh` + dismiss por velocidade + zero *pull-to-refresh* acidental + *Swipe Back* iOS preservado em `< 24 px`.
- [ ] **5 Temas, Contraste & Acessibilidade:** percorrer todas as 19 telas em `Dark Slate`, `Deep OLED`, `Clean Light`, `Cyber Studio` e `Hub Violet` (`pt-BR`/`en-US`). Medir AA real sobre atmosfera de capa clara/preta/saturada; validar Tab/Shift+Tab, `Espaço` seguro, `Ctrl+K` global preservado, VoiceOver/TalkBack, alvos `≥ 44 px` e `disableAllAnimations` / `prefers-reduced-motion`.
- [ ] **Viagem Offline (iPhone PWA + Android Chrome/PWA + Windows Edge/Desktop):** importar playlist pública, salvar 17 faixas + capa + playlist reordenada + episódio + audiolivro; fechar app, ligar modo avião e desligar PC; reabrir e validar busca offline, capas, lockscreen, letras em cache, retomada de posição e quota (`MusicStorageBar`). Repetir com Wi-Fi ligado e PC desligado (`server_unreachable`).
- [ ] **Áudio, Exclusividade, Connect & Colaboração:** crossfade `4 s` + gapless; refresh silencioso de stream expirado; alternar Música ↔ Vídeo audível + PiP/Document PiP; handoff PC ↔ iPhone + controle remoto; 2 sessões LAN em playlist colaborativa (`409` + revogação `403`) e Jam; playlist `1.000+` faixas a 60 fps.
- [ ] **Safe Mode & Regressão (A9 / A10):** ativar Safe Mode durante playback Dual-Deck, crossfade, download, rádio, `IMAGEX Connect` e `Jam` — tudo para imediatamente, lockscreen/URL/SSE limpos, reload/Voltar protegidos, reidratação pós-desbloqueio sem autoplay. Confirmar `data/albums/` e `data/videos/` intactos (A9), playlists de vídeo/Watch/Timeline/PiP intactos (A10), suítes `pytest` + `*.cjs` verdes e `tsc --noEmit` limpo.

---

## 10. Contratos Técnicos de Execução (Zero Ambiguidade para Implementação)

### 10.1 Contratos TypeScript Canônicos (`types/musicHub.ts` e Stores)

~~~ts
import type { Ref, Song, Episode, Art } from './musicCatalog';
import type { AudioTelemetry, QualityProfile } from './musicLab';

export type MusicScreenId =
  | 'home' | 'explore' | 'mood' | 'search' | 'collection'
  | 'artist' | 'album' | 'playlist' | 'library' | 'imports'
  | 'podcast' | 'episode' | 'audiobook' | 'presave'
  | 'profile' | 'history' | 'recap' | 'preferences' | 'jam';

export type MusicOverlayPanel = 'queue' | 'history' | 'lyrics' | 'related' | 'devices' | 'eq' | 'context';
export type MusicOverlayDialog = 'collaborators' | 'share' | 'storage' | 'shortcuts' | 'folders' | 'drive';

export interface MusicRouteState {
  screen: MusicScreenId;
  provider?: string;
  id?: string;
  scope?: 'remote' | 'device';
  q?: string;
  filter?: 'all' | 'songs' | 'albums' | 'artists' | 'playlists' | 'podcasts' | 'episodes';
  tab?: 'liked' | 'playlists' | 'albums' | 'artists' | 'podcasts' | 'audiobooks' | 'offline';
  origin?: 'all' | 'created' | 'collab' | 'imported' | 'offline';
  folder?: string;
  sort?: 'recent' | 'custom' | 'title' | 'artist' | 'album' | 'duration' | 'most_played';
  panel?: MusicOverlayPanel;
  dialog?: MusicOverlayDialog;
}

export interface MusicQueueContextSource {
  kind: 'album' | 'playlist' | 'artist' | 'liked' | 'search' | 'radio' | 'offline' | 'mix' | 'podcast' | 'audiobook';
  id: string;
  title: string;
  ref?: Ref | null;
  scope: 'remote' | 'device';
}

export interface MusicQueueEntry {
  entry_id: string;                 // UUID único por ocorrência (permite duplicatas)
  kind: 'song' | 'episode' | 'chapter';
  ref: Ref | null;
  recording_id: string | null;
  release_id: string | null;
  title: string;
  version_tag: string | null;
  artist_display: string;
  album_title: string | null;
  art: Art | null;
  cover_blob_key?: string | null;
  duration_ms: number | null;
  explicit: boolean | null;
  added_by_name?: string | null;    // U9 Jam / fila compartilhada
}

export type MusicTransportStatus =
  | 'idle' | 'resolving' | 'buffering' | 'playing' | 'paused' | 'ended' | 'error';

export type MusicConnectMode = 'local' | 'transferring' | 'remote_controlling' | 'unavailable';

export interface MusicPlayerStoreState {
  generation: number;               // incrementado a cada troca de faixa ou Safe Mode teardown
  status: MusicTransportStatus;
  playbackSource: 'offline_blob' | 'remote_stream' | null;
  activeTelemetry: AudioTelemetry | null;
  errorCode: string | null;
  stalledSince: number | null;

  contextSource: MusicQueueContextSource | null;
  currentEntry: MusicQueueEntry | null;
  userQueue: MusicQueueEntry[];     // Camada 1: imune a shuffle
  contextQueue: MusicQueueEntry[];  // Camada 2: embaralhável (guarda ordem base paralela)
  contextBaseOrder: MusicQueueEntry[];
  autoplayQueue: MusicQueueEntry[]; // Camada 3: populada por R1 quando autoplayEnabled=true
  sessionHistory: MusicQueueEntry[];

  shuffle: boolean;
  repeat: 'off' | 'all' | 'one';
  volume: number;                   // 0..1
  muted: boolean;
  durationSec: number | null;
  seekable: boolean;
  sleepTimerEndsAt: number | null;
  sleepTimerMode: 'off' | 'duration' | 'end_of_item';

  // U8 & U9
  connectMode: MusicConnectMode;
  remoteDeviceId: string | null;
  remoteDeviceName: string | null;
  activeJamId: string | null;
}

export interface MusicPreferencesState {
  preferredQuality: QualityProfile;
  wifiOnlyDownloads: boolean;
  explicitFilter: 'allow' | 'hide_strict';
  autoplayEnabled: boolean;         // default: false
  crossfadeSeconds: number;         // 0..8 passo 0.5, default: 0
  gaplessEnabled: boolean;          // default: true
  loudnessMode: 'off' | 'quiet' | 'normal' | 'loud';
  monoAudio: boolean;
  balance: number;                  // -1..1 passo 0.05, default: 0
  eqEnabled: boolean;
  eqPresetId: string;               // 'flat' | 'bass' | 'voice' | 'acoustic' | 'electronic' | 'rock' | 'night' | custom id
  eqBands: [number, number, number, number, number]; // 60Hz, 230Hz, 910Hz, 3.6kHz, 14kHz (-12..+12)
  customEqPresets: Array<{ id: string; name: string; bands: [number, number, number, number, number] }>;
  musicPlaybackRate: number;        // 0.5..2.0, default: 1
  spokenSpeedByEntity: Record<string, number>;
  railMode: 'expanded' | 'compact';
  tracklistDensity: 'comfortable' | 'compact';
  libraryViewMode: 'list' | 'grid';
  openContextOnPlay: boolean;
  trackChangeToast: boolean;
  immersiveSpectrum: boolean;
  privateSessionUntil: number | null;
  deviceLabel: string;
  preferredSinkId: string | null;
}

// Entrada unificada de playlist pessoal / importada / colaborativa (100% retrocompatível com v1 em musicLab.ts)
export type MusicPlaylistEntryState = 'resolved' | 'pending_match' | 'unavailable';
export interface MusicPlaylistEntryV2 {
  entry_id: string;
  playlist_position: number;        // 1..N (preserva campo v1; converter p/ `position` apenas nos DTOs HTTP)
  state?: MusicPlaylistEntryState;  // default 'resolved' ao ler registros v1
  recording_id: string | null;
  release_id: string | null;
  ref?: Ref<'song'> | null;
  snapshot_title?: string;
  snapshot_artist?: string;
  duration_ms?: number | null;
  origin_entry_id?: string | null;
  added_at: number;                 // Unix ms (preserva campo v1; converter p/ RFC-3339 nos DTOs HTTP)
  added_by_id?: string | null;      // U9 colaborativa
  added_by_name?: string | null;    // U9 colaborativa
}
~~~

### 10.2 Contrato CSS Mobile-First & Container Queries (`components/music/music-hub.css`)
- **Variáveis publicadas na raiz (`document.documentElement`)** enquanto o módulo ou player existir:
  - `--music-nav-height`: `calc(56px + env(safe-area-inset-bottom, 0px))` no mobile retrato dentro de `music-lab`; `0px` quando teclado aberto, em paisagem curta (`max-height: 480px`), no desktop ou fora de `music-lab`.
  - `--music-dock-height`: `60px` (mobile retrato ativo), `48px` (mobile paisagem), `72px` (intermediário), `80px` (desktop), `0px` (sem faixa ativa).
  - `--music-bottom-offset`: `calc(var(--music-nav-height, 0px) + var(--music-dock-height, 0px))` (consumida por `MiniTaskDock`, `NotificationToastStack` e `FloatingMiniPlayer` + `12px`).
  - `--music-kb-offset`: altura real do teclado via `visualViewport` (`0px` quando fechado).
- **Variáveis locais escopadas em `.music-hub` / `.music-player` (Model B do `DESIGN.md`):**
  - `--music-atmo-center` e `--music-atmo-lateral` (preenchidas apenas com amostras válidas de `extractSpatialDualColors`).
  - Fallbacks escopados (nunca em `:root`): `--music-surface-glass: var(--tl-surface-glass, var(--tl-surface-elevated))`; `--music-accent-strong: var(--tl-accent-text-strong, var(--tl-accent-text))`.
- **Breakpoints Mobile-First obrigatórios (base `< 640px` sem media query):**
  - `.music-hub { container-name: music-shell; container-type: inline-size; }`
  - `@container music-shell (min-width: 640px)` → Intermediário / Tablet (faixa nav ou rail `72px`, Quick Picks 2 cols).
  - `@container music-shell (min-width: 960px)` → Desktop 2 Painéis (`MusicTopBar`, `MusicLibraryRail` `224–248px`, `MusicPlayerBar` `80px`, Hero Horizontal Full-Width `232px`).
  - `@container music-shell (min-width: 1080px)` → Desktop 3 Painéis Inteligentes (Painel Direito `288px` inline auto-compacta Rail para `72px` até `1259px`).
  - `@container music-shell (min-width: 1260px)` → Desktop 3 Painéis Plenos (`248px` + centro fluido + `288px`).
  - `@media (orientation: landscape) and (max-height: 480px)` → Mobile Paisagem Curta (Rail esquerdo `56px + env(safe-area-inset-left)`, Header `44px`, Mini-player `48px`, Now Playing Split 50/50).

### 10.3 Contratos HTTP/SSE e SQLite Aditivos para os Marcos U6–U9
Todas as rotas abaixo ficam sob `/api/music`, usam o mesmo `guard(request)` (loopback/LAN privada, `Origin` em métodos mutáveis, token LAN `401` e Safe Mode `403`):

| Marco | Método e Caminho | Payload / Resposta JSON |
|---|---|---|
| **U5 / Fase 2** | `GET /api/music/local-folders` · `POST /local-folders` · `PATCH /local-folders/{id}` · `POST /local-folders/{id}/scan` · `DELETE /local-folders/{id}` | Pastas locais (“Mostrar músicas de...”); mutações **estritamente loopback-only** (`403 desktop_host_required` na LAN), bloqueando symlinks e `data/albums/` ou `data/videos/`. `DELETE` remove só do SQLite, nunca do disco. |
| **U6** | Extensão de `AudioTelemetry` | Acrescentar `integrated_lufs: number \| null` e `true_peak_db: number \| null` em `source` e `saved_file` (medido via `ffmpeg -af ebur128=peak=true` quando disponível; `null` se não medido). |
| **U7** | `GET /api/music/tracks/{id}/lyrics?format=structured` *(preservando legado sem query param!)* · `GET /api/music/tracks/{id}/chapters` | Lyrics estruturado: `200 { "mode": "synced" \| "plain" \| "unavailable", "lines": [{ "start_ms", "end_ms", "text" }], "plain_text": null, "source_label": "SYLT/USLT" \| "Arquivo .lrc" \| null }`. Chapters (`.m4b`, upload até `500 MiB`): `200 { "chapters": [{ "start_ms", "end_ms", "title" }], "author": str\|null, "narrator": str\|null, "is_audiobook": bool }`. |
| **U8** | `POST /api/music/devices/register` · `POST /api/music/devices/heartbeat` · `GET /api/music/devices` | `{ "device_id", "device_name", "platform": "windows"\|"ios"\|"android"\|"web", "capabilities": { "can_receive_handoff": true, "has_offline_count": 17 }, "now_playing": { "title", "artist", "position_ms", "is_playing" } \| null }` → `200 { "lease_ttl_s": 45, "devices": [...] }` |
| **U8** | `GET /api/music/devices/events` *(SSE autenticado por cookie HTTPS LAN ou `fetch` streaming)* | Eventos: `device_online`, `device_offline`, `playback_state`, `handoff_request`, `handoff_ack`, `remote_command`, `safe_mode_revoke`. |
| **U8** | `POST /api/music/devices/{target_id}/handoff` · `POST /api/music/devices/{target_id}/command` | Handoff: `{ "handoff_id", "from_device_id", "context_source", "current_entry", "queue_entries" (máx. 200), "position_ms", "is_playing", "shuffle", "repeat", "playback_rate", "session_generation" }` → `202` (ack via SSE: `accepted \| awaiting_gesture \| rejected`). Command: `{ "command_id", "action": "play"\|"pause"\|"seek"\|"skip_next"\|"skip_prev"\|"set_volume"\|"queue_patch", "payload": {} }`. |
| **U9** | `POST /api/music/playlists/{id}/collaboration/invites` · `DELETE .../invites/{token}` · `POST /api/music/collaboration/join` | Criar convite: `{ "default_role": "editor"\|"viewer", "expires_in_hours": 24\|168\|null, "allow_editor_reorder": true, "allow_editor_delete_any": false }` → `201 { "invite_token", "lan_url", "expires_at" }`. Join: `{ "invite_token", "member_id", "display_name" }` → `200 { "playlist_id", "role", "revision" }`. |
| **U9** | `GET /api/music/playlists/{id}/collaboration/members` · `PATCH .../members/{member_id}` · `DELETE .../members/{member_id}` · `GET .../activity` · `POST .../mutate` | Mutate: `{ "request_id", "expected_revision", "op": "add"\|"remove"\|"reorder", "payload": {} }` → `200 { "revision", "entries" }` ou `409 { "detail": "revision_conflict", "current_revision", "entries" }` ou `403 { "detail": "collaboration_revoked" }`. Tabelas SQLite aditivas: `playlist_collaborators(playlist_id, member_id, display_name, role, joined_at)`, `playlist_invites(token, playlist_id, default_role, expires_at, revoked_at)`, `playlist_activity_log(id, playlist_id, member_id, action, summary_json, created_at)`. |
| **U9** | `POST /api/music/jam/sessions` · `POST /api/music/jam/{code}/join` · `GET /api/music/jam/{code}/events` · `POST /api/music/jam/{code}/queue` · `POST /api/music/jam/{code}/control` | Sessão retorna `{ "jam_id", "code" (6 dígitos), "host_device_id", "audio_mode": "room"\|"synced", "queue_locked": false, "host_only_transport": false, "server_time_ms", "state": {...} }`. Safe Mode dispara evento `jam_ended` e invalida o código imediatamente. |

### 10.4 Pontos Exatos de Integração no Código Existente e Comandos de Gate

| Arquivo existente | Alteração cirúrgica exata (sem quebrar outras views) |
|---|---|
| `frontend-mobile-preview/index.html` | L10: `viewport-fit=cover` (remover `maximum-scale=1.0, user-scalable=no`); L12: `apple-mobile-web-app-status-bar-style="black-translucent"`. |
| `frontend-mobile-preview/src/App.tsx` | ① L293: adicionar `currentView === 'music-lab'` no guard de preservação da query do hash; ② L380 & L427: passar `onOpenMobileMenu={() => setMobileMenuOpen(true)}` (normal) e `undefined` (offline-only); ③ L450–459: ocultar `TopHeader` e `TopTabBar` quando `currentView === 'music-lab'`; ④ L424 & L470: `<main>` usa `overflow-hidden flex flex-col pb-0` para `music-lab`; ⑤ L430 & L511: montar host persistente de `MusicPlayerBar` junto a `MusicAudioEngine`. |
| `frontend-mobile-preview/src/components/layout/Sidebar.tsx` | Mover `music-lab` de `t.libraryExplorer` (L99) para `t.profileHub` (após `profile-hub`), rótulo `t.music` (`Música`/`Music`), ícone `Music`, sem badge `LAB`; adicionar `pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]` no drawer mobile e `h-[100dvh]` no `<aside>`. |
| `frontend-mobile-preview/src/components/layout/MiniTaskDock.tsx` & `NotificationToastStack.tsx` | Atualizar os **3 blocos** de `MiniTaskDock.tsx` (`mobilePillRef` L249, `desktopPillRef` L280, `expandedDockRef` L321–322) com `bottom: calc(var(--music-bottom-offset, env(safe-area-inset-bottom, 0px)) + 12px)`; em `NotificationToastStack.tsx` (topo), aplicar `top: calc(env(safe-area-inset-top, 0px) + 64px)`. |
| `frontend-mobile-preview/src/services/safeModeTeardown.ts` | ① Adicionar `h.includes('music-lab')` em `scrubLocationHash()` (L45–50); ② chamar `runMusicSafetyTeardown()` sincronamente em `runSafeModeTeardown()` logo após `setSafeModeCatalogLocked(true)` (L74) e antes do primeiro `await`. |
| `frontend-mobile-preview/src/components/video-player/engine/useMediaSession.ts` | **NÃO EDITAR.** Consumir apenas a interface pública `useMediaSession` dentro de `services/musicPlaybackSession.ts`. |

**Comandos obrigatórios de validação ao concluir cada marco (`U1–U9` / `C1–C5` / `F1–F5`):**
~~~powershell
# 1. Backend de música e regressão
pytest tests/test_music_*.py -q

# 2. Testes unitários JS/Node existentes + novos de música
Get-ChildItem scripts/test_music_*_unit.cjs | ForEach-Object { node $_.FullName }

# 3. Typecheck estrito do frontend
node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json

# 4. Gate obrigatório de módulos intocáveis (PROJECT_RULES.md / Plano 1)
git diff --name-only 845ce12..HEAD
~~~

### 10.5 Decisões Fechadas de Implementação (Zero Novas Deps, i18n, Fallbacks e PiP)
1. **Proibição de novas dependências externas (`npm install` / `pip install`):** usar exclusivamente os pacotes já presentes em `frontend-mobile-preview/package.json` e `requirements.txt`:
   - **Virtualização (`> 80` linhas):** `hooks/useMusicVirtualList.ts` (~120 LOC zero-dep: O(1) em altura fixa `48/60 px` no desktop; `Map` + `ResizeObserver` + prefix-sums + busca binária no mobile/colaborativa; nunca desmontar `entry_id` focado ou com menu aberto).
   - **Drag-and-drop (fila e playlist):** Pointer Events nativos (`setPointerCapture`) na alça `GripVertical` (`touch-action: none`) com auto-scroll `48 px` via `rAF` e persistência única no `pointerup` + equivalente de teclado (`Alt+↑/↓` e menu).
   - **QR Code LAN (U9):** `services/musicQrSvg.ts` (~180 LOC zero-dep: QR Versão 2–6 ECC `M` Byte Mode em `<svg>`, payload `≤ 120` chars + código/link copiável ao lado).
   - **Parser `.m3u/.m3u8/.csv` (U3):** `services/musicPlaylistParser.ts` (~130 LOC zero-dep, teto `5 MiB` / `2.000` linhas, suporte RFC-4180 `,` e `;`).
2. **Namespace de i18n (`translations.ts`):** adicionar `sidebar.music: "Música" / "Music"` (mantendo `sidebar.musicLab` intacto), criar `src/i18n/musicHubTranslations.ts` acoplado como `rawTranslations[lang].musicHub` e preservar 100% das chaves `musicLab` existentes.
3. **Mapeamento de URL `p` ↔ `provider`:** `services/musicNavigation.ts` serializa estritamente o query param **`p`** na URL (`?screen=album&p=youtube_music&id=...`) ↔ campo **`provider`** em `MusicRouteState` (omitindo `p` quando `scope === 'device'`).
4. **Modo `mood` em `MusicExplore` e fallback editorial:** `MusicExplore.tsx` recebe `mode: 'explore' | 'mood'` (ativado em `screen=mood`) suportando os humores públicos + **12 slugs canônicos de fallback** (`focus`, `workout`, `relax`, `commute`, `energy`, `party`, `sleep`, `romance`, `pop`, `rock`, `hip_hop`, `mpb_brazil`).
5. **Card “Sobre o artista” em `MusicContextPanel` (sem `bio` no Contrato v1):** exibir banner/retrato real, nome clicável (`screen=artist`), botão `Seguir`, resumo factual local/catálogo (`"N álbuns · X na sua biblioteca · Y curtidas"`, omitindo zeros) e até 3 lançamentos; só renderizar parágrafo de bio se extensão futura trouxer texto não-vazio.
6. **Estilos e temas em `MusicPopoutMiniPlayer` (Document PiP):** ocultar botão Pop-out se `'documentPictureInPicture' in window` for falso; ao abrir `pipWin`, copiar `className`/`data-theme`/`style.cssText` para `pipWin.document.documentElement`, clonar `document.styleSheets` (via `cssRules` ou `<link rel="stylesheet">` em erro CORS), observar trocas de tema com `MutationObserver` (desconectado no `pagehide`), montar via `ReactDOM.createPortal` e fechar `pipWin` dentro de `runMusicSafetyTeardown()`.
7. **Exportação remota em C3:** quando `can_export === false` (faixa remota sem `track_id` local vinculado), `MusicTrackMenu` oculta `Exportar arquivo` (sem erro surpresa).

---

### Apêndice · Rastreabilidade das 10 Capturas de Referência

| # | Referência inspecionada | Aplicação canônica no IMAGEX |
|---|---|---|
| 1 | YT Music · Home Desktop | Chips de contexto + Prateleira “Da sua biblioteca” (mosaicos 2×2) + **Quick Picks 3×4 (`Tocar tudo`)** + eyebrow `ESTAÇÃO` + lista rolável completa no Rail (§3.1, §5.1). |
| 2 | YT Music · Explorar Desktop | 4 tiles principais + Novos álbuns/singles + **Grade 4×N de Momentos e Gêneros com barra lateral colorida de `4 px`** + Episódios favoritos (§5.2). |
| 3 | Spotify · Álbum *XSCAPE* (3 painéis) | **Shell 3 painéis com rolagem independente**, Rail “Sua Biblioteca” com busca/filtros/ordenação, **Hero Horizontal Full-Width** com gradiente contínuo + barra de ações (`Play 56px`, `Lista/Compacta`) + sticky header + **Painel Direito 3 cards** (Sobre artista / Créditos / A seguir) (§3.1–3.2, §5.5, §6). |
| 4 | Spotify · Busca *Michael Jackson* | `< >` histórico + Home + Busca com botão Explorar + **`TopResultBanner` (`Seguir` + `Play`)** + carrossel `Com [Artista]` + **Lista Mista com coluna de Tipo** e `✓/+` (§5.3). |
| 5 | Spotify · Configurações (Parte 1) | Coluna `720 px` dentro do shell: Explícito, Autoplay, Qualidade, **Layout compacto do Rail**, **Mostrar arquivos locais / Mostrar músicas de... (`+ Adicionar pasta`)**, `Importar biblioteca` e toggles de **Exibição** (§5.8). |
| 6 | Spotify · Configurações (Parte 2) | Crossfade slider ao vivo, Gapless, Normalização, Mono, **Equalizador gráfico SVG embutido INLINE** com `Redefinir`, e **Armazenamento** separando Downloads, Cache e Pasta local (§4.2, §5.8). |
| 7 | Spotify · Home (Cards Editoriais) | Grade `4 cols` de **Cards Editoriais Altos `3:4`** com eyebrow de motivo R1 externo, scrims AA, mini-capa `44 px` e `Por que aparece?` / `Mostrar menos` (§5.1). |
| 8 | Spotify · Home (Playlists + Estações) | Prateleira “Suas playlists” + **Estações recomendadas** com variante de card `RÁDIO` + artistas relacionados reais (§5.1). |
| 9 | Spotify · Perfil (`jardiel.jw`) | **Hero circular atmosférico**, sublabel **`Visíveis apenas para você`**, Artistas mais tocados do mês (circulares), Playlists e Artistas tocados recentemente — 100% dados locais (§5.8). |
| 10 | Spotify · Home (Primeira dobra) | **Grade 4×2 (8 Atalhos Rápidos)** flush-left `56×56` com **hover-tint atmosférico**, **Pré-save**, **Feito para [Nome]** (`Descobertas / Daily Mixes / Radar`), **Recentes** e **Suas músicas estão com saudade** (§5.1). |
