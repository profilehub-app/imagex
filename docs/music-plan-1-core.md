# Plano Arquitetural — Music Library Lab (Fase 1: Core)

> **Branch ativa de execução (`feat/music-backend`):**
> - **Branch de trabalho:** `feat/music-backend` (`https://github.com/profilehub-app/imagex/tree/feat/music-backend`, pasta local `ImageX - Music Backend`, partindo da `main` em `845ce12`, commit inicial da branch em `0b0aafb`).
> - **Base já pronta nesta branch:** backend de música isolado (`src/server/music_router.py`, `src/server/music_library.py`, `src/server/music_sources/local.py`, `src/server/music_sources/offline.py`, `src/server/music_sources/youtube.py`, `src/server/music_sources/musicbrainz.py`), catálogo SQLite em `data/music/catalogue.sqlite3` (`PRAGMA application_id = 0x49584D55`, `user_version = 2`), flag obrigatória `IMAGEX_MUSIC_LAB=1`, proteção loopback/same-origin + Safe Mode (`403`), e documentação base em `docs/music-backend-handoff.md`, `docs/music-metadata-plan.md` e `docs/music-experience-roadmap.md`. A UI protótipo antiga não foi portada para esta branch.
> - **Suíte base na branch:** `tests/test_music_library.py`, `tests/test_music_local_import.py`, `tests/test_music_offline.py`, `tests/test_music_router.py`, `tests/test_music_youtube.py` (41 testes unitários/integrados no backend de música; preservar 100% verdes).
> - **Regra de execução:** trabalhar exclusivamente na branch `feat/music-backend` (sem tocar na `main`), preservando todos os testes existentes e acoplando este plano diretamente aos módulos, prefixo `/api/music` e catálogo SQLite já presentes nesta branch.

**Documento:** `docs/music-plan-1-core.md`  
**Branch-alvo:** `feat/music-backend` (base `main`: `845ce12`, base backend: `0b0aafb`)  
**Status:** **Revisado, conciliado com `feat/music-backend` e pronto para execução incremental (`S1` a `S6`)**

## 0. Contexto Comprovado, Revisão Crítica Aplicada e Fronteiras de Isolamento

### O que deve ser preservado sem reimplementação
- O pipeline atual (`POST /api/music/youtube/preview`, `POST /api/music/youtube/offline`, `POST /api/music/tracks`, `POST /api/music/playlists`, `GET/HEAD /api/music/tracks/{id}/audio`, `GET /api/music/tracks/{id}/lyrics`, `POST /api/music/offline/videos/{video_id}`) e o seletor de qualidade `compact` (`128 kbps`), `balanced` (`VBR 2`) e `high` (`VBR 0`) permanecem intactos e retrocompatíveis.
- Diagnóstico real preservado (*XSCAPE*, 17 faixas): *Chicago* foi exportada em MP3 estéreo, 44,1 kHz, ~176 kbps a partir de fonte AAC ~130 kbps. O sistema nunca pode confundir bitrate/codec do arquivo re-encodado com qualidade da fonte.
- O catálogo SQLite `data/music/catalogue.sqlite3` (com `application_id` próprio) é a **única fonte de verdade** no servidor — não criar espelho paralelo em `library_state.json`.

### Correções arquiteturais incorporadas após revisão técnica da `feat/music-backend`
1. **Unificação de rotas e caminhos:** toda nova rota vive sob `/api/music/*` (não `/api/music-lab/*`), todo armazenamento de dados vive sob `data/music/` (não `data/music_lab/`), e todos os novos módulos vivem em `src/server/music_*.py` e `src/server/music_sources/*.py`.
2. **Proteção CSRF/Origin estendida para todos os métodos mutáveis:** o `guard()` em `src/server/music_router.py` passa a exigir `Origin` local válido para `POST`, `PATCH`, `PUT` e `DELETE` (antes exigia apenas para `POST`), mantendo `404` fora de loopback e `403` em Safe Mode.
3. **Prevenção de SSRF no download de capa por URL:** requisições automáticas de capa restringem-se a HTTPS em allowlist explícita (`coverartarchive.org`, `archive.org` e, quando habilitado em modo opt-in, `is1-ssl.mzstatic.com`..`is5-ssl.mzstatic.com`), com limite de tamanho e bloqueio de hosts/IPs privados.
4. **Detecção de letterbox/pillarbox sem falsos positivos em capas escuras:** o portão anti-thumbnail só rejeita por barras pretas quando há **assimetria de borda com contraste real contra o centro** (faixas pretas em apenas um par de lados opostos enquanto o centro tem luminância `>= 25` e o par perpendicular não é preto), evitando rejeitar capas oficiais escuras/pretas legítimas.
5. **Consulta MusicBrainz por edição (e não por faixa) com cache local:** evita estourar o limite de `1 req/s` ao enriquecer álbuns de 17+ faixas, mantendo `lookup_recording(isrc, user_agent)` intacto para retrocompatibilidade.

### Áreas estritamente intocáveis (Hard Constraints)
| Área | Caminhos / Escopo protegido | Regra |
| :--- | :--- | :--- |
| Branch `main` | Histórico e release atual (`845ce12`) | Zero alteração direta |
| Biblioteca principal | `data/albums/`, `data/videos/`, `GalleryView.tsx`, `VideosView.tsx`, `AlbumDetailView.tsx` | Zero escrita, migração ou sobrescrita |
| Timeline | `frontend-mobile-preview/src/components/profile-hub/timeline/ProfileTimelineView.tsx` | Intocável |
| Motor de vídeo & PiP | `frontend-mobile-preview/src/components/video-player/*`, `usePersistentPlayerStore.ts`, `useMiniPlayerStore.ts` | Player de música usa `<audio>` próprio e store isolado |
| Safe Mode | `src/server/content_safety_*.py`, `useContentSafetyStore.ts`, `safeModeRuntime.ts` | Não alterar regras; validar regressão |
| Módulos imutáveis (`PROJECT_RULES.md`) | `smart_shorts_detector.py`, `ShortsView.tsx`, `VideoPlayerModal.tsx`, `profile_hub_comment_*.py`, `SourceComments.tsx` | Imutáveis por regra do projeto |
| Internacionalização (`PROJECT_RULES.md`) | `frontend-mobile-preview/src/i18n/translations.ts` | 100% bilíngue (`pt-BR` e `en-US`) em todo texto visível |

## 1. Arquitetura de Metadados e Capa

### 1.1 Separação de Modelo: Gravação vs. Edição do Álbum

Misturar gravação, edição e posição em playlist num único objeto gera os três bugs clássicos vistos em álbuns como *XSCAPE* (Deluxe, 17 faixas): (1) versões contemporâneas e *Original Versions* colidem sob o mesmo título; (2) participações de uma faixa (*Justin Timberlake* na faixa 17) vazam para o álbum inteiro; e (3) a ordem da playlist sobrescreve o número real da faixa no disco.

O modelo canônico (persistido na migração `user_version = 3` do SQLite `data/music/catalogue.sqlite3`) separa quatro entidades distintas:

```text
MusicReleaseEdition (tabela releases: ex. "XSCAPE (Deluxe)", 2014, 17 faixas)
   └── 1:N ── MusicReleaseTrack (tabela release_tracks: disc_number, track_number)
                  └── N:1 ── MusicRecording (tabela recordings: "Chicago" [2014] != "Chicago (Original Version)")

Playlists (tabelas playlists + entries já existentes na branch)
   └── 1:N ── entries (position independente de track_number)
                  └── N:1 ── tracks / recordings
```

### 1.2 Esquema de Campos Obrigatórios e Opcionais

#### A. `MusicRecording` (a gravação de áudio em si)
| Campo | Tipo | Obrigatório | Regra de negócio |
| :--- | :--- | :--- | :--- |
| `recording_id` | `string` (UUID ou `mbid:<uuid>`) | Sim | Identidade estável da gravação (nunca muda se URL online expirar) |
| `track_id` | `string` ou `null` | Não | Vínculo opcional com a faixa local na tabela `tracks` (`[a-f0-9]{32}`) |
| `title` | `string` | Sim | Título limpo da gravação, sem sufixo redundante de vídeo (`(Official Audio)`, `[HD]`) |
| `version_tag` | `string` ou `null` | Não | Rótulo explícito quando aplicável: `Original Version`, `2014 Version`, `Remix`, `Remaster`, `Live`, `Acoustic`, `Duet` |
| `recording_type` | `enum` | Sim | `studio`, `original_demo`, `remix`, `remaster`, `live`, `acoustic`, `duet`, `unknown` |
| `track_artists` | `string[]` | Sim | Artista(s) principal(is) desta faixa (ex.: `["Michael Jackson"]`) |
| `featuring_artists` | `string[]` | Sim (default `[]`) | Participações apenas desta faixa (ex.: `["Justin Timberlake"]` somente na faixa 17 de *XSCAPE*) |
| `duration_ms` | `number` ou `null` | Não | Duração medida ou confirmada; usada no matching com tolerância ±3000 ms |
| `recording_year` | `number` ou `null` | Não | Ano da gravação original (ex.: demo de 1999), distinto de `release_year` |
| `isrc` | `string` ou `null` | Não | Preencher **somente** se confirmado por fonte autoritativa. Regex `^[A-Z]{2}[A-Z0-9]{3}\d{7}$`. Nunca inferir |
| `source_ref` | `object` ou `null` | Não | Referência opcional da origem (`provider`, `external_id`, `source_url`) |
| `manual_override_fields` | `string[]` | Sim (default `[]`) | Campos travados por edição manual (imunes a re-enriquecimento automático) |

#### B. `MusicReleaseEdition` (a edição específica do álbum)
| Campo | Tipo | Obrigatório | Regra de negócio |
| :--- | :--- | :--- | :--- |
| `release_id` | `string` | Sim | ID da edição (ex.: `mb-release:<uuid>` ou `local-release:<uuid>`) |
| `album_title` | `string` | Sim | Nome do álbum (ex.: `XSCAPE`) |
| `edition_label` | `string` ou `null` | Não | Ex.: `Deluxe`, `Standard`, `Expanded Edition`, `25th Anniversary` |
| `album_artist` | `string` | Sim | Artista canônico do álbum (ex.: `Michael Jackson`, nunca contaminado por `feat.` de uma faixa) |
| `release_year` | `number` ou `null` | Não | Ano de lançamento desta edição (ex.: `2014`) |
| `release_date` | `string` ou `null` | Não | `YYYY-MM-DD` (ou `YYYY`/`YYYY-MM`) quando confirmado |
| `total_tracks` | `number` ou `null` | Não | Total de faixas desta edição (ex.: `17` na Deluxe vs. `8` na Standard) |
| `total_discs` | `number` | Sim (default `1`) | Total de discos da edição |
| `cover_art` | `MusicCoverArt` ou `null` | Não | Capa frontal validada da edição (ver 1.3) |
| `match_confidence` | `number` (`0.0`–`1.0`) | Sim | Confiança do casamento automático |
| `verification_status` | `enum` | Sim | `verified`, `ambiguous`, `unmatched`, `manual` |
| `manual_override_fields` | `string[]` | Sim (default `[]`) | Campos travados por edição manual (imunes a re-enriquecimento automático) |

#### C. `MusicReleaseTrack` (vínculo faixa ↔ edição)
| Campo | Tipo | Obrigatório | Regra de negócio |
| :--- | :--- | :--- | :--- |
| `release_id` | `string` | Sim | Referência à edição do álbum |
| `recording_id` | `string` | Sim | Referência à gravação |
| `disc_number` | `number` | Sim (default `1`) | Número do disco na edição (`>= 1`) |
| `track_number` | `number` | Sim | Posição oficial da faixa no disco (`1..total_tracks`). **Nunca** usar `entries.position` de playlist como `track_number` |

### 1.3 Estratégia de Obtenção, Validação e Embutimento de Capa Frontal

#### Pipeline de resolução
1. **Identificação da edição (`release`)**: consultar **MusicBrainz API** por edição (`release` + `recordings` + `isrcs` + `artist-credits`, exigindo `IMAGEX_MUSICBRAINZ_USER_AGENT`, rate limit `<= 1 req/s` e cache local em `data/music/metadata_cache/`).
2. **Pontuação multi-sinal da edição candidata** (`0.0` a `1.0`):
   - Match de `album_artist` + `album_title` (`+0.30`)
   - Match exato de `total_tracks` (ex.: 17 faixas → favorece *XSCAPE Deluxe* sobre *Standard* de 8 faixas) (`+0.25`)
   - Cobertura de títulos + `version_tag` (`Original Version`) das faixas na ordem (`+0.30`)
   - Proximidade de duração por faixa (desvio médio `<= 3000 ms`) (`+0.15`)
3. **Limiares de decisão**:
   - `>= 0.85` e margem `>= 0.10` sobre o 2º candidato: `verified` (aplica automaticamente).
   - `0.60`–`0.84` ou empate técnico entre edições: `ambiguous` (não inventa tags nem força capa errada; retorna top 3–5 candidatos para confirmação manual).
   - `< 0.60`: `unmatched` (preserva dados confiáveis existentes e libera correção manual).
4. **Busca da capa frontal**:
   - **Prioridade:** capa embutida local → **Cover Art Archive** (`https://coverartarchive.org/release/{mbid}/front-1200` com fallback `front-500`) → **iTunes Search API** somente como fallback opt-in quando CAA retornar `404` e `collectionName` + `trackCount` baterem, registrando sempre a proveniência (`cover_source`).

#### Portão de Rejeição de Miniaturas de Vídeo (`src/server/music_sources/cover_guard.py`)
Nenhuma imagem é aceita como `cover_art` sem passar por 4 filtros usando `Pillow`:
1. **Filtro de origem & anti-SSRF:** bloquear URLs de thumbnails de vídeo (`i.ytimg.com/vi/`, `img.youtube.com/vi/`, `i9.ytimg.com/vi/`), exigir HTTPS sem credenciais e validar host contra allowlist em buscas remotas.
2. **Proporção quadrada:** exigir `abs((width / height) - 1.0) <= 0.08` (rejeita 16:9 e 4:3; aceita recorte quadrado central apenas se `allow_manual_crop=True` no fluxo manual).
3. **Detecção de letterbox/pillarbox sem falso positivo:** medir faixas de 10% nas quatro bordas e região central (60%). Só rejeitar quando **apenas um par de bordas opostas** (topo+baixo OU esquerda+direita) for preto uniforme (luminância média `< 12` e desvio padrão `< 5`) **enquanto** a região central tiver luminância `>= 25` e o par perpendicular não for preto uniforme — preservando capas oficiais escuras/pretas legítimas.
4. **Resolução e tamanho:** exigir `min(width, height) >= 300`; redimensionar se `> 1200 px` e manter arquivo embutido `<= 1,5 MB` em JPEG/PNG.

#### Embutimento nos arquivos com `mutagen` (Subetapa S2)
Usa `mutagen>=1.47.0` em `src/server/music_sources/tagger.py` para gravar tags e capa nativamente com **re-tagging *in-place*** sem recodificar o áudio:

| Container / Codec | Padrão de tags (`mutagen`) | Capa frontal | Campos gravados |
| :--- | :--- | :--- | :--- |
| `.m4a` (AAC / ALAC) | `mutagen.mp4.MP4` (`©nam`, `©ART`, `aART`, `©alb`, `trkn`, `disk`, `©day`, `covr`, `----:com.apple.iTunes:ISRC`) | `MP4Cover` em `covr` | Todos os confirmados; `feat.` em `©ART` apenas nas faixas aplicáveis |
| `.opus` / `.ogg` | `mutagen.oggopus.OggOpus` / Vorbis Comments | `METADATA_BLOCK_PICTURE` (FLAC `Picture`, type `3`) | Todos os confirmados |
| `.mp3` | `mutagen.id3.ID3` (v2.3) | `APIC` (type `3` = Front Cover) | `TIT2`, `TPE1`, `TPE2`, `TALB`, `TRCK` (`n/total`), `TPOS`, `TYER`/`TDRC`, `TSRC` |

### 1.4 Contrato do Fluxo de Correção Manual (rotas reais em `/api/music/metadata/...`)

Todos os endpoints abaixo usam `guard(request)` (loopback, `Origin` obrigatório em métodos mutáveis e bloqueio `403` em Safe Mode):
- `POST /api/music/metadata/search-editions`: busca e pontua até 5 edições candidatas por `album_title`, `album_artist`, `track_count` e faixas observadas.
- `GET /api/music/metadata/releases` e `GET /api/music/metadata/releases/{release_id}`: consulta edições persistidas no SQLite com suas faixas e gravações.
- `PATCH /api/music/metadata/release/{release_id}`: cria/atualiza campos de edição manualmente; adiciona campos alterados a `manual_override_fields` e define `verification_status = "manual"`.
- `PATCH /api/music/metadata/track/{recording_id}`: edita título, `version_tag`, `recording_type`, `track_artists`, `featuring_artists`, `duration_ms`, `recording_year`, `isrc` (regex validado) e posição opcional (`disc_number`/`track_number`), travando campos alterados em `manual_override_fields`.
- `POST /api/music/metadata/release/{release_id}/cover`: aceita upload local (`multipart/form-data`) ou JSON `{"url": "...", "allow_manual_crop": false}`; roda `cover_guard`, persiste em `data/music/covers/<sha256>.<ext>` e vincula à edição.
- `GET /api/music/metadata/covers/{cover_id}`: entrega a capa validada sob as mesmas checagens de segurança e Safe Mode da faixa.
- `POST /api/music/metadata/retag` *(ativado na S2 com `mutagen`)*: re-aplica tags e capa nos arquivos locais sem re-baixar nem re-encodar o áudio.

## 2. Pipeline de Qualidade e Telemetria (Subetapa S2)

### 2.1 Perfis de Qualidade (preservando os 3 existentes + adicionando `source_original`)

| ID do Perfil | Rótulo (`pt-BR` / `en-US`) | Estratégia técnica | Container de saída |
| :--- | :--- | :--- | :--- |
| `source_original` **(novo)** | `Original da fonte` / `Source Original` | Remux / stream copy (`-vn -c:a copy`) sem recomprimir | `.m4a` (AAC/ALAC), `.opus`/`.webm` (Opus), `.flac` |
| `high` *(existente)* | `Alta` / `High` | `libmp3lame -q:a 0` | `.mp3` |
| `balanced` *(existente)* | `Equilibrada` / `Balanced` | `libmp3lame -q:a 2` | `.mp3` |
| `compact` *(existente)* | `Compacta (128 kbps)` / `Compact (128 kbps)` | `libmp3lame -ar 44100 -b:a 128k` | `.mp3` |

> **Pré-requisito de S2 na `feat/music-backend`:** estender `_FORMATS`, `_probe` em `src/server/music_sources/local.py` e a detecção de MIME em `GET /api/music/tracks/{id}/audio` para aceitar `.m4a` (`audio/mp4`) e `.opus` (`audio/ogg` / `audio/webm`) além de `.mp3`, `.flac` e `.wav`.

### 2.2 Regras de Remux (`source_original`) e Fallback Seguro
1. Cliente informa `supported_audio_codecs` detectados via `HTMLAudioElement.canPlayType()`.
2. **Codec suportado:** remux puro (`-vn -c:a copy`, com `-movflags +faststart` para `.m4a`) + tags/capa via `mutagen` (`processing_mode = "stream_copy"`).
3. **Codec não suportado:** fallback explícito para AAC em M4A (`-c:a aac -b:a <max(source_bitrate, 192k)> -movflags +faststart`), registrando `processing_mode = "transcoded_fallback"` e `fallback_reason` (nunca silencioso).

### 2.3 Contrato de Telemetria Honesta (`AudioTelemetry`)
- Campos separados `source: AudioStreamMetrics` (medido antes do encode) e `saved_file: AudioStreamMetrics | null` (medido via `ffprobe` no arquivo final; `null` em Streaming).
- Proibição de fabricar valores: campos ausentes retornam `null` (nunca `0 kbps`).
- Regra rígida de `is_lossless`: somente `{"flac", "alac", "wav", "pcm_s16le", "pcm_s24le", "pcm_f32le", "ape", "wv"}` podem ter `is_lossless = true`; `saved_file.is_lossless` exige `source.is_lossless and saved_file.codec in LOSSLESS_CODECS and processing_mode == "stream_copy"`. AAC, Opus e MP3 **nunca** são marcados como lossless.

## 3. Máquina de Estados: Streaming vs. Offline vs. Exportação + Biblioteca Local (Subetapas S3–S5)

### 3.1 Separação dos Três Modos Operacionais
- **Tocar (Streaming — S3):** `GET /api/music/stream/{track_or_video_id}` resolve stream em memória (`download=False`), faz proxy HTTP com repasse de `Range`/`206 Partial Content` e **zero escrita em disco** (`processing_mode = "stream_only"`, `saved_file = null`). Quando a fonte não permitir áudio isolado, retornar `502`/`503` claro sem prometer fallback oculto. Se a faixa já existir no IndexedDB local do dispositivo, reproduzir direto do `Blob` offline.
- **Salvar Offline (S4):** máquina de estados por faixa (`idle → queued → resolving → downloading → processing → tagging → persisting_client → available_offline` ou `error` retomável individualmente). Persiste `audio_blobs`, `cover_blobs`, `recordings`, `releases`, `liked_tracks`, `user_playlists` e `offline_index` no IndexedDB `imagex_music_offline_v1`.
- **Cache de App Shell no PWA (`frontend-mobile-preview/public/sw.js` — S4):** cache versionado apenas de assets estáticos do build (`/`, `/index.html`, `/assets/*`, manifesto/ícones), com limpeza de caches antigos no evento `activate`, bypass total de `/api/*`, `/ws/*` e requisições com cabeçalho `Range`. Tratar ausência de `navigator.storage.persist()` no iOS/Safari com aviso claro ao usuário.
- **Exportar (S3):** `GET /api/music/tracks/{id}/audio?attachment=true` ou `POST /api/music/export` entrega arquivo com tags + capa embutidas e limpa temporários via `BackgroundTask`.

## 4. Plano de Execução Conciliado com `feat/music-backend`

### 4.1 Subetapas e Lista Exata de Arquivos

| Subetapa | Objetivo testável | Arquivos a criar | Arquivos a alterar (cirúrgico) |
| :--- | :--- | :--- | :--- |
| **S1 — Modelos de Metadados, MusicBrainz/CAA & Portão Anti-Thumbnail** | Separar `Recording` vs `ReleaseEdition` + `ReleaseTrack` (SQLite v3), scoring de edições MusicBrainz + capa CAA, portão anti-thumbnail (`Pillow`) sem falso positivo em capas escuras, endpoints `/api/music/metadata/*` com proteção `Origin` em `PATCH` | `src/server/music_metadata_models.py`, `src/server/music_sources/cover_guard.py`, `tests/test_music_cover_guard.py`, `tests/test_music_metadata_s1.py` | `src/server/music_library.py` (migração `v2→v3`), `src/server/music_sources/musicbrainz.py` (preservando `lookup_recording`), `src/server/music_router.py` (endpoints `/metadata/*` + `Origin` em métodos mutáveis) |
| **S2 — Qualidade `source_original`, `mutagen` & Telemetria** | Remux `-c:a copy` + fallback AAC transparente, `tagger.py` com `mutagen` + `/api/music/metadata/retag`, `ffprobe` real fonte vs. saída, suporte a `.m4a`/`.opus` em `local.py` e `/audio` | `src/server/music_sources/tagger.py`, `src/server/music_sources/telemetry.py`, `tests/test_music_audio_pipeline.py`, `tests/test_music_telemetry.py` | `requirements.txt` (`mutagen>=1.47.0`), `src/server/music_sources/offline.py`, `src/server/music_sources/local.py`, `src/server/music_router.py` |
| **S3 — Streaming Zero-Disco & Exportação Isolada** | Endpoint `/api/music/stream/...` 100% em memória (`Range 206`) + `/api/music/export` com limpeza de temporários e tags/capa embutidas | `src/server/music_sources/stream_proxy.py`, `tests/test_music_stream_export.py` | `src/server/music_router.py` |
| **S4 — Persistência Local (IndexedDB), Biblioteca Offline & App Shell PWA** | Wrapper IndexedDB zero-dependência, stores Curtidas/Playlists/Offline, máquina de estados por faixa e cache estático seguro no `sw.js` | `frontend-mobile-preview/src/types/musicLab.ts`, `frontend-mobile-preview/src/services/musicOfflineDb.ts`, `frontend-mobile-preview/src/services/musicApi.ts`, `frontend-mobile-preview/src/store/useMusicStore.ts`, `scripts/test_music_offline_db_unit.cjs`, `scripts/test_music_playlists_unit.cjs` | `frontend-mobile-preview/public/sw.js` |
| **S5 — Nova UI Contextual do Music Lab** | Player `<audio>` ancorado ao shell, controles Streaming/Offline/Exportar, badge de telemetria honesta, modal de correção manual, views Curtidas/Playlists/Offline com 100% i18n (`pt-BR`/`en-US`) | `frontend-mobile-preview/src/components/music/MusicAudioEngine.tsx`, `MusicTelemetryBadge.tsx`, `MusicMetadataFixModal.tsx`, `MusicLibraryPanels.tsx`, `MusicOfflineQueueDrawer.tsx` | `frontend-mobile-preview/src/i18n/translations.ts`, ponto de entrada isolado no shell da navegação |
| **S6 — Validação Real & Gate de Regressão** | Suíte completa (`pytest` + `*.cjs` + `tsc --noEmit`) + protocolo real com *XSCAPE* (A1–A10) + auditoria de `git diff 845ce12..HEAD` | `scripts/verify_music_acceptance.py` | Nenhum código funcional |

#### Gate obrigatório de `git diff` antes de qualquer commit
Confirmar que `git diff --name-only 845ce12..HEAD` **não contém**:
- `frontend-mobile-preview/src/components/profile-hub/timeline/ProfileTimelineView.tsx`
- `frontend-mobile-preview/src/components/video-player/*`
- `src/server/content_safety_*.py`, `src/server/smart_shorts_detector.py`, `src/server/profile_hub_comment_*.py`
- `frontend-mobile-preview/src/components/profile-hub/AllPlaylistsPanel.tsx`, `PlaylistsSection.tsx`, `AddToPlaylistModal.tsx`
- `frontend-mobile-preview/src/components/views/VideosView.tsx`, `GalleryView.tsx`, `ShortsView.tsx`

### 4.2 Protocolo de Aceitação Real com *XSCAPE* (Michael Jackson — Deluxe, 17 faixas)
Mantidos integralmente os 10 cenários objetivos (`A1` a `A10`):
- **A1:** 17 faixas na ordem oficial; *Chicago* em `track_number = 2` (`2/17`), independente de playlists.
- **A2:** *Chicago* (2014, faixa 2) e *Chicago (Original Version)* (faixa 10) com `recording_id` distintos.
- **A3:** `album_artist = "Michael Jackson"`; `featuring_artists = ["Justin Timberlake"]` somente na faixa 17.
- **A4:** Capa quadrada oficial sem thumbnail de vídeo; tags legíveis em player externo + `ffprobe`/`mutagen`.
- **A5:** Fluxo de correção manual trava `manual_override_fields` e re-etiqueta sem re-baixar áudio.
- **A6:** `source_original` em `stream_copy` com `is_lossless = false` para AAC; MP3 exibe fonte vs. arquivo salvo separadamente.
- **A7:** Streaming com `Range 206` e 0 arquivos criados em disco.
- **A8:** 3 faixas offline + curtida + playlist reordenada tocando no PWA reaberto sem rede e sem PC/backend.
- **A9:** Zero alteração em `data/albums/` e `data/videos/`.
- **A10:** Zero regressão em playlists de vídeo, Timeline, PiP, Safe Mode, i18n (`pt-BR`/`en-US`) e `tsc --noEmit`.

## 5. Decisões Arquiteturais Fechadas
1. **Catálogo SQLite único (`data/music/catalogue.sqlite3`, `user_version = 3`):** sem JSON paralelo no servidor.
2. **Tagging com `mutagen>=1.47.0` (S2):** embutimento nativo e re-tagging *in-place* sem recodificar áudio.
3. **Cache do App Shell no `public/sw.js` (S4):** somente assets estáticos, com limpeza de versões antigas e bypass de `/api/*`, `/ws/*` e requisições `Range`.
4. **Fallback transparente de `source_original` (S2):** remux puro como padrão; fallback AAC sempre rotulado como `transcoded_fallback`.
5. **Resolução de metadados e capa (S1):** MusicBrainz (por edição, com cache local) + Cover Art Archive como fonte primária; fallback iTunes somente opt-in em 404 do CAA; tudo validado pelo portão anti-thumbnail sem falso positivo em capas escuras.
