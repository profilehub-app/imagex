# IMAGEX v6.3.0

Esta atualização traz melhorias importantes de velocidade, navegação, descoberta musical e detecção automática de região no **Music Hub** (iPhone Safari e aplicativo desktop Windows).

## Português

### Music Hub — Desempenho, Navegação & Descoberta
- **Capas instantâneas (Safari iOS e Windows):** cache LRU em memória RAM no servidor (isolado por geração do Modo Seguro) com pool HTTP persistente e coalescing de requisições concorrentes, combinado com cache de sessão em `blob:` no frontend que elimina downloads duplicados de capas e acelera o carregamento acima da dobra.
- **Volta instantânea para a página inicial:** a tela inicial do Music Hub permanece preservada em memória (keep-alive + cache SWR de sessão), evitando recarregamentos ao sair de um álbum, artista ou playlist e restaurando exatamente a posição de rolagem.
- **"Feito para você" 100% inédito:** recomendações online agora filtram estritamente qualquer faixa já reproduzida, curtida, salva offline, presente na biblioteca ou em playlists (incluindo detecção por título/artista normalizados) e coletam candidatos de múltiplas seeds de gosto.
- **Região automática e rotação diária:** detecção automática da região do catálogo pelo idioma/fuso horário do dispositivo (com opção de ajuste manual nas preferências e no seletor de região) e rotação diária determinística nas prateleiras editoriais de ocasião.
- **Privacidade e Modo Seguro:** todas as camadas em memória RAM são limpas imediatamente ao ativar o Modo Seguro, preservando `Cache-Control: no-store` nas respostas HTTP.

**Windows:** use `IMAGEX-Setup-6.3.0.exe` para instalar ou atualizar.

## English

### Music Hub — Performance, Navigation & Discovery
- **Instant cover art (iOS Safari & Windows):** server-side RAM LRU cover cache (scoped by Safe Mode generation) with persistent HTTP connection pooling and in-flight coalescing, paired with a client-side RAM `blob:` session cache that eliminates duplicate cover fetches and prioritizes above-the-fold artwork.
- **Zero-reload Back navigation:** Music Hub Home stays mounted via keep-alive + session SWR caching, preventing full Home/recommendation reloads when returning from albums, artists, or playlists and restoring the exact scroll position.
- **Pure new-discovery "Made For You":** online recommendations strictly exclude tracks already played, liked, saved offline, in the local library, or in playlists (including normalized title/artist matching) and gather candidates from multiple taste seeds.
- **Automatic regional market & daily rotation:** automatically detects the user's catalog region from browser locale/timezone (with manual override available in preferences and the region selector) and applies deterministic daily rotation to unranked occasion shelves.
- **Privacy & Safe Mode:** all RAM caches and keep-alive state clear immediately when Safe Mode locks, while preserving `Cache-Control: no-store` on HTTP responses.

**Windows:** use `IMAGEX-Setup-6.3.0.exe` to install or update.

[Ver todas as mudanças / Full changelog](https://github.com/profilehub-app/imagex/compare/v6.2.4...v6.3.0)
