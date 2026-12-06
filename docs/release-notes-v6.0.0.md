# IMAGEX v6.0.0

## English

**IMAGEX v6.0.0** marks the biggest milestone in the project's history — bringing together the complete **Music Hub**, a **native Windows desktop installer**, **iOS & LAN cross-device polish**, and **privacy-first anonymous usage counts** alongside the Timeline & Profile Hub.

### Music Hub — Full Desktop & Mobile Audio Suite
- **Live Discovery & Curated Home:** Real-time YouTube Music and RSS Podcast discovery, personalized Home shelves and rediscovery driven by real playback signals, aggregated search, and clickable release/song cards.
- **Complete Import & Smart Sync:** Full Spotify (>100 tracks), YouTube Music, and local folder playlist imports with smart background delta-sync (concurrency-1, cooldowns, and minimal UI noise).
- **Audiophile Dual-Deck Playback:** Dual-deck audio engine with smooth crossfade, gapless playback, LUFS loudness normalization, multi-band Equalizer, sleep timer, Drive Mode, and keyboard shortcuts.
- **Immersive Lyrics, Podcasts & Audiobooks:** Synchronized `.lrc` lyrics stage, first-class RSS podcasts with skip intervals (`-15s` / `+30s`), `.m4b` audiobook chapters, and pre-save tracking.
- **IMAGEX Connect (LAN Handoff) & Social Listening:** Transfer playback and control audio output across PC and phone over local Wi-Fi, collaborate on playlists, host Jam sessions, and export PNG share cards.
- **Offline-First PC & iPhone Persistence:** IndexedDB v5 + SQLite v3 persistence keeps local libraries, cover art, playlists, and downloaded tracks ready offline across reconnects.

### Native Windows Experience
- **Official Windows Installer (`IMAGEX-Setup-6.0.0.exe`):** Per-user Inno Setup 6 installer (`%LocalAppData%\Programs\IMAGEX`) requiring no Admin/UAC prompt, with Start Menu & Desktop shortcuts and clean Apps & Features registration.
- **Fast `onedir` Startup & Separated User Data:** Program binaries stay cleanly separated from user libraries, settings, and WebView2 profiles in `%LocalAppData%\IMAGEX`, preserving everything across updates.
- **Windows Integration:** Unified taskbar/tray/mixer identity (`AppUserModelID`), embedded PE version metadata, `imagex://` URL protocol support, System Tray background mode, Windows media controls (SMTC), and silent in-app installer updates.

### Timeline, Gallery & iOS Polish
- **iOS Safe Areas:** Timeline, Gallery, and Shorts controls now respect notch and home-indicator safe areas cleanly on iPhone/iPad.
- **Original Media & Stability:** Preserves each uploaded original for offline albums, integrates sources directly from saved profiles/links, and improves desktop startup resilience.

### Privacy-First Anonymous Usage Count
- Optional anonymous install, upgrade, and daily active counts (`app_installed`, `app_updated`, `app_active`) via PostHog Cloud using a random local UUID, IP stripping, and zero personal data or library content — toggleable anytime under **Settings**.

> The Windows packages include FFprobe, a separate program from the FFmpeg project under LGPL 2.1 or later. `FFprobe-Source.zip` contains its corresponding source, license, and build script.

---

## Português

**IMAGEX v6.0.0** marca a maior atualização da história do projeto — reunindo o **Music Hub completo**, um **instalador nativo profissional para Windows**, melhorias de **iOS e rede local (LAN)** e **contagem anônima respeitando sua privacidade**, junto com a Timeline e o Profile Hub.

### Music Hub — Suíte Completa de Música no PC e Celular
- **Descoberta ao Vivo e Home Inteligente:** Descoberta em tempo real no YouTube Music e Podcasts RSS, recomendações e redescoberta na Home baseadas em sinais reais de reprodução, busca unificada e cards interativos de álbuns e faixas.
- **Importação Completa e Sincronização Silenciosa:** Importação integral de playlists do Spotify (>100 faixas), YouTube Music e pastas locais, com auto-sync em segundo plano (cache delta, fila controlada e cooldown).
- **Motor Dual-Deck & Equalizador:** Reprodução com dois decks, crossfade suave, gapless, normalização LUFS, equalizador, timer para dormir, Modo Direção e atalhos de teclado.
- **Letras Sincronizadas, Podcasts e Audiobooks:** Palco imersivo com letras `.lrc` sincronizadas, suporte nativo a Podcasts RSS (`-15s` / `+30s`), audiobooks `.m4b` e acompanhamento de lançamentos.
- **IMAGEX Connect (LAN) & Playlists Colaborativas:** Passe a reprodução entre PC e celular pelo Wi-Fi local, controle remotamente, crie playlists colaborativas, sessões Jam e cartões de compartilhamento em PNG.
- **Offline-First no PC e iPhone:** Persistência local completa (IndexedDB v5 + SQLite v3) preservando álbuns, capas, playlists e faixas baixadas entre reconexões.

### Experiência Nativa no Windows
- **Instalador Oficial (`IMAGEX-Setup-6.0.0.exe`):** Instalador Inno Setup 6 por usuário (`%LocalAppData%\Programs\IMAGEX`) sem pedir senha de Administrador/UAC, com atalhos e registro oficial em *Aplicativos Instalados*.
- **Abertura Rápida (`onedir`) & Dados Separados:** Os arquivos do programa ficam separados dos seus dados em `%LocalAppData%\IMAGEX`, garantindo que atualizações nunca apaguem sua biblioteca.
- **Integração com o Windows:** Identidade unificada na Barra de Tarefas e Mixer de Volume (`AppUserModelID`), metadados de versão no `.exe`, protocolo `imagex://`, bandeja do sistema, controles de mídia do Windows (SMTC) e atualização automática silenciosa.

### Timeline, Galeria & iOS
- **Safe Areas no iOS:** Controles da Timeline, Galeria e Shorts respeitam o notch e a barra inferior do iPhone/iPad.
- **Preservação de Originais e Estabilidade:** Preserva cada arquivo original enviado em álbuns offline, integra fontes direto de perfis/links salvos e estabiliza a inicialização no desktop.

### Contagem Anônima com Privacidade Total
- Contagem opcional de instalações únicas, atualizações e dias ativos (`app_installed`, `app_updated`, `app_active`) via PostHog Cloud usando apenas um UUID aleatório local, sem IP e sem nenhum dado pessoal ou da sua biblioteca — desativável a qualquer momento em **Configurações**.

> Os pacotes do Windows incluem o FFprobe, um programa separado do projeto FFmpeg sob a licença LGPL 2.1 ou posterior. O arquivo `FFprobe-Source.zip` reúne o código-fonte correspondente, a licença e o script de compilação.
