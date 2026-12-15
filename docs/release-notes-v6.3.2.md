# IMAGEX v6.3.2

Esta atualização corrige erros de decodificação de vídeos no **iPhone (Safari iOS)** e reduz significativamente o tempo de início da reprodução de vídeos em todas as fontes.

## Português

### Reprodução de Vídeos — Compatibilidade iOS & Velocidade
- **Correção do erro de decodificação no iPhone:** priorização automática de streams H.264 compatíveis nas playlists HLS e qualidades MP4 (filtrando variantes AV1/HEVC/VP9 incompatíveis quando há opção H.264) e troca automática para MP4 compatível se o navegador sinalizar erro de decodificação.
- **Início de vídeo muito mais rápido:** uso de pool persistente de conexões no proxy de vídeo (eliminando reconexões a cada segmento), extração direta da página antes de acionar o extrator pesado e reaproveitamento de HTML em cache curto (isolado pelo Modo Seguro).
- **Otimização do player:** eliminação de recarregamento duplicado no transporte nativo e ajuste de pré-carregamento inicial no HLS.js sem afetar tela cheia, PiP ou troca manual de qualidade.

**Windows:** use `IMAGEX-Setup-6.3.2.exe` para instalar ou atualizar.

## English

### Video Playback — iOS Compatibility & Fast Startup
- **iOS Safari decode error fix:** automatically prioritizes H.264-compatible HLS master playlists and MP4 qualities (filtering incompatible AV1/HEVC/VP9 variants when H.264 is available) and automatically falls back to progressive H.264 MP4 on `MEDIA_ERR_DECODE`.
- **Faster video startup across sources:** shared pooled HTTP client for video proxy requests (eliminating per-segment handshakes), direct portal fast-path extraction before falling back to `yt-dlp`, and short-TTL Safe-Mode-scoped watch HTML reuse.
- **Player tuning:** removes redundant `video.load()` on fresh native `src` assignment and tunes HLS.js startup prefetching while preserving fullscreen, PiP, and manual quality switching.

**Windows:** use `IMAGEX-Setup-6.3.2.exe` to install or update.

[Ver todas as mudanças / Full changelog](https://github.com/profilehub-app/imagex/compare/v6.3.1...v6.3.2)
