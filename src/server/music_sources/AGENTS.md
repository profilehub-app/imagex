# Escopo Local — `src/server/music_sources/` (Streaming, Remux & Anti-Bot)

> Leia também [`src/server/AGENTS.md`](../AGENTS.md) e [`docs/architecture/INVARIANTS_AND_ADRS.md`](../../../docs/architecture/INVARIANTS_AND_ADRS.md) (`INV-001`, `INV-002`, `INV-003`).

## Responsabilidade
Proxy de áudio/vídeo zero-disk, remux in-memory de DASH MP4 fragmentado para M4A `faststart`, guarda de cooldown/anti-bot do `yt-dlp`, catálogo InnerTube, importadores Spotify/YouTube/local/podcast RSS, tagging Mutagen e blindagem de capas.

## Reutilizar Obrigatoriamente (Fonte da Verdade)
- **Proxy HTTP Range / EOF / Redirect SSRF:** `src/server/music_sources/stream_proxy.py` (`open_proxied_audio_stream`, `_send_with_validated_redirects`, `_normalize_dash_mp4_stream`).
- **Remux DASH → M4A em RAM:** `src/server/music_sources/mp4_remux.py` (`has_fragmented_dash_moov`, `remux_dash_mp4_to_progressive_m4a`).
- **Guarda `yt-dlp` / cooldowns / clientes:** `src/server/music_sources/ytdlp_guard.py` (`classify_ytdlp_youtube_error`, `build_youtube_client_variants`, `check_youtube_bot_cooldown`, `record_youtube_bot_check`, `record_youtube_success`, `pace_youtube_offline_download`).
- **Capas & matching:** `src/server/music_sources/cover_guard.py` (anti-thumbnail 16:9/SSRF), `src/server/music_sources/album_audio_matcher.py` (casamento determinístico), `src/server/music_sources/tagger.py`.
- **Offline / Podcasts / Catálogo:** `src/server/music_sources/offline.py`, `src/server/music_sources/podcast_rss.py`, `src/server/music_sources/ytmusic_innertube.py`.

## NÃO Fazer (Armadilhas Reais)
- **Não** remover o `Range: bytes=0-` sintético em GETs sem range para `googlevideo.com` (evita throttle de ~32 KB/s) nem a tradução de suffix range (`bytes=-N`).
- **Não** encaminhar `If-Range` ou headers `ETag`/`Last-Modified` do `googlevideo.com` (vaza `Last-Modified` de 2007).
- **Não** converter HTTP `416` upstream em `502` nem emitir `Cache-Control: no-store` em áudio `200`/`206` (quebra stitching de ranges e EOF no iOS CoreMedia).
- **Não** permitir que `stream_bot_check` (503, escopo LRU por `video_id`) acione o cooldown global de HTTP `429` (`30s → 60s → 120s → 180s`), nem remover `_COOLDOWN_EPOCH`.
- **Não** classificar `video unavailable` genérico antes de `bot-check` em `classify_ytdlp_youtube_error`.
- **Não** enviar `cookiefile` para clientes cookieless (`android_vr`, `tv_simply`, `ios`), nem usar fallback implícito para `/tmp`/`%TEMP%` em `get_ytdlp_cache_dir`.
- **Não** executar remux completo em requisições `HEAD` (quando não estiver em cache).
- **Não** gravar bytes de streaming de áudio em disco (manter pipeline RAM zero-disk).

## Blast Radius (Quem Depende)
- `src/server/music_router.py` (header `X-ImageX-Stream-Error: stream_bot_check`, `extraction_slots` protegido por task shielded).
- `src/server/music_catalog_engine.py`, `src/server/music_import_service.py` e `src/server/music_lan_app.py`.
- Frontend: `frontend-mobile-preview/src/components/music/player/MusicAudioEngine.tsx`, `frontend-mobile-preview/src/services/musicStreamProbe.ts`, `frontend-mobile-preview/src/components/music/player/MusicYoutubeEmbedHost.tsx`.
- Regressão obrigatória: `python -m pytest tests/test_music_stream_eof_proxy.py tests/test_music_mp4_remux.py tests/test_ytdlp_guard.py tests/test_music_dash_duration_fix.py -q`.
