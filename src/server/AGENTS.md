# Escopo Local — `src/server/` (Backend FastAPI)

> Leia também [`AGENTS.context.md`](../../AGENTS.context.md), [`docs/architecture/CAPABILITY_INDEX.md`](../../docs/architecture/CAPABILITY_INDEX.md) e [`docs/architecture/INVARIANTS_AND_ADRS.md`](../../docs/architecture/INVARIANTS_AND_ADRS.md).

## Responsabilidade
Monólito FastAPI (`src/server/server.py`, 16 routers incluídos + 136 rotas diretas): proxies de imagem/vídeo/HLS, downloads resilientes, biblioteca local, Profile Hub, Timeline, Content Safety/Safe Mode, Notificações, Desktop/Overlay e acesso remoto Tailscale.

## Reutilizar Obrigatoriamente (Fonte da Verdade)
- **Safe Mode & classificação:** `src/server/content_safety_service.py` (hook global, 5 níveis, `SafeModeBlockedError`/`SafeModeLockedError`, `is_generic_folder`, `record_learned_domain`).
- **Conectores & capacidades:** `src/server/connector_registry.py` (`SourceCapabilitiesSpec.to_frontend_dict`) e `src/server/connector_autodiscover.py`.
- **Rede, SSRF & HLS iOS:** `src/server/profile_directory_transport.py` (`PublicNetworkBackend`, DNS pinning + leitura limitada a 4 MB) e `src/core/network_profiles.py` (`rewrite_hls_playlist`, `codec_compatibility_rank`).
- **Proxy de imagem:** `src/server/proxy_image_guard.py` (`sniff_image_mime`, `is_valid_image_response`, `MIN_IMAGE_BYTES = 16`).
- **Downloads & vídeos da Timeline:** `src/server/resilient_downloader.py`, `src/server/video_service.py`, `src/server/timeline_video_save.py` (`TimelineVideoSaver`, `hls_master_has_audio_video`).
- **Caminhos graváveis (desktop/instalador):** `src/core/runtime_paths.py` (`get_app_base_dir`).
- **Subdomínio de áudio/streaming:** seguir [`src/server/music_sources/AGENTS.md`](music_sources/AGENTS.md).

## NÃO Fazer (Armadilhas Reais)
- **Não** unificar os semáforos desacoplados em `src/server/server.py` (`_interactive_extraction_semaphore`, `_batch_photo_semaphore`, `_video_download_semaphore`).
- **Não** substituir `master.m3u8` no lugar de segmento/playlist filha HLS que falhou nem remover o strip de `Range` em manifestos `206` ou de `Content-Length` com `Content-Encoding != identity`.
- **Não** inverter a ordem de locks em `src/server/profile_hub_avatar_service.py`: `host_sem` DEVE ficar fora de `_GLOBAL_SEMAPHORE`.
- **Não** cachear páginas de anti-bot/challenge como `not_found` (`confirmed_empty=False` obrigatório).
- **Não** colapsar domínios multi-tenant (`github.io`, `blogspot.*`, `vercel.app`, etc.) nem propagar NSFW de pastas genéricas (`Geral`, `General`, `Downloads`, `Extracted`) em `content_safety_service.py`.
- **Não** renomear helpers globais em `src/server/server.py` sem checar `ProfileHubExecutionPort(globals(), ...)`.
- **Não** subir `uvicorn src.server.server:app` esperando `/api/music` sem `IMAGEX_MUSIC_LAB=1` (definido automaticamente apenas em `src/main.py`).
- **Não** alterar sem consentimento escrito: `src/server/smart_shorts_detector.py`, `src/server/profile_hub_comment_pages.py`, `src/server/profile_hub_comments.py`, `src/server/profile_hub_comment_sources.py`, `src/server/profile_hub_watch.py`, nem os extratores estruturais protegidos em `src/server/profile_hub_workers.py`, `src/server/profile_hub_service.py`, `src/server/profile_hub_manifest.py` e `src/server/video_portal_engine.py`.
- **Não** criar novas referências diretas a `os.path.dirname(sys.executable)` para dados graváveis (use `get_app_base_dir()`).
- **Não** enviar URLs de CDNs voláteis/assinadas para o fast-path de `resolve_offline` nem retornar `application/vnd.apple.mpegurl`/HTML com HTTP 200 no fluxo de salvamento offline sem remux via `/api/profile-hub/timeline/offline-mp4` (ver `INV-019` em `docs/architecture/INVARIANTS_AND_ADRS.md`).

## Blast Radius (Quem Depende)
- `src/server/content_safety_service.py` (46 importadores internos) — qualquer mudança afeta rotas, proxies, downloads, Timeline e Music Hub.
- `src/server/connector_registry.py` (23 importadores) — controla roteamento e UI dinâmica por capacidades.
- `src/server/profile_hub_execution.py` (18 importadores) e `src/server/profile_directory_transport.py` (17 importadores).
- `src/server/profile_hub_workers.py` (15 importadores) e `src/server/video_portal_engine.py` (13 importadores).
- Contratos externos rígidos com o frontend e APK Android: headers `X-ImageX-*`, envelope HTTP 403 Safe Mode, `PrivateNetworkAccessMiddleware` (`appassets.androidplatform.net`) e modelos Pydantic `extra="forbid"`.
