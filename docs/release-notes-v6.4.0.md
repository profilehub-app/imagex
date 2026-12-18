# IMAGEX v6.4.0 — Release Notes

## Português (BR)

### Interface Desktop Unificada (`1810px`, Bordas Curvas & Alinhamento 0px)
- **Régua vertical unificada em todas as telas:** `TopHeader`, `TopTabBar`, `MusicPlayerBar`, **Music Hub**, **Timeline**, **Explorar**, **Galeria**, **Vídeos**, **Biblioteca de Perfil** e todas as páginas de utilidades agora compartilham o mesmo limite global (`--app-desktop-shell-max-width: 1810px`) e respiro lateral confortável (`--app-desktop-shell-gutter: 16px`).
- **Cabeçalhos curvos encaixados no topo:** `TopHeader`, `MusicTopBar` e `TimelineTopBar` agora contam com moldura superior arredondada (`0 0 16px 16px`) centralizada no desktop, sem linhas horizontais atravessando monitores largos/ultrawide.
- **Compensação automática de barra de rolagem (0px de salto entre abas):** medição em tempo real (`--app-main-scrollbar-width`) via callback ref, `ResizeObserver` e `MutationObserver`, absorvendo a largura da scrollbar dentro do gutter direito de `16px` para manter **0px de diferença** entre páginas roláveis e não roláveis em `1280px`, `1920px` e `2560px` (com *Ambient Mesh* ligado ou desligado).
- **Documentação de arquitetura:** adicionado `docs/DESKTOP_LAYOUT_WIDTH_ARCHITECTURE.md` com o mapa completo de tokens, regras e receitas para futuras mudanças de largura (incluindo modo 100% tela cheia e seletor em Preferências).

### Fundo Fluido WebGL (*Interactive Ambient Mesh*) & Vidro Fosco 3D
- **Novo plano de fundo interativo WebGL:** adicionado `InteractiveMeshBackground` com camadas de vidro fosco 3D calibradas em `TopHeader`, `TopTabBar`, `Sidebar`, cards e `MusicPlayerBar`, com controle direto nas **Preferências do Sistema**.

### Central de Notificações Overlay para Jogos (Atalho Global)
- **Atalho global configurável (`Alt + N` padrão):** suporte a combinações de teclado e botões extras de mouse gamer (`Mouse3`, `Mouse4`, `Mouse5`), detecção automática de conflito de teclas e aviso de modo *Janela sem bordas* (ex.: Valorant).
- **Overlay animado sobre jogos:** abre a Central de Notificações com controles de música ao vivo em uma janela topmost sem moldura, sincronizada via `BroadcastChannel` sem interromper o áudio.

### Music Hub, Player & Experiência Mobile / iOS PWA
- **Library Rail aprimorada (estilo Spotify):** largura responsiva (`264px`–`312px`), capas de `48×48px`, tipografia maior, setas inline para chips de filtro com fade suave e recolhimento animado (`260ms`) que expande a área principal dentro dos mesmos `1810px` (sem ícone duplicado).
- **Player Desktop fora da Sidebar:** o `MusicPlayerBar` nunca mais sobrepõe a barra lateral e se adapta suavemente ao recolher/expandir.
- **Minimizar para a Central de Notificações:** fechar o player (`×`) enquanto uma música toca mantém o áudio ativo e fixa o card musical ao vivo no topo da Central de Notificações, com anel neon e equalizador animado no sino.
- **Autoplay, reconexão e correções iOS PWA:** fila de Autoplay conectada, correção de loop `416`/EOF no streaming, controles de faixa anterior/próxima na tela de bloqueio, barra de status translúcida, safe-areas unificadas, topo mobile padronizado em `54px` (`40px` botões), navegação inferior da Timeline unificada com o Music Hub e *scroll-to-top* suave.

### Integração Completa com Pinterest & Categorias na Galeria
- **Suporte completo ao Pinterest (qualidade original):** extratores individuais/multi-álbum, redirecionamento `pin.it`, autenticação de sessão, navegação adaptativa no **Explorar**, provedor no Omni-Search e interface nativa de *Boards*/Categorias.
- **Categorias de Pastas na Galeria:** novo mega menu categorizado com pastas recolhíveis, fixação pelo usuário (`pin`), rolagem discreta e sincronização ao renomear ou excluir pastas.
- **Polimento Stitch na Galeria:** proporções XL ajustadas, isolamento de vidro, acessibilidade e breakpoints extras para monitores ultrawide (`GalleryView` até 6 colunas e `VideosView` até 5 colunas em `2xl`).

### Sistema de Atualizações
- **Formatação Markdown corrigida no Modal de Atualização:** o `UpdateModal` agora renderiza corretamente títulos (`#`–`####`), **negrito**, *itálico*, `código inline`, blocos de código, links clicáveis seguros, listas (incluindo aninhadas e numeradas), citações e divisórias — eliminando asteriscos `**` e quebras de formatação.

---

## English

### Unified Desktop Layout (`1810px`, Curved Topbars & 0px Vertical Ruler)
- **Single vertical ruler across the entire app:** `TopHeader`, `TopTabBar`, `MusicPlayerBar`, **Music Hub**, **Timeline**, **Explore**, **Gallery**, **Videos**, **Profile Library**, and all utility pages now share `--app-desktop-shell-max-width: 1810px` and `--app-desktop-shell-gutter: 16px`.
- **Curved top-docked headers:** `TopHeader`, `MusicTopBar`, and `TimelineTopBar` now render inside centered top-docked rounded frames (`0 0 16px 16px`) on desktop without full-width horizontal lines across ultrawide displays.
- **Zero-jump scrollbar compensation (0px cross-page parity):** live `--app-main-scrollbar-width` tracking via callback ref, `ResizeObserver`, and `MutationObserver` absorbs the vertical scrollbar inside the `16px` right gutter for **0px delta** across scrollable and non-scrollable views at `1280px`, `1920px`, and `2560px` (with *Ambient Mesh* ON or OFF).
- **Architecture guide:** added `docs/DESKTOP_LAYOUT_WIDTH_ARCHITECTURE.md` with tokens, pitfalls, and recipes for full-width mode or a user-facing width setting.

### Interactive WebGL Ambient Mesh & 3D Frosted Glass
- **Interactive WebGL background:** added `InteractiveMeshBackground` with calibrated frosted-glass chrome across `TopHeader`, `TopTabBar`, `Sidebar`, cards, and `MusicPlayerBar`, configurable in **System Settings**.

### In-Game Notification Center Overlay (Global Hotkey)
- **Configurable global shortcut (`Alt + N` default):** supports keyboard combos and gamer mouse buttons (`Mouse3`, `Mouse4`, `Mouse5`), live conflict detection, and a Borderless Windowed advisory (e.g., Valorant).
- **Animated overlay window:** slides in a frameless topmost Notification Center with live music controls synchronized via `BroadcastChannel` without interrupting audio.

### Music Hub, Player & Mobile / iOS PWA Polish
- **Upgraded Library Rail (Spotify-grade):** responsive `264px`–`312px` width, `48×48px` covers, larger typography, inline chip overflow chevrons with edge fade, and animated `260ms` collapse that expands the main view inside the locked `1810px` shell.
- **Desktop Player outside Sidebar:** `MusicPlayerBar` never overlaps the Sidebar and transitions smoothly on collapse/expand.
- **Minimize to Notification Center:** dismissing the player bar while playing keeps audio running with a live card pinned at the top of the Notification Drawer and an animated theme-aware bell indicator.
- **Autoplay, streaming & iOS PWA fixes:** wired Autoplay queue engine, fixed EOF `416`/stall loops, lockscreen Previous/Next controls, translucent status bar, unified `54px` mobile top bars (`40px` buttons), unified Timeline bottom nav, and smooth scroll-to-top.

### Full Pinterest Integration & Gallery Folder Categories
- **Pinterest original-quality support:** extractors, `pin.it` redirect resolution, session auth, adaptive Explore navigation, Omni-Search provider, and native Boards/Categories UI.
- **Gallery folder categories:** collapsible folder categories mega menu with user pinning, discreet scrollbar, and rename/delete sync.
- **Stitch gallery polish:** refined XL proportions, glass isolation, accessibility, and ultrawide column breakpoints.

### Updater System
- **Fixed Markdown rendering in Update Modal:** `UpdateModal` now properly renders headings (`#`–`####`), **bold**, *italic*, `inline code`, fenced code blocks, safe clickable links, nested/numbered lists, blockquotes, and dividers instead of raw `**` asterisks.
