# IMAGEX — Arquitetura Permanente de UI/UX, Movimento "Híbrida Viva", Som e Anti-Regressão

> **Identidade Central:** O **IMAGEX** é um app multiplataforma **animado e tátil** (**Windows Desktop + Android APK + iOS Safari PWA**). Animações fluidas, física de mola 120Hz e gestos de swipe nativos são parte **obrigatória** de todo o aplicativo (Music Hub, Profile Hub, Shorts, Extratores, Modais, Drawers, Players e Configurações) — nunca os omita ou degrade.
> **Prioridade Mobile-First & Multiplataforma Adaptativo (`INV-029`):** Toda tela nasce para mobile (`390×844`/`375×667`) com visual limpo, gestos 120Hz e recursos nativos; consulte sempre `frontend-mobile-preview/src/services/clientPlatform.ts` (`useClientPlatform()`) separando `clientPlatform` de `serverHost` — nunca vaze controles de PC/Windows/teclado/QR no celular nem exiba erro Web Push `"Blocked"` no Desktop App/APK.

> **Context & Harness Engineering:** Leia também [`AGENTS.context.md`](AGENTS.context.md), [`docs/motion-system.md`](docs/motion-system.md), [`docs/architecture/CAPABILITY_INDEX.md`](docs/architecture/CAPABILITY_INDEX.md) e [`docs/architecture/INVARIANTS_AND_ADRS.md`](docs/architecture/INVARIANTS_AND_ADRS.md).

---

## 1. Módulos Blindados & Contrato `PROJECT_RULES.md`
- Antes de modificar qualquer módulo existente, respeite integralmente [PROJECT_RULES.md](./PROJECT_RULES.md).
- **Módulos imutáveis** (alteração proibida sem consentimento explícito e por escrito do usuário):
  - Smart Shorts & Highlights (`src/server/smart_shorts_detector.py`, `ShortsView.tsx`, `VideoPlayerModal.tsx`).
  - Comentários na Origem & Watch Audience (`profile_hub_comment*.py`, `profile_hub_watch.py`, `SourceComments.tsx`).
- **Invariantes do Music Hub:**
  - Ordenação de playlists sempre via `MusicPlaylistSortMenu` (popover ancorado no desktop + `MusicBottomSheet` no mobile, 5 modos canônicos com `custom` = `Ordem personalizada` / `Custom order`). Nunca regredir para `<select>` nativo nem rotular `custom` como `Recentes`.
  - Nunca disparar reanálise/sobrescrita em massa de metadados sem solicitação explícita.
  - 100% de paridade bilíngue (`pt-BR` e `en-US`) em `translations.ts` e `musicHubTranslations.ts` (zero strings hardcoded visíveis ao usuário).

---

## 2. Progressive Disclosure & Hierarquia de Ações (`1 + 2 + ...`)
Interface limpa e respirável **sem** esconder ações essenciais:
- **Padrão de barra de ações (`1 + 2 + ...`):**
  1. **1 Ação Primária** destacada (ex.: `Play`, `Criar`, `Salvar`).
  2. **1 a 3 Ações Secundárias de alta frequência** (ex.: `Shuffle`, `Seguir`/`Salvar`).
  3. **Menu Overflow (`...`)** agrupando manutenção, edição, compartilhamento, densidade/visualização e ações destrutivas (separadas visualmente e com confirmação).
- **Proibido aglomerar** 4+ botões soltos ou grupos competitivos na mesma linha (cabeçalhos, linhas de música no mobile, barras de ferramentas).
- **Zero duplicação na mesma tela:** se uma ação já vive no menu do avatar ou no `...`, não repetir ícone redundante na barra superior.
- **Processos em segundo plano** (ex.: sincronização de playlists) devem rodar silenciosamente com debounce, cooldown e concorrência controlada, informando estado de forma ambiente sem poluir a UI.

---

## 3. Precisão Geométrica, Centralização e Paridade de Altura
- **Paridade de altura entre irmãos:** controles adjacentes na mesma linha (botões, pills, inputs, seletores segmentados, setas) **DEVEM ter exatamente a mesma altura renderizada** (`h-*` / `min-h-*` explícitos; delta tolerado: `0px`).
- **Zero salto de 2px em toggles:** chips/botões que ganham `border` no estado ativo devem declarar `border border-transparent` no estado inativo.
- **Centralização óptica real:**
  - Todo botão, pill ou seletor usa `inline-flex items-center justify-center` com `leading-tight` ou `leading-normal` (evitar `leading-none` em textos com descendentes `g, p, q, y`).
  - Triângulo `<Play>` dentro de botões circulares usa compensação óptica (`ml-0.5` / `translate-x-[1px]`).
  - Todo `<select>` residual define `h-*` explícito e centralização coberta também dentro de `.music-sheet-dialog` e `.music-player`.
- **Zero recorte (clipping) e zero sobreposição:**
  - Nunca colocar `overflow-hidden` no mesmo container que ancora menus/dropdowns absolutos (isolar no banner de fundo ou usar `popover="auto"` / `MusicBottomSheet`).
  - Capas circulares nunca herdam `rounded-xl` no wrapper externo com sombra.
  - Em `MusicBottomSheet`, não duplicar o padding interno do sheet.
- **Validade estrita de Tailwind CSS v3.4:** nunca usar utilitários ausentes do `tailwind.config.js` (ex.: `w-13`/`h-13`, `xs:`, `/12`, `outline-inset`). Usar sintaxe arbitrária explícita (`w-[52px]`, `min-[360px]:`, `/[0.12]`).

---

## 4. Arquitetura Oficial de Movimento: "Híbrida Viva" (Tokens Exatos)
A identidade tátil do IMAGEX combina **visual dark-glass moderno e nítido (`0°`)** com **física viva e carismática**, dividida em **3 camadas sem ambiguidade**:

### Camada 1 — Estrutura & Navegação (Menus `•••`, abas, filtros, listas, inputs)
- Calma, rápida e sem quique exagerado para nunca cansar no uso diário:
  - **Hover:** `translate: 0px -1px; scale: 1.02` (`160ms cubic-bezier(0.22, 1, 0.36, 1)`).
  - **Aperto 3D discreto (`:active`):** `transform: rotateX(12deg) translateZ(-1.5px)` (`100ms ease-out`, volta em `240ms`).

### Camada 2 — Ações Emocionais & Morphing (`Play↔Pause`, `♡↔♥`, `Seguir↔Seguindo`, `🔔`, `🔖`, `Switch`)
1. **Hitbox Estacionária Obrigatória (Regra Anti-Clique Perdido):**
   - O `<button>` externo **NUNCA** se desloca, encolhe nem inclina em `:hover` / `:active` (evita escapar debaixo do cursor em cliques na borda superior).
   - Toda animação de hover e aperto 3D ocorre na casca visual interna (`.btn-shell` com `pointer-events: none`), acionada via `.btn:hover > .btn-shell` e `.btn:active > .btn-shell`.
2. **Hover Elástico com Ícones Sempre Retos (`0.0°`):**
   - `translate: 0px -2.5px; scale: 1.07` com mola `linear()` (`340ms`, mesma física de `.cute-press` em `src/index.css`).
   - Ícone interno faz elevação reta `translateY(-1px) scale(1.1)` — **rotação obrigatória `0.0°`** (proibido deixar barras de `Pause`, `Play` ou `Check` tortas no hover).
3. **Relevo 3D Físico & Aperto Projetivo Real (`:active`, 0% `scaleX`/`scaleY` fake):**
   - **Relevo sólido (nunca botão "folha fina"):** cada botão clicável repousa sobre um **berço/encaixe rebaixado sutil** no card e possui **espessura/parede 3D física** (`3.5px` de saia inferior extrudada + placa traseira real em `translateZ(-3.5px)` + filete especular no topo).
   - **Projeção 3D real no aperto:** `perspective: 320px` no container do botão, dobradiça inferior `transform-origin: center 84%`, conteúdo interno em `translateZ(2.5px)`. Ao pressionar, inclina **`transform: rotateX(22deg) translateZ(-3.5px)`** (`cos(22°) = 0.927`, `m11 = 1.0`, zero deformação fake) enquanto a saia extrudada **comprime rente ao encaixe** (`3.5px → 1px`) com sombreamento de chanfro na borda superior (`inset 0 5px 10px rgba(0,0,0,0.44)`), descida em `110ms ease-out` e volta elástica em `340ms cubic-bezier(0.34, 1.56, 0.64, 1)`.
4. **Morph Real de Ícones em Dupla Camada:**
   - Controles que mudam de estado/ação (`Play↔Pause`, `+↔✓`, `♡↔♥`, `🔔`, `🔖`, `Copy↔Check`, `Loader2 animate-spin`) devem usar cross-morph em dupla camada SVG (sem flash seco de `innerHTML`), assentando sempre em `0.0°` com `aria-pressed` sincronizado.
   - Preferir switches elásticos animados no lugar de checkboxes nativos crus de 16px.
5. **Ecossistema Vivo entre Botões Vizinhos (camada externa `.slot-wrap`):**
   - **Empurrão Dominó Real:** botões cuja largura muda (`Seguir→Seguindo`, `Tocar→Pausar`) medem largura real sem escala (`parseFloat(getComputedStyle(btn).width)`), animam a largura suavemente (`340ms`) e aplicam esbarrão escalonado **somente nos vizinhos do lado empurrado**, com atraso e força decrescente (`100% → 55% → ~22%`).
   - **Onda Contagiosa Sincronizada:**
     - `♥ Curtir`: `heartBurst` + `haloSparkle` + onda rosa radial + micro-corações; cada vizinho recebe blush e inclinação no instante exato em que a frente da onda o alcança (`distPx / speed`), com decaimento por distância.
     - `🔔 Notificações`: `bellSwing` + onda dourada suave nos vizinhos.
     - `🔖 Salvar`: `bookmarkBoing` + reação localizada apenas nos dois vizinhos imediatos.
6. **Acessibilidade obrigatória:** toda animação respeita `@media (prefers-reduced-motion: reduce)` e a flag global `disableAllAnimations`.

### Camada 3 — Gestos Táteis, Swipe 120Hz & Paridade Android/iOS (Obrigatório)
Toda UI interativa deve manter paridade tátil entre Windows, Android APK e iOS Safari PWA usando [`frontend-mobile-preview/src/services/motionGestures.ts`](frontend-mobile-preview/src/services/motionGestures.ts) (`SpringController`, `SPRING_PRESETS`, `VelocityTracker`, `rubberBand`, `getEdgeBackGuardPx`, `isGlobalMotionDisabled`), [`frontend-mobile-preview/src/services/motionConfig.ts`](frontend-mobile-preview/src/services/motionConfig.ts) e [`frontend-mobile-preview/src/services/haptics.ts`](frontend-mobile-preview/src/services/haptics.ts) (`triggerHaptic`):
- **BottomSheet / Drawer:** swipe de abertura/fechamento com `SPRING_PRESETS.sheet`/`drawer`, `rubberBand` no limite, integração com `frontend-mobile-preview/src/services/overlayBackStack.ts` e `triggerHaptic`.
- **Lightbox / Modal / Player expandido:** swipe para descartar e pinça/zoom (`usePinchZoom.ts`) com `SPRING_PRESETS.sheet`/`pull`, preservando `getEdgeBackGuardPx` nas bordas do iOS Safari.
- **Linhas / Carrosséis / Feed:** swipe horizontal (`SPRING_PRESETS.carousel` / `MusicTrackSwipeRow.tsx`) com `touch-action` explícito e pull-to-refresh via `usePullToRefresh.tsx`.
- **Transições de Tela / Modais / Docks:** sempre via `motionConfig.ts` (`getViewTransitionClass`, `getModalAnimationClass`, `getDrawerAnimationClass`, `getVideoPlayerAnimationClass`, `getOpenAnimationClass`) + classes de [`docs/motion-system.md`](docs/motion-system.md).

---

## 5. Arquitetura de Som Seletivo (`src/services/soundEffects.ts` — Web Audio API)
- **Sempre opcional**, volume suave (`0.03–0.05`), filtrado com `lowpass` quente (nunca bipes secos/estridentes).
- **Disparo seletivo (somente Camada 2 e confirmações):** `Curtir`, `Seguir`, `Sino`, `Salvar`, `Switch`, conclusão de download/importação. **Nunca** tocar som em hover, rolagem ou cliques repetitivos de navegação.
- **Regra de ouro no Music Hub:** **auto-silenciar sons de UI enquanto houver áudio/música tocando** no player para nunca competir com a faixa.
- **Timbre Oficial do ♥ (`Harpa Doce`):** arpejo ascendente quente em Cmaj9/G (`[523.25, 659.25, 783.99, 987.77, 1174.66, 1567.98]` Hz, `delay = i * 32ms`, alternando `triangle`/`sine`, `lowpass 2700Hz → 1150Hz`); ao remover curtida, dois tons suaves descendentes (`659.25 → 523.25` Hz).

---

## 6. Visão Futura Registrada (NÃO aplicar em massa sem pedido explícito)
- **Parede Inclinada & Backlight Espacial:** cards e controles em repouso permanecem **100% retos a `0°` fixos** (nunca giram nem acompanham o mouse); a ilusão 3D virá exclusivamente de um **backlight assimétrico** projetado na parede inclinada atrás do card (firme e concentrado rente à base, amplo e difuso subindo atrás do topo, podendo herdar a cor da capa ou do estado `♥`/`🔔`). Manter como diretriz reservada para quando o usuário solicitar essa fase visual.

---

## 7. Resiliência Visual & Pirâmide Anti-Regressão em Camadas
- **Zero imagens quebradas:** toda `<img>` de capa/avatar/banner deve usar `<MusicCoverMosaic>` ou componente com fallback automático em `onError` (resetando erro ao trocar `src`).
- **Verificação obrigatória antes de concluir mudanças não-triviais:**
  1. **Tipos & Build:** `node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json` (e `vite build` quando alterar bundle/CSS).
  2. **Contratos & Backend:** `python -m pytest tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py -q` (ou `pytest -q -k music`) + suítes Node `scripts/test_music_*.cjs`.
  3. **Verificação Visual/DOM Real (Chromium/Playwright ao alterar UI/CSS):** confirmar paridade de altura (`0px` delta), `0` overflow/clipping, `0` imagens quebradas (`naturalWidth === 0`), `0` erros de console, postura `0.0°` no hover e captura de clique na borda superior (`y = 3px`).
  4. **Verificação Mobile Touch (`390×844` — Android APK & iOS Safari PWA):** validar gestos swipe, `touch-action`, guarda de borda (`getEdgeBackGuardPx`) e animações de entrada/saída via `motionConfig.ts`/`motionGestures.ts` sem conflitar com scroll vertical ou gesto nativo de voltar.

---

## 8. Design System: Cores, Temas, Preferências & Catálogo de Componentes

### 8.1 Temas Oficiais & Tokens de Cor (proibido hardcodar hex fixo em novas telas)
- **5 temas globais** aplicados em `document.documentElement` via `App.tsx` (`theme-${settings.theme}`):
  - `theme-dark-slate` (padrão `:root`: `#0b0f19` / `#111827` / `#162032`, acento `#3b82f6`).
  - `theme-deep-oled` (`#000000` / `#0a0a0a`, borda `rgba(255, 255, 255, 0.12)`).
  - `theme-clean-light` (`#f8fafc` / `#ffffff`, acento `#2563eb`, canais `--neutral-*` e `--brand-*` invertidos, `.media-stage-dark` obrigatória para proteger palcos escuros de mídia).
  - `theme-cyber-studio` (`#080614` / `#0e0b20`, foco `#a855f7`).
  - `theme-hub-violet` (`#0c0a13` / `#19151f`, acento `#8d30e8`).
- **Tokens globais** (`frontend-mobile-preview/src/index.css`): `--bg-main`, `--bg-surface`, `--bg-surface-elevated`, `--bg-surface-hover`, `--border-color`, `--border-focus`, `--text-primary`, `--text-secondary`, `--text-muted`, `--accent-color`.
- **Tokens semânticos compartilhados** (`frontend-mobile-preview/src/components/profile-hub/timeline/timeline-theme.css`, consumidos por Profile Hub e Music Hub): `--tl-bg`, `--tl-surface`, `--tl-surface-elevated`, `--tl-surface-hover`, `--tl-surface-glass`, `--tl-border`, `--tl-border-strong`, `--tl-text-primary`, `--tl-text-secondary`, `--tl-text-muted`, `--tl-accent`, `--tl-accent-hover`, `--tl-accent-contrast`, `--tl-accent-text`, `--tl-accent-text-strong`, `--tl-accent-soft`, `--tl-accent-border`, `--tl-accent-ring`, `--tl-scrim`.
- **Escopo do Music Hub** (`frontend-mobile-preview/src/components/music/music-hub.css`): zero override em `:root`; usar `--music-surface-glass`, `--music-accent-strong` e `--music-collection-atmosphere` (extração atmosférica via `color-mix` com `--tl-surface`). Ondas semânticas: rosa veludo (`#f43f5e`/`#fb7185` para `♥`) e dourado suave (`#fbbf24`/`#f59e0b` para `🔔`).

### 8.2 Preferências Globais & do Music Hub
- **`useAppStore`** (`frontend-mobile-preview/src/store/useAppStore.ts`, chave `imagex_settings`): `settings.theme`, `settings.accent`, `settings.language` (`pt-BR` / `en-US`), `settings.soundEnabled`, `settings.disableAllAnimations` (espelhado em `data-music-motion="off"` no root em `App.tsx`), `settings.animationSpeed`, `settings.animationDistance`, `settings.viewTransitionAnimation`.
- **`useMusicPreferencesStore`** (`frontend-mobile-preview/src/store/useMusicPreferencesStore.ts`, chave `imagex_music_preferences_v1`): `preferredQuality`, `explicitFilter`, `autoplayEnabled`, `crossfadeSeconds`, `gaplessEnabled`, `loudnessMode`, EQ (`eqEnabled`/`eqPresetId`/`eqBands`), `railMode`, `tracklistDensity`, `libraryViewMode`, `autoSyncImportedPlaylists`.

### 8.3 Catálogo de Componentes Reutilizáveis (reutilizar antes de criar novos)
- **Ações & Movimento Vivo** (`frontend-mobile-preview/src/components/music/hub/parts/`): `MusicActionButton` (Camada 2 com `.music-btn-shell.is-sculpted` e `.music-fx-layer`), `MusicPlayButton` (`Play↔Pause` morph + `translate-x-[1px]`), `MusicLikeButton` (`♡↔♥` morph + `is-liked-active` + onda rosa + `Harpa Doce`), `MusicActionMenu` (`...` popover/sheet) e `MusicToggleSwitch` (switch elástico no lugar de checkbox nativo).
- **Ecossistema Vivo** (`musicLivingMotion.ts`): envolver barras de ação em `[data-music-wave-host]` e botões irmãos em `.music-slot-wrap` para `triggerDominoNeighbors`, `triggerContagiousWave` (`love`/`chime`/`save`) e `animateWidthMorph`.
- **Estrutura, Filtros & Mídia:** `MusicHero`, `MusicTrackList`, `MusicBottomSheet`, `MusicPlaylistSortMenu`, `MusicCoverMosaic` e `MusicSafeImage` (fallback `onError` obrigatório).
