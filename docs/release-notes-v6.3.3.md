# IMAGEX v6.3.3 — Release Notes

## Português (BR)

### Reprodução HLS confiável no iPhone (Safari) e Desktop
- **Decifragem e fallback TLS nativos para portais protegidos:** o servidor agora suporta decifragem integrada dos tokens de stream em páginas `window.initials` / `xplayerSettings` (inclusive com fallback automático via `curl_cffi` com TLS impersonation e decifrador Base64 integrado para ambientes com `yt-dlp` mais antigo), eliminando os erros *"O navegador não conseguiu decodificar este vídeo."* e *"A reprodução falhou. A causa não está disponível."*.
- **Proteção reforçada de compatibilidade no iOS:** o servidor remove variantes incompatíveis (`av01`/`vp09`/`hev1`/`hvc1`) do manifesto HLS sempre que existir qualquer variante compatível (`h264`/neutra), detecta redirecionamentos de playlists `.m3u8` (inclusive em requisições parciais `206`) e reescreve todas as URIs corretamente pelo proxy.
- **Plano B inteligente no player do celular:** se um fluxo adaptativo falhar no Safari do iPhone mesmo com erro genérico sem causa detalhada, o player troca automaticamente para um MP4 H.264 compatível em vez de travar na tela de erro.

### Início mais rápido em streaming adaptativo e páginas de canal/vídeo
- **Caminho rápido HLS restaurado em provedores de player embutido:** corrigida regressão que forçava MP4 progressivo pesado em vez de manifesto adaptativo `master.m3u8`, reduzindo o tempo de abertura inicial e evitando timeouts no celular.
- **Navegação e listagens mais ágeis:** ativada compressão `gzip/deflate` nas listagens públicas, limite de `2.5s` no enriquecimento de audiência do canal para evitar travamento da página de vídeo, reuso de cache HTML da página de reprodução e renovação imediata de conexões ociosas derrubadas por CDNs externas.

### Página de vídeo: vídeos relacionados e comentários corrigidos
- **Vídeos relacionados restaurados em portais HTML5:** o parser agora reconhece arrays `video_related=[...]` com ou sem declaração `var`/`let`/`const`, normaliza miniaturas vazias para `null` (evitando erro de validação no frontend) e recupera automaticamente conectores salvos anteriormente sem precisar recriar a configuração local.
- **Comentários via `POST` restaurados:** endpoints de comentários que exigem `POST` com cabeçalhos XHR/Origin agora funcionam nativamente com fallback automático e reuso do cache HTML da página.

### Memória de sessão e barrinha branca que não apaga mais
- **Cache de vídeos na memória RAM durante a sessão:** trechos de vídeo já carregados ficam guardados temporariamente na memória RAM do PC (limite seguro de 256 MB, sem gravar nada no disco), respeitando o Modo Seguro e acelerando saltos na linha do tempo e navegação de volta.
- **Privacidade preservada:** toda a memória temporária é apagada automaticamente ao fechar/reiniciar o app ou ao ativar o Modo Seguro.
- **Barrinha branca de progresso multi-trecho:** pular do final para o começo não apaga mais a marcação branca do que já foi pré-carregado.

---

## English

### Reliable HLS playback on iOS Safari & Desktop
- **Built-in token deciphering & TLS impersonation fallback:** deciphers obfuscated `window.initials` / `xplayerSettings` stream tokens (including a built-in custom-Base64 decipher fallback when the local `yt-dlp` package is older) with `curl_cffi` TLS-impersonated fallback for bot-protected portals, eliminating decode and opaque playback errors.
- **Hardened iOS AVFoundation HLS proxying:** strips incompatible (`av01`/`vp09`/`hev1`/`hvc1`) master playlist variants whenever any safe (`h264` or neutral) variant exists, detects post-redirect `.m3u8` URLs (re-fetching full manifests on `206 Partial Content` probes), preserves HLS on expired-link renewal, and falls back to progressive H.264 MP4 on opaque iOS errors.

### Faster adaptive streaming startup & channel/video page loading
- **Restored adaptive HLS fast-path on embed-player providers:** prioritizes adaptive `master.m3u8` resolution (`device=generic`) and watch-HTML cache reuse before `yt-dlp`, adds `gzip/deflate` compression to public listings, caps optional profile-audience enrichment at `2.5s`, and retries immediately on stale CDN sockets.

### Watch-page related videos & comments recovery
- **Related videos & POST comments fixed:** parses `video_related=[...]` arrays with or without JS variable declarations, serializes missing thumbnails as `null` instead of `""`, supports `POST` comment endpoints with XHR/Origin headers, and automatically self-heals older saved portal connectors without modifying user config files.

### 256 MB RAM-only session cache & persistent multi-range buffer bar
- **RAM-only session segment cache:** keeps loaded video segments in memory during the active session (strict 256 MB cap, Safe-Mode isolated, wiped on restart) for instant seeks and back-navigation, paired with non-evicting HLS.js playback and multi-range white progress rendering.
