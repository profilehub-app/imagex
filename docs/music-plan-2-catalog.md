# Plano 2 · Catálogo musical navegável

Proposta para aprovação em `feat/music-backend`, 2 de dezembro de 2026. O produto entra pelo **Profile Hub → Música**. O catálogo responde à pergunta “o que posso descobrir e tocar?”; a biblioteca do Plano 1 responde “o que tenho neste dispositivo ou no servidor?”. Uma edição descoberta pode ser ouvida antes de qualquer importação. A Fase 1 e as provas em aparelho foram reportadas como concluídas na migração. Os critérios abaixo são para a implementação futura.

## 1. Onde encaixar

| Referência inspecionada | Decisão para música |
|---|---|
| `src/server/connector_registry.py` e `integrated_sources_service.py` | Aproveitar descritor + capacidades + registro por ID. O segundo serviço integra URLs de fontes da Timeline e persiste suas escolhas. Registrar provedores musicais em uma fábrica própria, sem inscrever a fonte nos feeds de vídeo. |
| `profile_hub_providers.py` | Seguir a resolução de adaptadores por registro. A seleção de música usa ID explícito e entidades tipadas. URLs externas só entram no importador existente. |
| `gallery_catalog_engine.py` e `forum_board_engine.py` | Separar normalização, busca e detalhe. Replicar os padrões de concorrência limitada e coalescência de buscas idênticas. Cada domínio conserva seus parsers. |
| `src/core/media_classification.py` | O classificador distingue imagem, GIF e vídeo por evidência de mídia. Extrair áudio de um contêiner prova apenas que há áudio. A classificação editorial fica no motor musical. |
| `timelineSourceCapabilities.ts`, `timelineSourceNavigation.ts` | Descritor informa telas e filtros disponíveis. Um dispatcher musical resolve ações por tipo. Evitar código por fonte na view. |
| `timelineBrowse.ts`, `timelineSearch.ts`, `timelineRecommendation.ts` | Usar requisições canceláveis, seções independentes, identidade estável e sinais locais de uso. `TimelinePost`, buckets sociais e pesos de engajamento pertencem à Timeline. |
| `timelineCatalogCache.ts` | Adotar versão de formato, lock de Safe Mode, validação na leitura e escrita serializada. O banco `imagex_timeline_catalog` é exclusivo da Timeline. |

**Base atual.** `GET /api/music/catalog` devolve catálogo local. `music_library.py` verifica `application_id`, aceita `user_version=2` e cria tabelas de metadados com DDL idempotente. O v3 descrito no Plano 1 é histórico. O servidor principal (`src/server/server.py`) e a fábrica HTTPS da LAN (`src/server/music_lan_app.py`) injetam `public_playlist_preview` e `download_public_youtube_audio` no mesmo router. Com `IMAGEX_YOUTUBE_DATA_API_KEY` ausente, `POST /api/music/youtube/preview` chama o leitor público de `music_sources/youtube.py`, que usa o `yt-dlp` já instalado, `extract_flat` e `download=False`. Uma chave já configurada seleciona outro ramo legado. O fluxo normal do Hub deve funcionar com a variável ausente. `MusicLabView.tsx` monta `local-release:<playlist_id>` a partir do preview e há gravações antigas com `source_ref.provider="youtube"`, ID externo nulo e URL de origem. Preservar leitura, ordem, capas e correções desses itens. Não converter os registros em massa.

**Percurso de referência.** `MusicLabView.tsx` lê `preview.items`, preserva a ordem e salva cada faixa pelo serviço existente. O dispositivo lê `/tracks/{id}/audio` e confirma os bytes e o índice no IndexedDB. A capa oficial pode ser resolvida em `/metadata/release/{id}/auto-cover` e vinculada no dispositivo. Streaming usa `/api/music/stream/{id}`. A rede é necessária para buscar conteúdo novo; as cópias concluídas tocam sem o servidor. O preview público atual examina até 51 ocorrências, devolve até 50 e sinaliza `complete=false` quando há mais. A edição de 17 faixas cabe no caminho existente.

## 2. Contrato público v1

Serialização única em JSON snake_case. Modelos Python Pydantic no limite HTTP, com tipos literais e união discriminada. Espelho TS validado contra fixtures do mesmo JSON. Campos com `null` têm chave presente. Coleções vazias são `[]`. Duração em ms inteiros, contagem desconhecida em `null`. Texto externo é texto simples. Nenhum renderer recebe um objeto da biblioteca do provedor.

~~~ts
type Filter = 'all' | 'songs' | 'albums' | 'artists' | 'playlists' | 'podcasts' | 'episodes'
type Kind = 'song' | 'album' | 'artist' | 'playlist' | 'mood' | 'podcast' | 'episode'
type Ref<K extends Kind = Kind> = { provider: string, kind: K, id: string }
type Art = { path: string, role: 'cover' | 'portrait' | 'banner', width: number, height: number }
type Credit = { name: string, artist: Ref<'artist'> | null }
type Card<K extends Kind> = { ref: Ref<K>, title: string, art: Art | null }
type Song = Card<'song'> & { artists: Credit[], featuring: Credit[], version_tag: string | null,
  album: Ref<'album'> | null, duration_ms: number | null, explicit: boolean | null, available: boolean,
  can_stream: boolean, can_save_offline: boolean, can_export: boolean }
type Album = Card<'album'> & { artists: Credit[], release_type: 'album' | 'single' | 'ep',
  edition_label: string | null, year: number | null, track_count: number | null, explicit: boolean | null }
type Artist = Card<'artist'>
type Playlist = Card<'playlist'> & { owner_name: string | null, track_count: number | null }
type Mood = Card<'mood'>
type Podcast = Card<'podcast'> & { publisher: string | null, description: string | null,
  category: string | null, language: string | null }
type Episode = Card<'episode'> & { podcast: Ref<'podcast'>, published_at: string | null,
  duration_ms: number | null, description: string | null, explicit: boolean | null,
  chapters: { start_ms: number, title: string }[], can_stream: boolean, can_save_offline: boolean }
type PodcastDetail = { show: Podcast, episodes: Page<Episode> }
type Item = Song | Album | Artist | Playlist | Mood | Podcast | Episode
type Page<T> = { items: T[], next_cursor: string | null }
type Shelf = { id: string, title: string, eyebrow?: string | null, items: Item[], has_more?: boolean }
type Feed = Page<Shelf>
type Search = Page<Song | Album | Artist | Playlist | Podcast | Episode>
type ArtistDetail = { artist: Artist, banner: Art | null, top_songs: Page<Song>,
  albums: Page<Album>, singles_eps: Page<Album>, related_artists: Page<Artist> }
type AlbumRow = { song: Song, disc_number: number | null, track_number: number | null }
type Entry = { entry_id: string, position: number, song: Song }
type AlbumDetail = { album: Album, release_date: string | null, total_discs: number | null,
  alternate_editions: Album[], tracks: Page<AlbumRow> }
type PlaylistDetail = { playlist: Playlist, description: string | null, entries: Page<Entry> }
type Radio = Page<Song>
type Op = 'home' | 'explore' | 'mood' | 'collection' | 'search' | 'artist' | 'album' | 'playlist' | 'radio' | 'podcast' | 'episode'
type Descriptor = { provider: string, label: string, operations: Op[], filters: Filter[] }
type MediaAccess = { stream_path: string | null, offline_path: string | null,
  export_path: string | null, telemetry_path: string | null, open_at_source: string | null,
  playback_provider: string | null, reason: string | null }
type Issue = { section: string, code: string, retryable: boolean }
type Result<T> = { schema_version: 1, data: T, partial: boolean, issues: Issue[],
  fetched_at: string, freshness: 'fresh' | 'stale' }
~~~

Os tipos acima são também o dicionário de campos dos modelos Python homônimos. `Art.path` é um caminho same-origin sob `/api/music/`. Para gravações usar apenas capa de edição aprovada. `release_type` diferencia singles e EPs dentro da família de lançamentos, inclusive no filtro `albums`. A aba Álbuns da discografia admite apenas `release_type=album`. `available=false` mantém uma faixa musical identificada em sua posição e desativa ações de mídia. A capa pode faltar independentemente da disponibilidade.

~~~python
# Interface proposta em music_catalog_engine.py. PageSpec contém limit e cursor opcional.
# Ctx contém locale, market, escopo de sessão e geração de segurança.
class MusicCatalogProvider(Protocol):
    descriptor: Descriptor
    async def home(self, ctx: Ctx, page: PageSpec) -> Result[Feed]: ...
    async def explore(self, ctx: Ctx, page: PageSpec) -> Result[Feed]: ...
    async def collection(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Item]]: ...
    async def mood(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Playlist]]: ...
    async def search(self, ctx: Ctx, q: str, filter: Filter, page: PageSpec) -> Result[Search]: ...
    async def artist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[ArtistDetail]: ...
    async def artist_section(self, ctx: Ctx, id: str, section: ArtistSection,
                             page: PageSpec) -> Result[Page[Item]]: ...
    async def album(self, ctx: Ctx, id: str, page: PageSpec) -> Result[AlbumDetail]: ...
    async def playlist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[PlaylistDetail]: ...
    async def radio(self, ctx: Ctx, song_id: str, page: PageSpec) -> Result[Radio]: ...

# Capacidade opcional registrada apenas em adapters de programas falados.
class PodcastCatalogProvider(Protocol):
    async def podcast(self, ctx: Ctx, id: str, page: PageSpec) -> Result[PodcastDetail]: ...
    async def episode(self, ctx: Ctx, id: str) -> Result[Episode]: ...
~~~

Na implementação Python, declarar os DTOs concretos abaixo como modelos Pydantic. As especializações de `Page` e os campos usam o mesmo dicionário TS acima. Exemplo de declaração dos modelos compostos (os primitivos Song, Album, Artist, Playlist e Mood têm os campos e refs tipadas da tabela de tipos):

~~~python
T = TypeVar("T")
Filter = Literal["all", "songs", "albums", "artists", "playlists", "podcasts", "episodes"]
ArtistSection = Literal["top_songs", "albums", "singles_eps", "related_artists"]

class Page(BaseModel, Generic[T]):
    items: list[T]
    next_cursor: str | None

class Shelf(BaseModel):
    id: str
    title: str
    eyebrow: str | None = None
    items: list[Song | Album | Artist | Playlist | Mood | Podcast | Episode]
    has_more: bool = False

Feed = Page[Shelf]
Search = Page[Song | Album | Artist | Playlist | Podcast | Episode]
Radio = Page[Song]

class ArtistDetail(BaseModel):
    artist: Artist
    banner: Art | None
    top_songs: Page[Song]
    albums: Page[Album]
    singles_eps: Page[Album]
    related_artists: Page[Artist]

class AlbumRow(BaseModel):
    song: Song
    disc_number: PositiveInt | None
    track_number: PositiveInt | None

class Entry(BaseModel):
    entry_id: str
    position: PositiveInt
    song: Song

class AlbumDetail(BaseModel):
    album: Album
    release_date: str | None
    total_discs: PositiveInt | None
    alternate_editions: list[Album] = []
    tracks: Page[AlbumRow]

class PlaylistDetail(BaseModel):
    playlist: Playlist
    description: str | None
    entries: Page[Entry]
~~~

O discriminador da união está em `ref.kind`. Em Pydantic usar discriminador callable com tags ou refs com `kind: Literal[...]` em cada variante. Em TS usar type guards por `ref.kind` ao estreitar a união. Não depender de discriminador de primeiro nível inexistente. Uma fixture de cada variante deve atravessar validação Python e leitura TS preservando nulos, proveniência e posições.

Registro injetado em `create_music_router` → engine seleciona descritor → provedor normaliza → engine valida classificação, limites e DTO → router serializa. Operação ausente dá erro de capacidade. Um segundo adapter precisa passar a mesma suíte de contrato com uma fonte fictícia, inclusive IDs homônimos entre fontes. Os componentes e o roteador HTTP permanecem genéricos.

**Identidade e reprodução.** A chave externa é a tupla completa `(provider,kind,id)`. A fila duplica ocorrências por `entry_id`. Uma projeção local relaciona a tupla de faixa a `recording_id`, e a de edição a `release_id`. Reconciliar primeiro pelo vínculo existente, depois por ID externo exato ou por ID extraído de uma URL histórica validada. Em ambiguidade conservar as duas gravações e abrir correção manual. Título, índice da lista e nome de artista nunca são chaves. A relação de edição conserva número de disco/faixa e `manual_override_fields`. Candidatos de outras fontes passam pelo matching do Plano 1.

**Ponte para o Plano 1.** Um serviço de ações no backend resolve uma `Ref<'song'>` já classificada em destinos same-origin de streaming, telemetria e operações de arquivo. Para a gravação pública identificada pelo motor atual, streaming usa `/stream/{id_de_11_caracteres}`; um blob do servidor usa `/tracks/{track_id}/audio`. Offline delega ao serviço usado por `/youtube/offline`, export ao de `/export`, com os mesmos perfis, contexto de edição, sem duplicar o pipeline. Provedor futuro pode anunciar só leitura. A UI decide pela capacidade, sem fabricar URL do YouTube. Ao salvar, vincular a identidade persistida devolvida ao ID usado por curtidas, fila e histórico em transação idempotente. Para o dispositivo, concluir apenas depois do commit dos bytes e do índice no IDB.

## 3. Evidência obrigatória para publicar

| Entrada | Decisão |
|---|---|
| Registro tipado como música, ID válido, crédito e evidência de áudio editorial (p.ex. `MUSIC_VIDEO_TYPE_ATV` ou faixa identificada no detalhe oficial da edição) | Emitir `song`. Se faltarem marcadores na Home ou rádio, resolver por ID em dado musical tipado e confirmar antes de emitir. Evidências negativas explícitas prevalecem. |
| Clipe oficial, vídeo de usuário, live em vídeo, Short, ID isolado, snippet da Data API, canal com “Topic” ou apenas título coincidente | Omitir. Um clipe com contraparte musical pode apontar para a gravação apenas após validar o ID distinto da contraparte. Live em áudio pode ser uma gravação com versão preservada. |
| Card de lançamento tipado | Confirmar pelo detalhe de edição. Exigir identidade editorial, crédito do lançamento, tipo, lista coerente e nenhuma evidência de vídeo/mistura. Checar a coleção inteira antes de rotular como álbum, inclusive antes da primeira página de resultados. Cachear a decisão por edição. Se o limite de verificação impedir a confirmação, omitir a edição. |
| Playlist ou link `list=` | Usar identidade de playlist. Quando a página pública ou uma edição já vinculada comprovar a identidade editorial, abrir a edição. Prefixo, capa e número de faixas isolados são insuficientes. |
| Playlist mista ou parcialmente legível | Manter apenas faixas comprovadas em uma **playlist**, conservar posição de origem e repetidas, informar omissões em `issues` e contagem musical desconhecida até completar a verificação. Coleção sem música comprovada fica fora das prateleiras. Resultado com incerteza não ganha página de álbum. |
| Importação legada/genérica | Leitura local preserva entidades e downloads existentes. Nova importação pelo Hub passa pelo mesmo classificador. Material legado sem evidência fica acessível na biblioteca local com origem/edição a confirmar, fora da discografia verificada. Uma correção pertence à edição selecionada. |

Validar metadados em lote com orçamento por chamada. Se esgotar, emitir seção parcial com o que foi confirmado. A classificação não escreve em `data/albums`, `data/videos` ou playlists sociais. `cover_guard.py` conserva o veto a thumbnails de vídeo. Exibir placeholder enquanto não houver capa vinculada e validada. Retrato e banner tratam-se como papéis separados e jamais alimentam tags, lockscreen ou capa de edição.

## 4. Primeiro adapter · YouTube Music

O adapter usa o leitor público do Music Lab, a biblioteca instalada `yt-dlp`, o cliente HTTP existente e o SQLite musical. Os métodos abaixo são responsabilidades novas do IMAGEX. A enumeração de playlists públicas já existe; a cobertura das páginas editoriais de Início, Explorar e Artista exige prova por operação. O projeto upstream documenta busca no YouTube Music e avisa que a leitura plana pode omitir metadados. [Documentação do extrator](https://github.com/yt-dlp/yt-dlp)

| Operação | Extração e normalização |
|---|---|
| Início | Compor histórico, curtidas e recomendações locais. Acrescentar prateleiras editoriais quando a página pública fornecer itens musicais identificáveis. Sem prateleira remota, a biblioteca e o ranking local seguem utilizáveis. |
| Explorar | Indexar edições confirmadas por data, gênero e humor de procedência conhecida. Para Paradas, ler página pública com mercado/período explícitos. Onde só houver sinais locais, rotular “Em alta na sua biblioteca”. |
| Busca | Unir índice do catálogo local com a busca pública musical do extrator existente. Validar os campos efetivamente expostos na versão instalada; classificar candidatos por evidência e aplicar filtros antes de paginar. Para podcasts, consultar o índice de feeds. |
| Artista | Abrir página musical pública por ID estável e projetar seções identificadas. Complementar com edições e créditos locais confirmados. Ausência de banner, top ou artistas relacionados tem estado parcial próprio. |
| Álbum e playlist | Partir do preview público do Lab, validar edição/ordem e reaproveitar vínculos, capa e correções do Plano 1. Para coleções longas, consumir lotes verificáveis até a última ocorrência. |
| Relacionados / rádio | Classificar candidatos da mesma gravação-semente por artista, gênero, relações editoriais públicas e sinais locais (§8, R1). Excluir a semente e deduplicar gravações. “Iniciar rádio” congela a ordem da sessão. |

Idioma e mercado acompanham a consulta. Fazer a prova com instalação limpa das dependências atuais, sem contas conectadas, cookies externos ou chave de provedor. Em indisponibilidade de página pública, indicar a operação afetada e preservar resultados locais.

**Home local.** Um compositor no cliente lê `useMusicStore` após hidratação e monta, nesta ordem, Continuar ouvindo, Salvos offline, Suas playlists e a composição personalizada da seção 8, com prateleiras editoriais remotas. O SQLite é a origem dos itens do servidor; curtidas, playlists do usuário e cópias offline no IDB continuam com a semântica do Plano 1. A store e as tabelas atuais não expõem histórico de escuta. Acrescentar por migração aditiva do IDB `listening_history` indexado por gravação (posição, última escuta, duração, concluída). Registrar após 10 s de áudio efetivo ou fim de faixa mais curta, checkpoint a cada 15 s e ao pausar; limitar a 100 entradas, uma por gravação. Continuar mostra até 12 incompletas mais recentes; ocultar seção vazia. Escuta, likes, busca anterior e IDs de playlist pessoal ficam no dispositivo. Nenhum POST remoto para personalizar a Home.

## 5. HTTP e limites

Manter `GET /api/music/catalog` intacto. Novas rotas abaixo relativas a **`/api/music/catalog/v1`**. Todas chamam o mesmo `guard(request)` do router de música, inclusive destinos de imagem e ação. `p` é o ID de provedor registrado (inicial `youtube_music`); `id` é opaco, estável, seguro para um segmento (1–256 caracteres URL-safe após mapeamento pelo adapter). Nenhuma rota aceita host, caminho de arquivo ou URL arbitrária.

| Método e caminho | Entrada | Sucesso 200 |
|---|---|---|
| GET `/providers` | sem parâmetros | `Result<{providers:Descriptor[]}>` |
| GET `/{p}/home` | página | `Result<Feed>` (página de prateleiras) |
| GET `/{p}/explore` | página | `Result<Feed>` |
| GET `/{p}/collections/{id}` | página | `Result<Page<Item>>` (expansão “Mostrar tudo” de prateleira com `has_more=true`) |
| GET `/{p}/moods/{id}` | página | `Result<Page<Playlist>>` |
| GET `/{p}/search` | `q`, `filter` e página | `Result<Search>` |
| GET `/{p}/artists/{id}` | página inicial | `Result<ArtistDetail>` |
| GET `/{p}/artists/{id}/{section}` | página; section = `top_songs,albums,singles_eps,related_artists` | `Result<Page<Song/Album/Artist>>` conforme seção |
| GET `/{p}/albums/{id}` | página das faixas | `Result<AlbumDetail>`, cabeçalho estável |
| GET `/{p}/playlists/{id}` | página de entradas | `Result<PlaylistDetail>`, cabeçalho estável |
| GET `/{p}/radio/{id}` | ID de música e página | `Result<Radio>` |
| GET `/{p}/podcasts/{id}` | página de episódios | `Result<PodcastDetail>` |
| POST `/podcasts/feeds` | `{feed_url}` (HTTPS validado contra SSRF/XXE) | `201 Result<PodcastDetail>` (adiciona e indexa feed RSS público do usuário) |
| GET `/{p}/episodes/{id}` | ID de episódio | `Result<Episode>` |
| GET `/{p}/episodes/{id}/actions` | sem corpo | `Result<MediaAccess>`. Destinos protegidos de P1 na seção 8. |
| GET `/{p}/art/{id}` | ID de imagem editorial previamente registrada | Bytes de retrato/banner validados, MIME de imagem, no-store. Capa usa a rota de covers do Plano 1. |
| GET `/{p}/songs/{id}/actions` | sem corpo | `Result<MediaAccess>`. Destinos internos são same-origin. Abrir na origem usa link HTTPS validado de navegação externa. |
| POST `/{p}/songs/{id}/offline` | corpo de arquivo abaixo | Resposta de `saveYoutubeOffline` do Plano 1 (track local com `id`, `source_id` e `telemetry`); baixar bytes em `GET /api/music/tracks/{id}/audio` e confirmar IDB |
| POST `/{p}/songs/{id}/export` | mesmo corpo | Binário de áudio com MIME correto e `Content-Disposition: attachment`, limpeza do temporário ao finalizar |

Corpo de arquivo: `{"quality":"source_original","supported_audio_codecs":["audio/mp4; codecs=\"mp4a.40.2\""],"recording_id":null,"release_id":null}`. Qualidades do Plano 1. IDs locais opcionais exigem associação validada à faixa/edição. Quando houver track local, exportar pelo fluxo existente com autocontexto. Sem track local o serviço delega exportação temporária pela origem confirmada. Ação de descoberta, incl. resolver destinos, jamais baixa áudio. Em todas as projeções uma faixa sem mídia resolvida pode ter capacidades falsas.

Página aceita `locale=pt-BR|en-US` (padrão pt-BR), `market` ISO alpha-2 ou ZZ (padrão ZZ), `limit=1..50` (20), `cursor` opcional até 512 caracteres. Home/Explore limitam prateleiras a 12 por página e cards a 20 por prateleira; aplicar teto efetivo e expor continuação das demais prateleiras. Artista inicial entrega até `limit` de cada seção, com cursores próprios consumidos na rota da seção. Busca exige `trim(q)` 1–160 caracteres; filtro padrão `all`. `fetched_at` em UTC RFC 3339. Exemplo vazio legítimo para `GET /api/music/catalog/v1/youtube_music/search?q=XSCAPE&filter=albums`:

~~~json
{"schema_version":1,"data":{"items":[],"next_cursor":null},"partial":false,"issues":[],"fetched_at":"2026-12-02T12:00:00Z","freshness":"fresh"}
~~~

Erro novo de domínio segue o formato FastAPI `{"detail":"catalog_rate_limited"}`. Cliente decodifica status e detail; validação FastAPI pode devolver lista em `detail`. `401 lan_token_required` pede pareamento, `403 music_unclassified_in_safe_mode` fecha a experiência, `403 local_origin_required` recusa origem, `404` do guard preserva ocultação. Outros códigos: 404 `catalog_not_found` (provedor/entidade), 409 `catalog_capability_unavailable`, 410 `catalog_cursor_expired` (recomeçar lista), 422 `catalog_invalid_argument` inclusive cursor fora de contexto, 429 `catalog_rate_limited` + `Retry-After`, 502 `catalog_upstream_invalid`, 503 `catalog_provider_unavailable`, 504 `catalog_timeout`. Página inacessível anonimamente retorna `source_not_public` no fluxo de importação, sem acionar pareamento. Resultado parcial é 200 com `partial=true`, seções utilizáveis e issues como `{"section":"trending","code":"catalog_timeout","retryable":true}`. Falha total sem snapshot dá erro, nunca lista vazia de sucesso.

**Detalhes de integração.** O endpoint de export atual exige um `track_id` local. Para faixa apenas descoberta, C3 deve ligar a aquisição temporária autorizada ao `export_audio` já usado pelo router, com o mesmo slot de export, cancelamento e limpeza também na desconexão. Até essa ponte passar na prova real, anunciar `can_export=false` para esse caso. Para artistas e listas editoriais, IDs de arte e categoria têm mapping reproduzível ou recuperável em sessão nova; imagem expirada vira placeholder, sem invalidar a página. Para playlist sem ref de item estável da fonte, derivar `entry_id` da ref da lista, posição de origem e ID de faixa no snapshot. Numa playlist pessoal, usar sempre o ID durável da entrada existente.

**Limite operacional da validação.** Um card de álbum/playlist só pode ser publicado após a decisão do classificador. Pré-validar em lotes com teto de 8 detalhes adicionais por chamada HTTP, compartilhados entre seções, atendendo primeiro o conteúdo visível e usando cache de decisões por ref. Ao exceder o orçamento, marcar `catalog_validation_limit` e oferecer continuação/retry explícito. Evitar uma consulta por faixa quando o próprio detalhe editorial já oferece os dados. Retrato e banner validados passam por limite proposto de 2 MiB e 8 megapixels; servir apenas JPEG/PNG/WebP decodificado e reencodado no servidor.

## 6. Cache, paginação e barreiras

1. Cache LRU em RAM no backend, até 128 snapshots e 16 MiB por processo; chave = versão, provedor, escopo, locale, mercado, operação, entidade/consulta normalizada, filtro e tamanho. TTL proposto: 10 min Home/Explore, 5 min busca, 30 min detalhes, 2 min rádio. Cachear negativos definitivos por 30 s. Em falha transitória aceitar snapshot público até 1 h de idade com indicação `stale`. Falha de acesso ou Safe Mode impede servir snapshot.
2. Onde a página pública ou o extrator expõe apenas uma janela, normalizar janela limitada uma vez e paginar snapshot imutável no servidor. Orçamento inicial 100 itens por coleção/busca, 50 por rádio, 12 prateleiras por janela. Cursor aleatório referencia snapshot, offset, rota/seção, escopo, parâmetros e geração por 10 min. Reter snapshot enquanto houver cursor válido, sujeito ao teto LRU; evicção gera 410. Teto alcançado com origem possivelmente maior: `partial=true`, issue `catalog_window_limit`, sem cursor fictício. Quando existir continuação pública confiável, guardar token upstream no servidor. Última página usa `null`. Não repetir resultado vazio em loop.
3. Coalescer requisições idênticas; até 2 chamadas concorrentes por provedor/escopo, 8 na fila, excedente 429. Extração síncrona em executor limitado, conexão 3 s, leitura 6 s, orçamento de resposta 12 s, segurar slot até o worker terminar. No máximo uma segunda tentativa transitória dentro do orçamento. Honrar `Retry-After`; suspender a fonte durante o intervalo e indicar quando tentar novamente. Em 5xx sem cabeçalho, atraso 0,5–1 s com jitter. Sem retries de autenticação ou de escrita automática. Descartar resultado atrasado após cancelamento/lock.
4. Cliente: cache por sessão com a mesma chave, dedupe de promises, `AbortController` + geração na troca de filtro. Snapshot IDB opcional **de descoberta pública** em DB musical transitório separado, formato v1, no máximo 20 primeiras páginas/2 MiB por 24 h, sem queries de busca, rádio, credenciais nem cursores. Offline marcado e somente leitura. Na abertura restrita do PWA sem hidratação de segurança, mostrar exclusivamente biblioteca do dispositivo, sem consultar snapshots remotos. Salvos, capas e bytes do Plano 1 não participam da evicção. SW continua com bypass de API e Range.
5. Router montado conforme `IMAGEX_MUSIC_LAB` e configuração do servidor musical. Revalidar o guard antes de acessar cache/fonte e antes de entregar resultado. Na LAN usar apenas o app HTTPS privado com pareamento/cookie atual. Safe Mode invalida geração, cancela downloads pendentes do catálogo, descarta caches transitórios e recusa novos acessos. Bloquear leitura de dados musicais já hidratados na UI ao receber lock; reconexão aguarda status antes da descoberta. Sem purge da biblioteca adquirida pelo usuário. Nenhum resultado musical entra em cache ou playlist de vídeo.
6. Para arte editorial resolver IDs emitidos pelo motor; allowlist HTTPS específica da fonte, validação de destino em cada redirecionamento antes da conexão, limites de bytes/pixels/MIME, credenciais ausentes e fallback por papel. Nunca promover banner/retrato a artwork oficial. Logs agregam operação, latência, hit/miss e motivo de omissão; omitir cookies, URLs assinadas e texto de busca.

## 7. Marcos e prova de aceitação

| Marco | Criar ou alterar na implementação | Saída verificável |
|---|---|---|
| C1 · modelos e registro | Criar `src/server/music_catalog_models.py`, `music_catalog_engine.py` no mesmo diretório e `frontend-mobile-preview/src/types/musicCatalog.ts`, testes `tests/test_music_catalog_contract.py` | Provedor fake e fixtures JSON cruzam as duas linguagens. Coleções mistas, homônimos, duplicatas de playlist e conflito de evidência têm decisão determinística. |
| C2 · fonte real | Criar `src/server/music_sources/youtube_music_catalog.py` e `tests/test_youtube_music_catalog.py` reutilizando a instalação musical existente | Provar as operações sem chave externa nos dois pontos de entrada e identificar seções editoriais incompletas por fonte. |
| C3 · HTTP e ações | Criar `src/server/music_catalog_router.py`, `tests/test_music_catalog_router.py`; compor dentro de `music_router.py` usando o guard e serviços existentes; extrair delegação de arquivo se necessário | Testar origem, pareamento, lock durante fetch, recusa de art inválida, 410, 429, 502, resultados parciais e ausência de escrita ao navegar/tocar. |
| C4 · cliente e legado | Criar `services/musicCatalogApi.ts`, `musicCatalogCache.ts`, `musicHome.ts` sob `frontend-mobile-preview/src`; adaptar `musicOfflineDb.ts`, `musicReleaseMerge.ts`, `useMusicStore.ts` e o fluxo de importação em `MusicLabView.tsx` | Histórico e aliases via upgrade aditivo. Repetir importação e alternar offline sem duplicar gravações ou apagar capa, vínculos e edições corrigidas. |
| C5 · homologação | Futuro roteiro opt-in `scripts/verify_music_catalog_live.py` e fixtures sanitizadas próprias. Executar na branch com ambiente descartável de música e Safe Mode nos dois estados | Guardar data, Python/versão do extrator, mercado, idioma, operação, IDs de teste, duração, contagem aceita/omitida, paginação e motivo de falha. Não guardar credenciais nem resposta bruta pessoal. |

**Roteiro ao vivo** (planejado). Começar anônimo com `locale=pt-BR&market=BR`. Repetir busca em en-US mantendo mercado. Anotar IDs devolvidos para encadear as chamadas; não fixar ranking nem contornar indisponibilidade regional.

| Consulta ou gesto | Critério de aprovação |
|---|---|
| `/providers`, `/{p}/home` e seguimento do cursor | Descritor coerente, ao menos uma seção musical real, cursores finitos; repetir página conserva ordem/IDs. Home local ainda existe se fonte cair. |
| `/{p}/explore` e abrir um humor | Lançamentos confirmados, em alta com procedência, categoria que abre playlists musicais. Registrar seção ausente/restrita como cobertura parcial; fixture não substitui prova real pendente. |
| Buscar “Michael Jackson” e “XSCAPE” em Todos e nos quatro filtros musicais, além da busca de programa e episódio da seção 8 | Tipos de todas as respostas respeitam o filtro; Todos só inclui entidades permitidas. Abrir artista pelo ID encontrado, conferir músicas, álbuns, singles/EPs e relacionados. |
| Na discografia abrir XSCAPE e sua edição de 17 faixas | Diferenciar Standard e edição longa. Conferir Chicago na 2, Chicago (Original Version) na 10 e Justin Timberlake só na 17 da edição de referência. Verificar capa oficial ou placeholder honesto. Ausência regional da edição fica registrada como prova ao vivo pendente. |
| Abrir playlist musical real, depois uma mista; rádio de Chicago | IDs de entrada e posições sobrevivem à segunda página. Mista nunca vira álbum. Rádio toca só faixas elegíveis; editar a fila conserva ordem e separa sugestões de itens já aceitos. |
| Aba fechada durante busca, servidor indisponível e Safe Mode durante resposta | Nenhum resultado obsoleto reaparece. 401 oferece pareamento, 403 limpa a sessão, perda de rede mantém biblioteca local e não dispara download. |
| Regressão Plano 1 | Suítes existentes `tests/test_music_*.py`, `scripts/test_music_*_unit.cjs`, typecheck; testar streaming com Range 206, export com contexto, iPhone offline → online → offline com 17 faixas, A9 sem mudanças em bibliotecas de mídia e A10 com playlists de vídeo, Timeline, PiP, Safe Mode e i18n. |

Critério transversal: importar e tocar a edição de referência com a configuração normal do Lab, sem chave externa. Em todas as telas, manter a distinção entre descoberta de metadados, reprodução e cópia confirmada no dispositivo.

## 8. Produto completo · fontes de áudio, transferência, podcasts e personalização

O registro distingue descoberta editorial, importação de lista, resolução da gravação e reprodução. Cada ocorrência conserva origem e posição; o resolvedor associa a gravação local ou pública que efetivamente tocará. O frontend usa somente o contrato do IMAGEX.

| Caminho de produto | Descoberta e importação | Áudio e offline no IMAGEX |
|---|---|---|
| Arquivos pessoais e biblioteca existente | Indexar gravações, edições e artistas no SQLite musical. Oferecer busca, detalhe e correspondências por identidade. | Player, seek, EQ, offline e export do Plano 1. Reutilizar a cópia já presente no aparelho. |
| Spotify · adapter a implementar | Ler a página pública da playlist ou sua apresentação pública incorporada. Extrair as linhas publicadas, ordem, título, artista e duração. Na pesquisa deste plano, uma playlist pública expôs 50 linhas numeradas. A prova de lista longa deve confrontar o resultado com o total conhecido da origem; uma janela visível não comprova a enumeração inteira. [Playlist pública examinada](https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M) | Associar cada linha a uma gravação já disponível ou a um resultado público musical confirmado pelo motor do Lab. Informar a origem efetiva do áudio; em empate de versões, oferecer revisão mantendo a ocorrência na lista. |
| YouTube Music · fluxo existente | Colar link público de álbum ou playlist, usar `public_playlist_preview` no backend e a edição vinculada para ordenar faixas e obter capa. | Tocar pelo stream do IMAGEX ou escolher Salvar offline e reutilizar o pipeline atual de áudio, capa e IndexedDB. |
| Podcasts | Indexar RSS públicos de editores em um catálogo inicial de feeds e permitir acrescentar um feed por link. Busca encontra programas e episódios dos feeds indexados. | Usar o enclosure publicado pelo editor e a identidade programa/GUID para streaming, progresso e cópia local. [Estrutura de feeds e episódios](https://podcasters.apple.com/support/823-podcast-requirements) |

### I1 · Colar link e trazer a lista inteira

1. Receber link público de Spotify ou YouTube Music, normalizar o ID e validar o destino inclusive em links curtos. Para álbum, abrir a edição; para playlist, oferecer a prévia em ordem e o destino “Nova playlist no IMAGEX”. Se a página não disponibilizar a lista anonimamente, explicar isso e manter o campo de link disponível.
2. Primeira página habilita prévia e confirmação. Após confirmar, criar imediatamente **uma** playlist pessoal e mostrar linhas conforme chegam. Separar enumerar entradas, identificar gravações e preparar offline. Para importação completa usar paginação própria até término da fonte; o teto de 100 itens do browse e o de 50 itens devolvidos no preview público do Lab não constituem término de importação. Processar em lotes de até 50, com checkpoints e pausa explícita por quota. Preservar duplicatas e posições, inclusive itens locais da fonte, removidos, indisponíveis e episódios. Um episódio aparece como tal no relatório e pode ser salvo em Podcasts; uma linha de vídeo comum fica sinalizada fora da playlist musical executável.
3. Para cada ocorrência, preservar versão do título, artistas principais e convidados, álbum/edição, ISRC e duração quando disponíveis. Prioridade de vínculo: escolha manual anterior para a mesma origem, ID canônico exato, ISRC + crédito/versão compatíveis, depois título/versão + artistas + duração dentro de 3 s. A última combinação propõe revisão se houver dúvida sobre edição. Empate, live versus estúdio ou remaster divergente pedem confirmação. Uma linha sem match permanece no lugar e oferece “Escolher gravação” ou associar arquivo. “Chicago” e “Chicago (Original Version)” são uma prova obrigatória.
4. Idempotência por perfil + chave de operação + ID de ocorrência. Quando a origem não tem ID de ocorrência, usar revisão da playlist + posição. Duplo clique e retry reaproveitam job e lista. Ao receber 429, respeitar Retry-After e persistir checkpoint. Se a lista deixar de estar pública, pausar no último checkpoint e permitir nova tentativa com o link. Revisão da origem alterada entre páginas exige reenumerar em área de trabalho temporária e reconciliar antes de publicar a ordem final. Sem revisão fornecida, conferir contagem e sequência de IDs em segunda leitura antes de atestar completude. Atualizar importação existente exibe prévia de diferenças; reordenação/remoção manual local tem precedência e duplicatas ambíguas vão para revisão.
5. Seleção “Salvar disponíveis neste dispositivo” inicia apenas as cópias elegíveis, após confirmação. Marcar salva depois de verificar integridade e concluir transação de bytes + índice. Ao cancelar, conservar a parte já importada com contagem e oferecer continuar. Uma exclusão de importação e uma exclusão da playlist são ações distintas. Após fechar o app a importação no servidor pode continuar enquanto o PC estiver disponível; transferência de bytes para o telefone retoma na próxima abertura se o SO suspender o app.

**Contrato e persistência propostos.** Sob `/api/music`, manter o guard de música, isolamento do job por sessão/dispositivo do IMAGEX e Origin nos métodos mutáveis. O pareamento HTTPS do iPhone protege a conexão com o PC. O leitor da origem recebe apenas o link público normalizado.

| Método e caminho | Contrato |
|---|---|
| POST `/imports/preview` | `{url}` → `{preview_id,provider,title,total_hint,items,access,expires_at}`. `access` indica `public`, `partial` ou `unavailable`. Prévia temporária, sem escrita na playlist. |
| POST `/imports` | `{preview_id,request_id}` → 202 `{job_id,import_id,revision,state}`. A primeira transação IDB no cliente associa `import_id` a uma playlist do dispositivo; um novo polling usa o mesmo vínculo. |
| GET `/imports/{job_id}?cursor=…` | Estado, revisão, `seen,total_hint,enumeration_complete,matched,review,unavailable`, página de ocorrências e `next_cursor`. Item inclui `origin_entry_id,position,kind,metadata,match_status,candidates,selected_ref,actions`. Separar falha de página de coleção vazia. |
| PATCH `/imports/{job_id}/entries/{entry_id}` | `{selected_ref,expected_revision}`; aceitar apenas candidato autorizado ou item pessoal do mesmo perfil. Conflito de revisão 409, recarregar antes de reaplicar escolha. |
| POST `/imports/{job_id}/resume` · POST `/imports/{job_id}/cancel` | Comandos idempotentes, 200 com estado corrente; após cancelamento descartar páginas atrasadas. 401 significa pareamento IMAGEX pendente. Página que exige login retorna 403 `source_not_public`; falha temporária retorna 503 com opção de tentar novamente. |

SQLite musical guarda job, checkpoint, revisão e manifesto por titular em tabelas aditivas. IDB ganha `import_links` e projeções por ocorrência; a transação que confirma uma página também avança seu cursor local. Para referência sem gravação, ampliar a entrada pessoal para união `resolved | pending_match | unavailable`, compatível com entradas v1 com `recording_id`. O terminal “completo” exige fim confirmado pela origem e todas as ocorrências contabilizadas. O estado offline é independente por dispositivo. Um manifesto no PC não constitui download no telefone.

### P1 · Podcasts como destino de primeira classe

Filtros e DTOs da seção 2 incluem `podcast` e `episode`. Programa tem editor, descrição, categoria, idioma, capa e ref; episódio tem ref do programa, GUID interno, data de publicação, duração opcional, descrição, classificação explícita conhecida/desconhecida e ações de mídia. Manter capítulos apenas quando fornecidos pelo editor. No adapter, busca por nome/tema consulta programas e episódios dos feeds públicos indexados; distinguir “no catálogo” e “nos programas seguidos” na resposta, aceitando indisponibilidade parcial de fonte. Busca agregada `GET /api/music/catalog/v1/search?q=...&filter=...&cursor=...` usa as mesmas regras de locale/mercado/limite de §5. Distribuir por provedores habilitados com aquele filtro, intercalar por relevância e identidade confirmada, manter cursores por origem no servidor. Retornar `Result<Search>`; em falha de uma fonte devolver issues com o nome da fonte. Os endpoints por provedor continuam disponíveis.

Fazer atualização condicional de feed por ETag/Last-Modified, validar XML com entidades externas desativadas, verificar tamanho, tipo e destino de feed, redirecionamentos e enclosure. Ações retornam caminhos fechados: GET/HEAD `/catalog/v1/{p}/episodes/{id}/stream` responde com Range onde suportado; GET `/catalog/v1/{p}/episodes/{id}/offline` entrega bytes autorizados sob demanda do download e o cliente confirma IDB. Versões de arquivo mudadas não devem marcar uma cópia incompleta como disponível. Separar tabelas/store de programas, episódios, assinaturas, reprodução e favoritos. Filtrar episódios da discografia, rádios de músicas e contagem de faixas. Testar dois programas com o mesmo título de episódio e um GUID cuja URL mudou. Modelo Python expõe Podcast, Episode e PodcastDetail com a mesma forma do TS; acrescentar nos dois lados `category,language` anuláveis em Podcast e `description,explicit,chapters[{start_ms,title}]` em Episode, usando null para desconhecido e [] para capítulos ausentes.

### R1 · Recomendações explicáveis no dispositivo

**Objetivo inicial.** Classificar músicas, artistas e álbuns que o usuário pode abrir e ouvir; “Continuar ouvindo” e “Recentes” continuam listas cronológicas. A origem dos candidatos é o índice musical do IMAGEX: lançamentos, artistas relacionados, faixas do mesmo artista, rádios e gêneros editoriais disponíveis. Primeira sessão usa seleção editorial por mercado e gêneros escolhidos opcionalmente. Offline, usar somente candidatos locais reproduzíveis. Nenhuma dependência de ML, histórico remoto ou treino em dados Spotify.

**Sinais e cálculo v1.** Eventos de escuta do IMAGEX têm `event_id,session_id,local_entity_id,kind,occurred_at,played_ms,duration_ms,context`. Registrar tempo audível, excluir seek, buffering, previews e pulsos duplicados. Restringir um evento de conclusão por ocorrência de fila. Para cada artista/gênero elegível acumular curtir +4, seguir/salvar álbum +3, adicionar a playlist pessoal +2, escuta ≥70% +2, pular deliberadamente nos primeiros 15 s −2. Uma descurtida desfaz a contribuição original. Ponderar pela idade `2^(-dias/30)`, limitar influência repetida da mesma faixa a duas escutas/dia e manter janela móvel de 90 dias. Pause, falha de rede e término manual do app não são rejeição. Modos de privacidade permitem pausar coleta, ocultar sugestão e apagar histórico + agregados. Não pontuar a simples importação de uma playlist como centenas de curtidas.

**Ranking.** Normalizar cada componente em [0,1]. Score inicial = 0,40 afinidade de artista + 0,20 afinidade de gênero + 0,20 proximidade editorial com uma semente local + 0,10 novidade para o usuário + 0,10 relevância editorial da fonte. Em ausência de sinal, redistribuir pesos entre componentes conhecidos; sem sinais pessoais usar título editorial. Converter afinidade ponderada em `clamp(soma/12,0,1)`; novidade 1 para item sem escuta e 0 para ouvido; relevância e proximidade por percentil da posição editorial dentro da lista correspondente. Para artista/álbum, calcular a média das até três faixas elegíveis melhor pontuadas, preservando o tipo. Remover ocultos, bloqueados e conteúdo incompatível com o filtro de explícito. No top 10, até duas faixas por artista e uma por edição enquanto houver alternativas; reservar duas posições para descobertas de artistas distintos. Desempatar por ref estável. Atualizar após mudanças confirmadas, manter posição de scroll durante a sessão. Cada recomendação oferece motivo real derivado do maior sinal positivo e controle “Mostrar menos”.

**Prova.** Fixtures com preferência forte, gostos mistos, conta nova e histórico apagado. Comparar top 10 com baseline editorial usando próximos saves/escutas completas reservados para avaliação, observar diversidade de artistas, taxa de ocultação e cobertura de áudio elegível. Gate funcional: nenhum oculto, repetição indevida ou justificativa inventada, ranking determinístico e offline reproduzível; medir tempo local p95 alvo <100 ms para 500 candidatos no dispositivo de referência. Registrar resultados antes de ajustar pesos.

### N1 · Notificações e distribuição

Integrar `notifications_service.py`, `notifications_pollers.py`, `NotificationDrawer.tsx`, `NotificationToastStack.tsx`, `notificationsApi.ts`, `webPushClient.ts` e os handlers existentes de `public/sw.js`. Evento canônico = ID deduplicável, tipo, titular/dispositivo, destino interno, data, chave i18n, parâmetros e estado de leitura. Importação pronta/com pendências é evento do job; download concluído é **local** e emitido pelo dispositivo após IDB. Novo episódio ou lançamento é evento de assinatura opt-in, indexado por assinatura + ID editorial. Primeiro polling estabelece baseline silenciosa; polls subsequentes usam cursor, backoff e agregação. Um lote gera uma notificação final e abre o relatório. Progresso pertence ao drawer do job.

Central do app funciona com push recusado. Pedir permissão do SO apenas ao ativar alertas e após detectar suporte. Preferências por evento, silêncio temporário e resumo; sem aviso por mudança de faixa por padrão. Na LAN isolada manter endpoints globais de notificação fora da superfície: centro musical local e, somente após vincular perfil/dispositivo, fachada musical de assinatura e eventos filtrados. No Safe Mode suspender emissões, purgar pendentes transitórios e usar texto genérico de push sem títulos/capas privadas; no clique revalidar sessão/lock antes de abrir deep link interno. Desconexão revoga inscrição associada. Eventos de dispositivo A nunca aparecem como downloads concluídos em B. [Web Push em PWA instalada no iPhone](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)

### Ordem de entrega ampliada

| Entrega após a base | Arquivos futuros principais | Gate de saída |
|---|---|---|
| F1 · biblioteca tocável + descoberta | C1–C4, adapters musicais e catálogo atual | Buscar, tocar e salvar uma faixa pelo fluxo do Lab. Reabrir sem PC e conferir capa e áudio. Repetir a importação pública sem `IMAGEX_YOUTUBE_DATA_API_KEY` no servidor principal e na LAN. |
| F2 · importação | `music_import_service.py`, `music_import_router.py`, novo leitor `spotify_import.py` e paginação do leitor YouTube existente, migrações em `music_library.py` e `musicOfflineDb.ts` | Testar link público curto e lista de 201+ entradas com ordem conhecida, duplicatas, link privado, página truncada e retomada. YouTube: cobrir 50/51/52 entradas. Spotify: só declarar importação completa com fim verificável; conferir correspondências e reprodução pelo Lab. |
| F3 · podcasts e pesquisa unificada | `music_sources/podcast_rss.py`, índice local de feeds, `music_catalog_engine.py`, modelos e rotas | Buscar programa, abrir episódio, seguir, retomar offline e receber novo episódio sem duplicação. |
| F4 · personalização e alertas | `services/musicRecommendations.ts`, `musicListeningEvents.ts`, `musicNotifications.ts`, poller musical e preferências | Frio, personalizado, offline e histórico apagado dão resultados explicáveis; alertas respeitam escopo e permissão. |
| F5 · experiência multiplataforma | Marcos do Plano 3, suíte de contrato e testes em aparelhos | Mesma playlist de prova em iPhone, Android e Windows, com relatório separado de importadas, tocáveis e salvas **em cada um**. |

**Instalação prevista.** Usar as dependências que a branch já distribui. O usuário cola o link no IMAGEX e escolhe tocar ou salvar. Homologar com ambiente limpo, ambos os servidores e os três tipos de dispositivo. Registrar separadamente o que foi confirmado em código, o que foi observado em página pública e o que ainda depende de prova no app.

---

## 9. Decisões fechadas de implementação backend (Zero Ambiguidade)

1. **Zero novas dependências Python:** proibido adicionar pacotes fora de `requirements.txt`. Usar exclusivamente stdlib + `fastapi`, `httpx`, `pillow`, `pydantic`, `beautifulsoup4`, `selectolax`, `yt-dlp`, `imageio-ffmpeg`, `curl-cffi`, `mutagen`, `aiofiles`:
   - **Parser RSS seguro (`src/server/music_sources/podcast_rss.py`, F3/P1):** stdlib `xml.etree.ElementTree` com streaming HTTP limitado a `MAX_FEED_BYTES = 2 * 1024 * 1024`, `follow_redirects=False` (até 5 hops validando `https://` + anti-SSRF contra IPs privados/loopback/link-local em feed, redirects e `<enclosure url>`). Rejeitar com `ValueError("unsafe_xml_dtd")` qualquer payload contendo `rb"<!\s*(?:DOCTYPE|ENTITY)\b"` (case-insensitive) **antes** de `ET.fromstring`. Limite de `500` itens/feed; descrições truncadas em `32 KiB` e limpas para texto puro via `selectolax`; suporte a `itunes` e `podcast:chapters` (JSON `https://`, teto `256 KiB`).
   - **Medição de loudness (`telemetry.py`, U6):** `measure_audio_loudness(ffmpeg, media_path)` executando `ffmpeg -hide_banner -nostats -protocol_whitelist file -i <path> -vn -sn -dn -af ebur128=peak=true -f null -` (timeout `15 s`, `CREATE_NO_WINDOW`) apenas em arquivos locais/salvos; parsear `I:\s*(-?\d+(?:\.\d+)?)\s*LUFS` e `Peak:\s*(-?\d+(?:\.\d+)?)\s*dBFS`; adicionar `integrated_lufs: float | None = None` e `true_peak_db: float | None = None` em `AudioStreamMetrics` (retrocompatível com `extra="forbid"`). Em falha/timeout → `(None, None)` sem abortar o salvamento.
   - **Capítulos `.m4b` (U7):** `ffprobe -show_chapters -of json` + `mutagen.mp4.MP4` (`©ART`, `©wrt`, `covr`).

2. **Migrações SQLite aditivas fechadas em `music_library.py` (`user_version` `2 → 3 → 4 → 5`):**
   - Preservar `_APPLICATION_ID = 0x49584D55`; substituir rejeição `version != 2` por migrações encadeadas `if version == 2: ... -> 3`, `if version == 3: ... -> 4`, `if version == 4: ... -> 5` (rejeitando apenas `version > 5`), sempre com `CREATE TABLE IF NOT EXISTS`:
   - **v3 (C2/C3 + F2):**
     - `catalog_aliases(provider, kind, external_id, local_id, updated_at, PRIMARY KEY (provider, kind, external_id))` + índice `idx_catalog_aliases_local(local_id)`.
     - `import_jobs(job_id PRIMARY KEY, import_id, owner_scope, request_id, provider, source_url, title, state, revision DEFAULT 1, total_hint, seen DEFAULT 0, enumeration_complete DEFAULT 0, next_source_cursor, retry_after_ts, error_code, created_at, updated_at, UNIQUE(owner_scope, request_id))`.
     - `import_entries(job_id REFERENCES import_jobs ON DELETE CASCADE, entry_id, origin_entry_id, position, kind, metadata_json, match_status, candidates_json DEFAULT '[]', selected_ref_json, updated_at, PRIMARY KEY (job_id, entry_id))` + índice `(job_id, position)`.
     - `local_music_folders(folder_id PRIMARY KEY, path UNIQUE, enabled DEFAULT 1, last_scan_at, track_count DEFAULT 0)`.
   - **v4 (F3 / P1):**
     - `podcast_feeds(feed_id PRIMARY KEY, feed_url UNIQUE, title, publisher, description, category, language, art_url, cover_id, etag, last_modified, last_fetched_at, is_seed DEFAULT 0)`.
     - `podcast_episodes(episode_id PRIMARY KEY, feed_id REFERENCES podcast_feeds ON DELETE CASCADE, guid, title, published_at, duration_ms, description, explicit, enclosure_url, enclosure_mime, enclosure_length, chapters_json DEFAULT '[]', updated_at, UNIQUE(feed_id, guid))` + índice `(feed_id, published_at DESC)`.
   - **v5 (U9):**
     - `playlist_revisions(playlist_id PRIMARY KEY REFERENCES playlists(id) ON DELETE CASCADE, revision DEFAULT 1, allow_editor_reorder DEFAULT 1, allow_editor_delete_any DEFAULT 0, updated_at)`.
     - `playlist_collaborators(playlist_id REFERENCES playlists(id) ON DELETE CASCADE, member_id, display_name, role CHECK(role IN ('owner','editor','viewer')), joined_at, revoked_at, PRIMARY KEY (playlist_id, member_id))`.
     - `playlist_invites(token PRIMARY KEY, playlist_id REFERENCES playlists(id) ON DELETE CASCADE, default_role CHECK(default_role IN ('editor','viewer')), expires_at, revoked_at, created_at)`.
     - `playlist_activity_log(id PRIMARY KEY, playlist_id REFERENCES playlists(id) ON DELETE CASCADE, member_id, action, summary_json, created_at)` + índice `(playlist_id, created_at DESC)`.
   - **`IMAGEX Connect` (U8) e `Jam` (U9):** 100% em RAM (`MusicDeviceRegistry`, `MusicJamRegistry`) com lease TTL `45 s` e purge imediato no Safe Mode (zero tabelas SQLite).

3. **Montagem dos sub-routers em `create_music_router()` e `music_lan_app.py`:**
   - Compor os 4 sub-routers **internamente** em `create_music_router()` via `router.include_router(...)`: `music_catalog_router` (`/catalog/v1`), `music_import_router` (`/imports`), `music_devices_router` (`/devices`) e `music_collab_router` (`/playlists/{id}/collaboration/*`, `/collaboration/join`, `/jam/*`), recebendo um dataclass `MusicRouterDeps`.
   - Adicionar apenas 1 kwarg opcional em `create_music_router(...)`: `catalog_registry: MusicCatalogRegistry | None = None` (auto-registra `YoutubeMusicCatalogProvider` + `PodcastRssCatalogProvider` quando `None`). Assim `server.py` e `music_lan_app.py` herdam todas as rotas e o mesmo `guard(request)` sem quebra de assinatura.
   - **Derivação de `owner_scope` (sem contas/login):** em loopback `"loopback:" + device_id` (header opcional `X-ImageX-Device-Id`, regex `^[A-Za-z0-9_-]{8,64}$`, fallback `"default"`); na LAN `"lan:" + sha256(lan_token + ":" + device_id)[:16]`.
   - **SSE + Safe Mode:** `/devices/events` e `/jam/{code}/events` chamam `guard(request)` na entrada e verificam `safe_mode_enabled()` no loop de heartbeat (`≤ 1 s`), emitindo `safe_mode_revoke` / `jam_ended` e fechando a conexão imediatamente.

4. **Fallback editorial no YouTube Music e exportação remota (C2–C3):**
   - Se a página pública anônima de `home` ou `explore` não retornar estrutura editorial legível, devolver consentimento ou estourar o orçamento de `12 s`/8 validações: retornar **HTTP `200`** com `partial=True`, `issues=[{"section":"editorial_remote","code":"catalog_provider_unavailable","retryable":True}]`, compondo `data.items` com prateleiras reais da biblioteca local SQLite + (em `explore`) os **12 slugs canônicos de humor/gênero** (`focus`, `workout`, `relax`, `commute`, `energy`, `party`, `sleep`, `romance`, `pop`, `rock`, `hip_hop`, `mpb_brazil`), preenchendo `Mood.art` sempre que possível com a capa validada da 1ª playlist/álbum/podcast representativo daquela categoria (ou capa local correspondente) para alimentar os cards ilustrados do `MusicCategoryCardGrid`. Erro HTTP (`502`/`503`/`504`) apenas em falha total sem snapshot nem entidade local.
   - Em **C3**, faixas remotas sem `track_id` local vinculado anunciam `can_export=False` e `export_path=None`; `POST /catalog/v1/{p}/songs/{id}/export` exporta diretamente quando houver `track_id` local e retorna `409 catalog_capability_unavailable` caso contrário.
