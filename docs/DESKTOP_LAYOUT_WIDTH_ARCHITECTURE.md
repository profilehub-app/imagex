# Arquitetura de Largura e Alinhamento Desktop do ImageX (Régua Vertical 0.0px)

Este documento é o manual técnico definitivo do sistema de largura máxima, enquadramento curvo de cabeçalho, compensação simétrica de barra de rolagem e alinhamento cross-page do **ImageX** no Desktop (`>= 768px`).

Ele foi escrito para que qualquer desenvolvedor ou IA consiga alterar a largura do aplicativo (por exemplo, expandir para **Tela Cheia / 100%**, ajustar para outro valor fixo ou adicionar um seletor de largura nas **Preferências do Sistema**) mantendo **0.0px de desalinhamento** entre todas as páginas, sem repetir os bugs sutis já diagnosticados e resolvidos em produção.

---

## 1. Fonte Única de Verdade (CSS Custom Properties)

Toda a geometria horizontal do ImageX Desktop é governada por **5 variáveis CSS globais** em `:root`:

| Variável CSS | Valor Padrão | Onde é Definida / Publicada | Papel na Arquitetura |
| :--- | :--- | :--- | :--- |
| `--app-desktop-shell-max-width` | `1810px` | `frontend-mobile-preview/src/components/profile-hub/timeline/timeline-theme.css` (`:root`) | **Token mestre** de largura máxima da régua vertical em todas as páginas (`TopHeader`, `TopTabBar`, `MusicTopBar`, `TimelineTopBar`, `MusicPlayerBar`, conteúdo de todas as views). |
| `--app-desktop-shell-gutter` | `16px` | `frontend-mobile-preview/src/components/profile-hub/timeline/timeline-theme.css` (`:root`) | **Respiro lateral mínimo** (em cada lado) entre a borda da janela/sidebar e o conteúdo em telas menores que `1810px + 2×gutter` (notebooks e janelas divididas). Aplicado uniformemente em `TopHeader`, `TopTabBar`, `MusicHub`, `Timeline`, `Explorar`, `MusicPlayerBar` e `.imagex-desktop-shell-container`. |
| `--app-desktop-content-max-width` | `1440px` | `frontend-mobile-preview/src/components/profile-hub/timeline/timeline-theme.css` (`:root`) | Referência de leitura/conteúdo interno (usada como base histórica para a proporção `312px` rail + `8px` gap + `1490px` viewport = `1810px` no Music Hub). |
| `--app-sidebar-width` | `256px` / `80px` / `0px` | Publicada dinamicamente em `document.documentElement` por `frontend-mobile-preview/src/components/layout/Sidebar.tsx` | Largura real da barra lateral principal (expandida, recolhida ou oculta no mobile `< 768px`). Impede sobreposição do `MusicPlayerBar`. |
| `--app-main-scrollbar-width` | `0px` / `6px` / `10px` | Publicada ao vivo por `frontend-mobile-preview/src/App.tsx` via callback ref (`setMainRef`) + `ResizeObserver` + `MutationObserver` | Largura exata da barra de rolagem vertical do `<main>` (`offsetWidth - clientWidth - borderX`). Vale `0px` no Music Hub, Timeline, Shorts e macOS/iOS; `6px` (tema sólido) ou `10px` (*Ambient Mesh*) no Windows/Linux. |

**Regra de ordem de importação (`frontend-mobile-preview/src/main.tsx`):**
`timeline-theme.css` é importado **depois** de `index.css` (linha 7 após linha 6). Isso é intencional e obrigatório para que as regras globais de enquadramento desktop sobrescrevam os utilitários base e as regras de *Ambient Mesh* sem precisar duplicar código em `index.css`.

---

## 2. Anatomia do Alinhamento Simétrico (Por Que a Régua Dá 0.0px em Todas as Páginas)

Seja $V$ a largura da janela, $B$ o valor de `--app-sidebar-width`, $W = V - B$ a largura útil à direita da sidebar, $S$ o valor de `--app-main-scrollbar-width` e $M$ o valor de `--app-desktop-shell-max-width` (`1810px`).

### O Modelo de Caixa Unificado (`@media (min-width: 768px)`)

Todas as superfícies compartilham exatamente a mesma margem lateral externa de **`8px`** e compensam a barra de rolagem $S$ **simetricamente na esquerda e na direita**:

| Superfície | Arquivo | Regra Desktop (`>= 768px`) | Posição Horizontal em `2560×1440` ($B=256$) |
| :--- | :--- | :--- | :--- |
| **TopHeader** (externo + interno) | `src/components/layout/TopHeader.tsx` + `timeline-theme.css` | Externo: `padding: 0 calc(8px + var(--app-main-scrollbar-width, 0px))`. Interno (`<header class="imagex-top-header-inner glass-panel">`): `max-width: var(--app-desktop-shell-max-width, 1810px); margin: 0 auto; border-radius: 0 0 16px 16px; border-top: none;` | `[503px, 2313px]` (`1810px`, `247px` da sidebar) |
| **TopTabBar** (externo + interno) | `src/components/layout/TopTabBar.tsx` + `timeline-theme.css` | Externo: `padding: 6px calc(8px + var(--app-main-scrollbar-width, 0px)) 0`. Interno (`.imagex-top-tabbar-inner`): `max-width: var(--app-desktop-shell-max-width, 1810px); margin: 0 auto; border-radius: 12px;` | `[503px, 2313px]` (`1810px`, `247px` da sidebar) |
| **`<main>` rolável** | `src/App.tsx` + `timeline-theme.css` | `.imagex-main-scroll { scrollbar-gutter: stable; padding-left: var(--app-main-scrollbar-width, 0px); }` | Área útil simétrica `[S, W - S]`, centro exato em $W / 2$ |
| **Conteúdo das páginas** (Lotes 1 e 2) | `.imagex-desktop-shell-container` em `timeline-theme.css` | `width: 100%; box-sizing: border-box; max-width: min(100%, calc(var(--app-desktop-shell-max-width, 1810px) + 16px)) !important; margin-inline: auto; padding-inline: 8px !important;` | `[503px, 2313px]` (`1810px`, `247px` da sidebar) |
| **MusicPlayerBar** (dock fixo) | `src/components/music/player/MusicPlayerBar.tsx` | Wrapper fixo: `md:left-[calc(var(--app-sidebar-width,0px)+var(--app-main-scrollbar-width,0px))] md:right-[var(--app-main-scrollbar-width,0px)]`. Card interno: `w-[calc(100%-1rem)] max-w-[var(--app-desktop-shell-max-width,1810px)] mx-auto` | `[503px, 2313px]` (`1810px`, `247px` da sidebar) |
| **Music Hub** (sem scrollbar no `<main>`) | `src/components/music/music-hub.css` + `MusicTopBar.tsx` | `.music-hub-desktop-topbar-inner`: `max-width: var(--app-desktop-shell-max-width, 1810px)`. `.music-hub-body`: `padding: 8px; max-width: calc(var(--app-desktop-shell-max-width, 1810px) + 16px);` ($S = 0$) | `[503px, 2313px]` (`1810px`, `247px` da sidebar) |
| **Timeline** (sem scrollbar no `<main>` em `lg:`) | `src/components/profile-hub/timeline/TimelineTopBar.tsx` + `timeline-theme.css` | `.tl-top-bar-inner`: `max-width: var(--app-desktop-shell-max-width, 1810px); border-radius: 0 0 16px 16px;`. `.tl-hub-body`: `padding: 8px; max-width: calc(var(--app-desktop-shell-max-width, 1810px) + 16px);` ($S = 0$) | `[503px, 2313px]` (`1810px`, `247px` da sidebar) |
| **Explorar (`ProfileHubView`)** | `src/components/profile-hub/profile-directory.css` + `profile-review.css` | `.pd-page` em `>= 768px`: `padding-inline: 8px`. `.pd-topbar`, `.pd-hero`, `.pd-entry`, `.pd-quick-favorites`, `.profile-directory`, `.phr-content`: `max-width: var(--app-desktop-shell-max-width, 1810px)` | `[503px, 2313px]` (`1810px`, `247px` da sidebar) |
| **Shorts (`ShortsView`)** | `src/components/views/ShortsView.tsx` | Exceção intencional: palco imersivo `w-full h-full bg-black overflow-hidden` sem `TopHeader`/`TopTabBar`, com player vertical `9:16` centralizado ($S = 0$). | Full-bleed centralizado |

**Mobile (`< 768px`):** Todas as regras de frame curvo (`0 0 16px 16px`), `scrollbar-gutter`, `padding-left` simétrico e `.imagex-desktop-shell-container` ficam encapsuladas em `@media (min-width: 768px)`. O mobile permanece 100% edge-to-edge com o cabeçalho unificado de `54px + --safe-top-compact`, padding lateral de `14px` e botões de `40×40px`.

---

## 3. Inventário Completo de Todas as Telas Conectadas ao Token

### Lote 1 — Telas de Coluna Única e Biblioteca de Perfil (16 páginas)
Todas usam a classe `.imagex-desktop-shell-container` no container raiz:
- `src/components/views/HomeView.tsx` (*Início*)
- `src/components/views/ExtractorView.tsx` (*Extrator de Imagens*)
- `src/components/views/MultiAlbumView.tsx` (*Multi-Álbum*)
- `src/components/views/WebVideoScraperView.tsx` (*Extrator de Vídeo Web*)
- `src/components/views/BatchQueueView.tsx` (*Processador em Lote*)
- `src/components/views/DomainPatternsView.tsx` (*Regras de Domínio*)
- `src/components/views/DuplicatesView.tsx` (*Detector de Duplicatas*)
- `src/components/views/TrashView.tsx` (*Lixeira*)
- `src/components/views/JobHistoryView.tsx` (*Jobs*)
- `src/components/views/RealtimeLogsView.tsx` (*Terminal de Logs ao Vivo*)
- `src/components/views/PerformanceMetricsView.tsx` (*Performance & Armazenamento*)
- `src/components/views/SettingsView.tsx` (*Preferências do Sistema*)
- `src/components/profile-hub/library/ProfileHubLibraryView.tsx` (*Histórico*, *Playlists*, *Favoritos*, *Curtidos* — grade responsiva atualizada para `xl:grid-cols-4`)

### Lote 2 — Galerias e Detalhe de Mídia (3 páginas)
- `src/components/views/GalleryView.tsx` (*Galeria de Álbuns* — usa `.imagex-desktop-shell-container` + `VirtualCollection` com breakpoints ultrawide: `grid-xl` até 3 colunas em `1520px`, `grid-lg` até 5 colunas em `1580px`, `grid-md` até 6 colunas em `1560px`).
- `src/components/views/AlbumDetailView.tsx` (*Detalhe de Álbum* — `.imagex-desktop-shell-container`, colunas configuráveis pelo usuário de 1 a 6).
- `src/components/views/VideosView.tsx` (*Galeria de Vídeos* — `.imagex-desktop-shell-container` + grade `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5`).

### Lote 3 + Music Hub — Shells Compostos e Imersivos (4 páginas)
- `src/components/music/hub/MusicTopBar.tsx` + `src/components/music/music-hub.css` (*Music Hub* — `MusicLibraryRail` responsiva `264px`/`296px`/`312px` com recolhimento animado de `260ms` que expande o card principal dentro dos mesmos `1810px`).
- `src/components/profile-hub/timeline/TimelineTopBar.tsx` + `timeline-theme.css` (*Timeline* — topbar curvo `.tl-top-bar-inner` + `.tl-hub-body` + `.tl-nav-rail` com recolhimento animado de `260ms`).
- `src/components/profile-hub/profile-directory.css` + `profile-review.css` (*Explorar* / `ProfileHubView`).
- `src/components/views/ShortsView.tsx` (*Shorts* — palco cinema full-bleed `9:16`).

---

## 4. As 8 Pegadinhas Críticas (Post-Mortem Real — Leia Antes de Mexer!)

Cada item abaixo foi um bug real que aconteceu durante a implementação e foi confirmado com medição pixel a pixel no Chrome Windows. **Nunca viole estas regras:**

### Pegadinha 1 — Scrollbar Assimétrica do `<main>` Desloca o Centro em `S / 2` (`3px` a `5.5px`)
- **O problema:** `TopHeader`, `TopTabBar` e `MusicPlayerBar` ficam fora do `<main>` (largura `W`), enquanto `<main>` tem `overflow-y-auto`. No Windows, a scrollbar rouba `6px` (`::-webkit-scrollbar` no tema sólido) ou `10px–11px` (`scrollbar-width: thin` quando `data-ambient-mesh="on"` em `index.css`). Centralizar `1810px` em `W` vs `W - S` desloca todas as páginas roláveis em `S / 2` para a esquerda — e mesmo compensando só o lado direito do `TopHeader`, a tela rolável ainda ficava `3px` mais perto da sidebar do que o *Music Hub* (`244px` vs `247px`), gerando salto visual ao trocar de aba.
- **A regra:** Manter sempre a **compensação simétrica** (`padding-left: var(--app-main-scrollbar-width, 0px)` + `scrollbar-gutter: stable` em `.imagex-main-scroll`, `padding: 0 calc(8px + var(--app-main-scrollbar-width, 0px))` em `.imagex-top-header-outer` e `.imagex-top-tabbar-outer`, e `left`/`right` simétricos no `MusicPlayerBar`). Isso trava o centro em exatamente `W / 2` (`247px` da sidebar em `2560px`) em 100% das telas.

### Pegadinha 2 — `useRef` Falha no Boot Inicial por Causa do Gate de Acesso/Segurança
- **O problema:** No `App.tsx`, existem retornos antecipados antes de `<main>` ser montado (enquanto `/api/content-safety/status` resolve). Um `useLayoutEffect` que depende de `mainContainerRef.current` roda quando a ref ainda é `null`, sai cedo e **nunca mais executa** até o usuário trocar de aba — deixando `--app-main-scrollbar-width` vazio (`""`) no carregamento inicial e em reloads diretos (ex.: F5 em *Preferências* ou *Início*).
- **A regra:** Sempre usar **callback ref + estado** (`setMainRef` + `mainEl`) no `<main>` e incluir `mainEl` no array de dependências do `useLayoutEffect`.

### Pegadinha 3 — Race Condition Entre `useEffect` (`data-ambient-mesh`) e `ResizeObserver`
- **O problema:** Quando `html[data-ambient-mesh="on"]` é aplicado em `useEffect` (após `useLayoutEffect`), a largura da scrollbar muda de `6px` para `10px`. Como a `border-box` do `<main>` (`flex-1`) não muda de largura externa, um `ResizeObserver` sozinho pode não recalcular o delta imediatamente.
- **A regra:** Aplicar `root.dataset.ambientMesh` em `useLayoutEffect` **e** observar `document.documentElement` com `MutationObserver` (`attributeFilter: ['data-ambient-mesh', 'class']`) + `ResizeObserver` + `requestAnimationFrame` em `App.tsx`.

### Pegadinha 4 — Colisão com Tier-2 Frosted Glass (`index.css`: `.glass-panel:not(header)`)
- **O problema:** `index.css` aplica vidro Tier-1 (chrome) em `header.glass-panel`, mas aplica vidro Tier-2 (card 3D com `::before` direcional) em `.glass-panel:not(header):not(.music-player)`. Se o `<header>` ficar no wrapper externo com `glass-panel`, a borda inferior reta vaza em 100% da largura da tela; se o elemento interno com `glass-panel` for uma `<div>`, ele recebe o `::before` de card 3D por engano.
- **A regra:** Manter `<div className="imagex-top-header-outer">` por fora (sem `glass-panel`) e `<header className="imagex-top-header-inner glass-panel">` por dentro.

### Pegadinha 5 — Margem Lateral `1.5rem` vs `1rem` no `MusicPlayerBar`
- **O problema:** `TopHeader`, `TopTabBar`, `MusicHub` e `.imagex-desktop-shell-container` usam `8px` de gutter lateral (`16px` / `1rem` no total). O `MusicPlayerBar` usava `w-[calc(100%-1.5rem)]` (`12px` de cada lado), ficando `4px` recuado de cada lado em notebooks/monitores entre `768px` e `1833px`.
- **A regra:** Manter sempre `w-[calc(100%-1rem)]` no `MusicPlayerBar.tsx` (tanto no dock principal quanto no banner remoto U8 Connect).

### Pegadinha 6 — NUNCA Atribuir `none` à Variável `--app-desktop-shell-max-width`
- **O problema:** Vários containers calculam `max-width: min(100%, calc(var(--app-desktop-shell-max-width, 1810px) + 16px))` ou `max-width: calc(var(--app-desktop-shell-max-width, 1810px) + 16px)`. Em CSS, `calc(none + 16px)` é **sintaticamente inválido** e faz o navegador descartar a declaração inteira!
- **A regra:** Para modo **Tela Cheia / Full-Width**, use **`100%`** ou **`99999px`** (por exemplo, `document.documentElement.style.setProperty('--app-desktop-shell-max-width', '100%')`). Com `100%`:
  - Em `TopHeader`, `TopTabBar`, `MusicTopBar`, `TimelineTopBar`, `MusicPlayerBar`, `Explorar`: `max-width: 100%` ocupa 100% da largura útil menos o gutter de `8px`.
  - Em `.imagex-desktop-shell-container`: `min(100%, calc(100% + 16px))` resolve exatamente para `100%` (com `padding-inline: 8px`, dando o mesmo alinhamento 0.0px).
  - Em `.music-hub-body` e `.tl-hub-body`: confirmar que têm `width: 100%; max-width: min(100%, calc(var(--app-desktop-shell-max-width, 1810px) + 16px));` (ao mudar para `100%`, garantir o wrapper `min(100%, ...)` nesses dois seletores também para evitar qualquer overflow horizontal de `16px`!).

### Pegadinha 7 — Conflitos de Padding Tailwind e Elementos Ocultos em Auditorias
- **O problema:** Classes como `md:px-5` no mesmo elemento de `.imagex-desktop-shell-container` são desnecessárias e arriscadas se a ordem de `@layer` mudar. Além disso, em scripts de teste ao vivo:
  - `VideosView` tem `<input type="file" className="hidden" />` como primeiro filho (retorna `rect.left = 0`).
  - `ProfileHubView` fica montado com `display: none` após a primeira visita (`App.tsx`), então `document.querySelector('.pd-topbar')` sem checar visibilidade (`offsetWidth > 0`) mede `left = 0`.
- **A regra:** Nunca colocar `md:px-*` junto com `.imagex-desktop-shell-container`, e em testes automatizados sempre filtrar elementos visíveis (`el.offsetWidth > 0 && el.offsetHeight > 0`).

### Pegadinha 8 — Cache do Service Worker PWA (`public/sw.js`)
- **O problema:** Sem incrementar `APP_SHELL_CACHE` em `frontend-mobile-preview/public/sw.js` (atualmente `imagex-app-shell-v35`), o navegador/WebView2 continua servindo o bundle antigo e faz parecer que a correção não surtiu efeito.
- **A regra:** Toda mudança visual/layout exige incrementar `APP_SHELL_CACHE`, rodar `npm run build` (`tsc && vite build`) e recarregar com `Ctrl+Shift+R`.

---

## 5. Receitas Prontas para Futuras IAs (Copie e Execute)

### Receita A — Deixar o Aplicativo em Tela Cheia (`100%` em Qualquer Monitor)
Se o usuário pedir *"quero ocupar 100% da tela em qualquer monitor, sem limite de 1810px"*:

1. Em `frontend-mobile-preview/src/components/profile-hub/timeline/timeline-theme.css`:
   - Alterar `:root { --app-desktop-shell-max-width: 100%; }` (nunca usar `none`).
   - Em `.tl-hub-body`: garantir `max-width: min(100%, calc(var(--app-desktop-shell-max-width, 1810px) + 16px));`.
2. Em `frontend-mobile-preview/src/components/music/music-hub.css`:
   - Em `.music-hub-body` (`@container music-shell (min-width: 960px)`): alterar `max-width: calc(var(--app-desktop-shell-max-width, 1810px) + 16px);` para `max-width: min(100%, calc(var(--app-desktop-shell-max-width, 1810px) + 16px));`.
   - Verificar `.music-hub-viewport` (se houver `max-width: var(--app-desktop-content-max-width)` em alguma regra interna, liberar para `max-width: none` quando estiver em modo `100%`).
3. **Ajuste ergonômico para ultrawide > 2200px (opcional recomendado):**
   - Revisar `GalleryView.tsx` (`containerColumns` — ex.: adicionar `[1920, 6]` em `grid-lg` e `[1920, 7]` em `grid-md`) e `VideosView.tsx` (adicionar `min-[1920px]:grid-cols-6`) para que os cards não fiquem largos demais em monitores 32:9 ou 4K.
4. Incrementar `APP_SHELL_CACHE` em `public/sw.js`, rodar `npm run build` e executar o **Protocolo de Verificação Ao Vivo** da Seção 6.

### Receita B — Alterar para Outra Largura Fixa (Ex.: `1600px`, `1920px` ou `2160px`)
1. Alterar apenas **1 linha** em `frontend-mobile-preview/src/components/profile-hub/timeline/timeline-theme.css`:
   ```css
   --app-desktop-shell-max-width: 1920px;
   ```
2. Incrementar `public/sw.js`, rodar `npm run build` e validar ao vivo em `2560×1440` e `1920×1080`.

### Receita C — Adicionar Controle de Largura nas Preferências do Sistema (Para o Usuário Escolher)
Para expor uma configuração interativa em **Preferências do Sistema** (`Compacto`, `Padrão`, `Amplo`, `Tela Cheia` ou slider customizado):

1. **Tipos (`frontend-mobile-preview/src/types/index.ts`):**
   Adicionar em `AppSettings`:
   ```ts
   desktopLayoutWidthMode?: 'compact' | 'standard' | 'wide' | 'full' | 'custom';
   desktopLayoutCustomWidthPx?: number; // ex: 1200 a 2600
   ```
2. **Store (`frontend-mobile-preview/src/store/useAppStore.ts`):**
   Definir defaults seguros: `desktopLayoutWidthMode: 'standard'`, `desktopLayoutCustomWidthPx: 1810`.
3. **Sincronização Síncrona (`frontend-mobile-preview/src/App.tsx`):**
   Em `useLayoutEffect`, mapear o modo escolhido para `--app-desktop-shell-max-width`:
   ```ts
   const WIDTH_PRESETS: Record<string, string> = {
     compact: '1440px',
     standard: '1810px',
     wide: '2160px',
     full: '100%',
   };
   const resolvedWidth =
     settings.desktopLayoutWidthMode === 'custom'
       ? `${Math.min(2600, Math.max(1200, settings.desktopLayoutCustomWidthPx || 1810))}px`
       : WIDTH_PRESETS[settings.desktopLayoutWidthMode || 'standard'] || '1810px';
   document.documentElement.style.setProperty('--app-desktop-shell-max-width', resolvedWidth);
   ```
   *(Garantir também `max-width: min(100%, calc(var(--app-desktop-shell-max-width, 1810px) + 16px))` em `.music-hub-body` e `.tl-hub-body`, conforme Receita A!)*
4. **UI em `SettingsView.tsx` + i18n (`translations.ts`):**
   Adicionar um card na seção de Aparência/Layout com 4 botões de preset (`1440px Compacto`, `1810px Padrão`, `2160px Amplo`, `100% Tela Cheia`) + slider opcional `1200px–2600px` em tempo real (sem precisar recarregar a página).
5. **Bônus de UX:** Como `TopHeader`, `TopTabBar`, `MusicHub`, `Timeline`, `Explorar`, `MusicPlayerBar` e todas as 19 views já leem `--app-desktop-shell-max-width`, mexer no slider redimensiona **todo o aplicativo em tempo real a 60fps** mantendo `0.0px` de desalinhamento!

---

## 6. Protocolo Obrigatório de Verificação Ao Vivo (Critério de Aceite 0.0px)

Antes de considerar qualquer alteração de largura pronta, execute o build e meça o `dist/` compilado em **Chrome/Chromium real no Windows** (para validar a scrollbar real de `6px` e `10px`):

1. **Build limpo:** `npm run build` (`tsc && vite build`) com `0` erros.
2. **Matriz obrigatória de teste:**
   - **Viewports:** `2560×1440` (Ultrawide), `1920×1080` (Full HD), `1280×720` (Laptop) e `390×844` (Mobile).
   - **Modos visuais:** `data-ambient-mesh="on"` (`sw=10px`) e `data-ambient-mesh="off"` (`sw=6px`).
   - **Estado crítico:** Medir no **boot inicial antes de qualquer clique** (para provar que o callback ref `setMainRef` populou `--app-main-scrollbar-width` logo na primeira renderização).
3. **Asserções obrigatórias (`Math.abs(delta) <= 0.1`):**
   - **Alinhamento interno da página:** `dL = contentLeft - topHeader.left === 0`, `dR = contentRight - topHeader.right === 0`, `dTabL = tabbar.left - topHeader.left === 0`, `dPlayerL = player.left - topHeader.left === 0`.
   - **Alinhamento cross-page (zero salto ao navegar):** `sidebarGap` (distância da borda direita da `aside` até a borda esquerda do topbar/conteúdo) **idêntico (`0.0px` de diferença)** entre *Music Hub*, *Timeline*, *Explorar*, *Início*, *Galeria*, *Vídeos*, *Preferências* e *Biblioteca de Perfil*.
   - **Zero overflow horizontal:** `document.documentElement.scrollWidth <= window.innerWidth` em todos os viewports, incluindo mobile `390×844`.
