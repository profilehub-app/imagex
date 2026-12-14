# IMAGEX v6.3.1

Esta atualização corrige o bug de duração dobrada e silêncio no final das músicas no iOS (online e offline) no **Music Hub** e restaura a reprodução adaptativa de vídeos HLS/embed e o encaminhamento de streams na **Timeline**.

## Português

### Music Hub — Correção de duração no iOS (online e offline)
- **Fim da duração dobrada (2x) e silêncio no final no iOS Safari:** corrigido o tratamento de faixas M4A/DASH fragmentadas (`mvex` com `stbl` vazio) que faziam o CoreMedia/AVFoundation somar as durações de `moov` e `moof` e reproduzir silêncio na segunda metade.
- **Correção no streaming online:** o proxy de stream (`stream_proxy.py`) agora inspeciona e normaliza as durações do cabeçalho `moov` in-place (com cache de prefixo corrigido) para streams DASH fragmentados.
- **Correção automática para músicas já baixadas offline:** os blobs salvos no IndexedDB são corrigidos em memória (`musicMp4DurationFix.ts`, primeiros até 64 KB) sem precisar baixar novamente, combinados com proteção de duração efetiva no `MusicAudioEngine`.

### Vídeos e Timeline — HLS adaptativo e proxy de stream
- **Reprodução via embed XHR restaurada:** atualizado o suporte a formatos adaptativos (`hls,mp4`), reconhecimento de URLs com parâmetros/fragmentos e priorização da re-resolução rápida via embed XHR antes do fallback para `yt-dlp`.
- **Proxy de stream e `/api/videos`:** aprimorado o cache de renovação do proxy de stream, o encaminhamento de streams em `/api/videos` e a detecção de redirecionamentos de vídeo progressivo (incluindo respostas HTTP 416).

**Windows:** use `IMAGEX-Setup-6.3.1.exe` para instalar ou atualizar.

## English

### Music Hub — iOS Duration Fix (Online & Offline)
- **Fixed 2x duration and trailing silence on iOS Safari:** fixed handling of fragmented DASH M4A tracks (`mvex` with empty `stbl`) that caused Apple CoreMedia/AVFoundation to sum `moov` + `moof` durations and play silence for the second half.
- **Online streaming fix:** the stream proxy (`stream_proxy.py`) now inspects and patches `moov` durations in-place (with a patched prefix cache) for fragmented DASH streams.
- **Zero-redownload offline fix:** already-saved IndexedDB offline blobs are patched in memory (`musicMp4DurationFix.ts`, first ≤64 KB) with no re-download required, paired with effective duration clamping in `MusicAudioEngine`.

### Video & Timeline — Adaptive HLS & Stream Proxy
- **Restored adaptive HLS embed XHR playback:** updated embed XHR requests to support `hls,mp4`, improved URL matching with query/fragment parameters, and prioritized fast embed XHR stream re-resolution before falling back to `yt-dlp`.
- **Stream proxy & `/api/videos` forwarding:** improved stream proxy renewal caching, `/api/videos` stream forwarding, and redirected progressive video detection (including HTTP 416 responses).

**Windows:** use `IMAGEX-Setup-6.3.1.exe` to install or update.

[Ver todas as mudanças / Full changelog](https://github.com/profilehub-app/imagex/compare/v6.3.0...v6.3.1)
