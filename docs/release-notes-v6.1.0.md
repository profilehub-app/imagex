# IMAGEX v6.1.0

## English

**IMAGEX v6.1.0** transforms the **Unified Timeline & Profile Hub** from the inside out while uniting it seamlessly with the **Music Hub**, **Smart Shorts**, and native Windows + Mobile Wi-Fi experience — fast, local-first, private, and tactile.

### Redesigned Timeline Hub & Real-Time Performance
- **MusicHub-Inspired Desktop Rail & Unified Top Bar:** Navigate cleanly across **For You**, **Following**, **Explore Portals**, and **Library** with a collapsible sidebar, 1-click source feed filters (strictly separated from dedicated Portal Mode), and an interactive **4-tab Mobile Bottom Nav** on phone screens.
- **Private On-Device `For You` Engine (SQLite):** Your feed adapts locally on your PC using your likes, saves, follows, watch time, and *"Not interested"* feedback — zero cloud profiling, zero tracking accounts, and a 1-click algorithm reset anytime.
- **Fresh-First Loading & Pinned Top Camera:** No more stale posts popping in first and pushing cards down awkwardly. Timeline loads lightweight shimmer skeletons while fetching your newest items first (with bounded 100+ source concurrency), announces newly arrived background posts via a pill at the top, and pins your viewport cleanly to `scrollTop = 0` when revealing them.
- **BM25 Federated Search & Clean Identity:** Instant relevance-ranked search across titles, creators, tags, and collections with noise filtering and authentic creator attribution (zero fake handles or broken thumbnail avatars).

### Instant Cross-View Safe Mode & "Híbrida Viva" Motion
- **Zero-Delay Cross-View Safe Mode:** Toggle Safe Mode from any screen (Music Hub, Timeline, Settings, or `Ctrl+Shift+L`) and sensitive sources, creators, caches, and Watch queues clear synchronously in RAM without stale flashes — then rehydrate live the moment you unlock without restarting the app.
- **"Híbrida Viva" 3D Tactile Physics & Selective Audio:** Emotional buttons (`Like`, `Bookmark`, `Playlist`) feature stationary hitboxes (`0px` cursor drift), crisp `0.0°` upright icons, smooth dual-layer SVG cross-morphs, contagious neighbor waves, and optional soft Web Audio cues (*Harpa Doce*) that automatically mute whenever music or video is playing.
- **Unified Mobile Touch Gestures:** Pull down from the top to refresh with pinned scroll, swipe left/right between tabs (automatically yielding to horizontal carousels), swipe from the left edge (`<=24px`) to step back, and drag sheets down 1:1 to dismiss.

### Plus Everything You Love in IMAGEX
- **Complete Music Hub & IMAGEX Connect:** Live YouTube Music & RSS Podcasts, full Spotify (`>100` tracks) playlist import, Dual-Deck gapless/EQ audio engine, synced `.lrc` lyrics, and iPhone/Android Wi-Fi handoff.
- **One-Click Native Windows Installer (`IMAGEX-Setup-6.1.0.exe`):** Clean per-user install in `%LocalAppData%` without Admin prompts, silent auto-update relaunch, SHA-256 verification, and GitHub SLSA Build Provenance.

> The Windows packages include FFprobe, a separate program from the FFmpeg project under LGPL 2.1 or later. `FFprobe-Source.zip` contains its corresponding source, license, and build script.

---

## Português

**IMAGEX v6.1.0** traz uma renovação completa da **Timeline Unificada & Profile Hub**, integrando uma experiência tátil de última geração ao **Music Hub**, **Smart Shorts** e acesso instantâneo no Windows e celular via Wi-Fi — tudo local, privado e sem assinaturas.

### Nova Timeline Redesenhada & Performance Real
- **Menu Lateral Estilo Music Hub & Barra Unificada:** Navegue entre **Para você**, **Seguindo**, **Explorar Portais** e **Biblioteca**, filtre suas fontes sem misturar modos e aproveite a nova barra inferior com 4 abas no celular.
- **Algoritmo Local `Para Você` Privado (SQLite):** O feed aprende no seu próprio PC com suas curtidas, favoritos, tempo assistido e botões *"Não tenho interesse"* — zero rastreamento na nuvem e botão para zerar preferências a qualquer hora.
- **Carregamento Fresh-First & Câmera Presa no Topo:** Esqueça cards antigos aparecendo primeiro e empurrando a tela do nada. A Timeline mostra esqueletos animados enquanto busca os posts mais recentes de dezenas/centenas de fontes em fila controlada, agrupa novidades na pílula do topo e fixa o scroll exatamente em `0px` ao revelá-los.
- **Busca BM25 & Identidade Autêntica:** Pesquisa instantânea ordenada por relevância sem resultados ruidosos e com nomes, handles e avatares reais dos criadores.

### Safe Mode Instantâneo em Toda a Aplicação & Movimento "Híbrida Viva"
- **Safe Mode Cruzado Sem Vazamento & Restauração Viva:** Ative o Modo Seguro em qualquer tela (`Music Hub`, `Timeline`, `Configurações` ou `Ctrl+Shift+L`) para limpar fontes, caches e sessões na hora — e desative para restaurar tudo ao vivo sem precisar reiniciar o app.
- **Física Tátil 3D "Híbrida Viva" & Som Seletivo:** Hitbox estacionária nos botões de curtir e favoritar, relevo 3D responsivo ao clique, ícones sempre retos a `0.0°`, ondas contagiosas e som suave (*Harpa Doce*) que silencia automaticamente enquanto houver áudio ou vídeo tocando.
- **Gestos Mobile Naturais:** Puxe no topo para atualizar sem perder a posição, deslize lateralmente entre abas (respeitando carrosséis de fotos), puxe da borda esquerda para voltar e arraste menus inferiores 1:1 para fechar.

### E Tudo o Que Já Faz Parte do IMAGEX
- **Music Hub Completo & IMAGEX Connect:** YouTube Music ao vivo, Podcasts RSS, importação de playlists do Spotify (`>100` faixas), motor Dual-Deck com EQ/crossfade, letras sincronizadas e handoff no Wi-Fi para iPhone e Android.
- **Instalador Nativo Windows (`IMAGEX-Setup-6.1.0.exe`):** Instalação em `%LocalAppData%` sem senha de Administrador, atualização silenciosa com reabertura automática, `SHA256SUMS.txt` e prova criptográfica SLSA do GitHub.

> Os pacotes do Windows incluem o FFprobe, um programa separado do projeto FFmpeg sob a licença LGPL 2.1 ou posterior. O arquivo `FFprobe-Source.zip` reúne o código-fonte correspondente, a licença e o script de compilação.
