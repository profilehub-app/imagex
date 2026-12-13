# ImageX · Roteiro executável do Music Hub · revisão de 12/12/2026

**Comece em T0.** A implementação já começou no checkout 81572a2 com alterações locais. O arquivo da raiz é a versão de trabalho. A cópia anterior da Área de Trabalho é histórica. Implementação direta, sem entregar instalador ou script de aplicação. Este documento especifica trabalho futuro. Nenhum teste foi executado para esta revisão do plano.

## Como executar sem perder o ponto

Leia §§1–2 para limites e evidência histórica, depois execute T0–T9 em ordem. §§3–13 são referência de contratos, regras e homologação. As decisões T0–T9 abaixo fixam as escolhas de implementação. Os nomes marcados “novo” são alvos a criar, não símbolos encontrados. Não mantenha dois caminhos novos em paralelo para a mesma função. Não mude módulos de outra tarefa para fazer um teste passar.

Para cada tarefa registre em um relatório local a linha `T | hash de entrada | teste que falhou antes | arquivos tocados | comando e código de saída depois | cenário não verificado | próxima tarefa`. Use pendente, em andamento, bloqueada ou verificada. Ao retomar, confira diff e teste da última tarefa. Se já passar, verifique as invariantes e avance sem refazer. Falha ambiental bloqueia apenas a prova dependente. Continue tarefas independentes. Nunca classifique pendência como aprovação.

|Ordem|Estado encontrado na árvore, não só em HEAD|Saída necessária|
|---|---|---|
|T0|Sessão segmentada presente sem resultado de teste posterior|Leitura antiga, escrita atômica e teste de corrupção|
|T1|Entry tem position e catalog_source_id. AlbumRow tem disco e número, sem identidade equivalente|Contrato opt-in e ida e volta real pelo router|
|T2|ATV privado no Song e comparadores existentes|Decisão única com prova e testes negativos|
|T3|Janela 500 e avanço ligado a accepted_entries|Manifesto independente, álbuns incluídos|
|T4|Leitor compartilhado parcial e laço de reparo separado|Um produtor por chave, cancelamento e retry|
|T5|Fila progressiva presume que cada linha nasce resolvida|Resolver fora de ordem sem pular ou reinserir|
|T6|Verificação parcial de fonte e cache|Mesmo áudio aprovado em todos os caminhos|
|T7|Linha lê song.art diretamente e player usa hook|Uma política de arte do card até reabertura|
|T8|Adoção por prefixo e sync com ordem do servidor|Reconciliação e recuperação transacional|
|T9|Homologação histórica incompleta|Provas independentes por fluxo|

### T0 · Estabilizar o que ficou pela metade antes de alterar o modelo

1. Execute §1. Para reproduzir o ponto de retomada use os comandos abaixo na raiz. Se o loader falhar antes de um teste, identifique o import no erro. Nos testes com mapa manual carregue o módulo real musicPlayerSessionSegments antes de musicOfflineDb e injete-o pela mesma chave relativa do import. Não substitua split/join por funções vazias. Inspecione inclusive test_music_release_merge_unit.cjs.

```powershell
git status --short --branch
git rev-parse HEAD
rg -n 'musicOfflineDb|musicPlayerSessionSegments' scripts -g 'test_music_*.cjs'
node scripts/test_music_lune_review_and_ux_unit.cjs
if ($LASTEXITCODE) { throw 'T0 session' }
node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json
if ($LASTEXITCODE) { throw 'T0 types' }
```

2. Em services/musicPlayerSessionSegments.ts manter PLAYER_QUEUE_SEGMENT_SIZE e o formato legado sem segment_keys. Ao gravar, incluir no cabeçalho versão de formato, geração nova e comprimentos de userQueue, contextQueue e contextBaseOrder. Em cada parte persistir a mesma geração e índice. Validar antes de ler ou apagar chaves. Exigir array de chaves canônicas queue_segment:0 até N−1 em sequência, N igual ao teto do maior comprimento dividido pelo tamanho do segmento. Recusar índices duplicados, geração trocada, buracos, comprimentos negativos ou não inteiros e arrays com tamanho diferente de max(0,min(tamanho,comprimento−índice×tamanho)). Para segmentos anteriores sem esses campos, validar sequência e estrutura disponíveis. Não interpretar erro de formato como fila vazia.
3. Em services/musicOfflineDb.ts construir o novo snapshot antes de abrir a transação. Em saveLastPlayerSession, getLastPlayerSession e clearLastPlayerSession instalar txDone antes de requests. Na mesma transação ler active e partes. Na escrita substituir partes, remover só a cauda excedente validada e gravar active. Fazer apenas operações IDB e cálculo síncrono dentro dela. Em exceção síncrona após qualquer put/delete, abortar explicitamente, aguardar a rejeição de done com tratamento e propagar erro original. Não permitir commit parcial se structured clone falhar. Nunca apagar por chave fornecida por cabeçalho inválido.
4. Em store/useMusicPlayerStore.ts serializar save e clear por ordem de intenção, invalidar saves agendados ao limpar ou ativar privacidade. Proteger rehydrateLastSession contra Play ocorrido durante leitura. Restaurar pausado. Evitar regravar três arrays a cada alteração de tempo, reutilizando partes da mesma geração se só mudou a posição. Em erro deixar sessão anterior intacta e sinalizar falha de persistência sem derrubar o player.
5. Testar filas de 0, 1, tamanho−1, tamanho, tamanho+1 e várias partes com comprimentos diferentes. Escrever grande→pequena→vazia. Corromper uma parte e esperar erro controlado. Forçar falha após o primeiro put e confirmar que a sessão anterior ainda é legível em IndexedDB real isolado durante T9. O mock de teste não comprova rollback. Não criar banco novo só para a fila.

### T1 · Congelar o formato antes de conectar a tela

Em src/server/music_catalog_models.py criar tipos estritos para os objetos abaixo e espelhar em types/musicCatalog.ts. Campos adicionais opcionais no formato legado. No modo novo validar presença e coerência em runtime no adaptador de services/musicCatalogApi.ts. Aplicar os mesmos validadores à primeira página, continuações e patches. Modelo lógico dos campos adicionais, mantendo os campos atuais de Result e Page:

```ts
type Manifest = {
  session_id: string
  revision: string
  first_position: number
  through_position: number
  filtered_positions: number[]
  total_exact: number | null
  origin_exhausted: boolean
}
type Resolution = {
  status: 'pending' | 'verified' | 'unavailable' | 'retryable_error'
  seq: number
  reason: string | null
  audio: null | {
    provider: string
    id: string
    edition_id: string | null
    version: string | null
    duration_ms: number | null
    binding_id: string
  }
}
type ArtOwner = {
  provider: string
  kind: 'recording' | 'edition'
  id: string
  edition_id: string | null
}
```

- PlaylistDetail.manifest e AlbumDetail.manifest ficam ao lado de entries ou tracks. Entry e AlbumRow recebem resolution, art_owner e source_occurrence_id (ID persistente do provedor ou null). AlbumRow recebe também entry_id, position e catalog_source_id. position é ordinal bruto global a partir de 1. Intervalo fechado por página. Lista vazia inicial tem first_position=1 e through_position=0. total_exact conta posições brutas incluindo exclusões conhecidas. track_count estimado nunca preenche total_exact. Nunca emitir metadados privados das linhas filtradas.
- Estado verified exige audio, song.ref do mesmo provider/id e permissões limitadas às que o servidor efetivamente autorizou. Nos outros três estados audio=null, song.available=false e as três capacidades falsas. Para Song obrigatório usar ref não executável derivada da ocorrência conforme §3. Remover art se não houver procedência no modo novo. Preservar dados originais no servidor. Nunca reconstituir _source_audio_type a partir do JSON público.
- Em music_catalog_router.py adicionar query manifest=true nas duas GET existentes, refresh=true só na abertura. Rejeitar refresh com cursor. Manter GET antiga sem campos extras usando serialização que exclui só campos novos ausentes, sem remover nulls históricos. Não compartilhar cache entre formatos. No modo novo usar respostas privadas sem armazenamento persistente de sessão. Front e back devem ser ativados juntos. Se faltar manifest na resposta opt-in, falhar explicitamente, sem promover resposta antiga a verificada.
- Criar POST relativo a /{provider}/playlists/{playlist_id}/verification e /{provider}/albums/{album_id}/verification, mesmo handler interno. Reutilizar guard antes e depois, _validate_ids, _build_ctx, tradução CatalogError e headers das GET. Corpo estrito {session_id, revision, entry_ids}. Sem URLs. Resposta {session_id, revision, updates:[{entry_id,position,resolution,song,art_owner}]}. Cada ID solicitado aparece exatamente uma vez. Ordenar na ordem de solicitação. 422 para lote inválido, 410 para sessão ausente/expirada, 409 para revisão divergente, autenticação e acesso conforme router atual. Não revelar dados de outra sessão.
- Testar em tests/test_music_catalog_router.py e tests/test_music_catalog_contract.py o JSON real dos dois modos, inclusive cursor, disco, campos nulos, exclusão, permissão negada e lote com ID estranho. Consumir uma resposta serializada pelo Python na suíte Node, sem recriar à mão um segundo formato que possa divergir. Conferir a fixture all_variants.json sem enfraquecer validadores.

### T2 · Transformar a escolha de áudio numa função pura

Em music_sources/album_audio_matcher.py acrescentar decide_catalog_audio(expected, candidates, evidence_complete). Adaptar _RawPlaylistRow, _PlaylistCounterpartInfo e _RawAlbumTrack em ytmusic_innertube.py. Capturar no parser tipo e ID do mesmo endpoint, relação de contraparte, identificadores de artista e edição, versão, explicit, duração musical e duração audiovisual em campos separados. Não fazer I/O dentro do comparador. A tabela §5.2 é obrigatória.

```text
para cada candidato:
  se tipo original não é ATV no caminho YouTube Music → rejeitar
  se origem audiovisual e id candidato == id do vídeo → rejeitar
  se não é direto, nem par inequívoco, nem faixa confirmada na edição de origem → rejeitar
  se edição exigida e vínculo com essa edição não demonstrado → rejeitar
  se créditos, título base, ISRC conhecidos, versão ou explicit conflitam → rejeitar
  se versão solicitada não foi comprovada → rejeitar
  se duas durações musicais existem e delta > duration_tolerance_ms(esperada) → rejeitar
  agrupar elegíveis por identidade comprovada da gravação, versão e edição
se falha transitória impediu decidir → retryable_error
se grupos distintos ainda ambíguos ou nenhum elegível → unavailable com motivo
se grupo único → escolher evidência direta, depois contraparte, depois vínculo da edição
usar pontuação apenas para desempatar representações equivalentes
```

A busca por texto gera candidatos. Para confirmá-los consultar os metadados independentes da edição, reaproveitando o parser bruto de T3 sem chamar o resolvedor recursivamente. Um álbum descoberto apenas a partir do próprio resultado não confirma que era a edição solicitada. Sem edição de origem nem vínculo direto inequívoco, busca isolada falha. Manter motivo interno por rejeição, por exemplo wrong_version, ambiguous_pair, missing_edition_proof, duration_mismatch. Encaminhar códigos traduzíveis à interface.

Em tests/test_album_audio_matcher.py e tests/test_youtube_music_catalog.py usar entradas idênticas variando um único atributo. Verificar par trocado, duas versões, ausência de tipo após serialização, OMV longo com ATV musical correto, candidato de duração parecida mas edição errada, indisponibilidade regional e timeout. Conferir que o caminho direto também passa pelo decisor. Não inferir o motivo de Thriller até obter os dados de §13.

### T3 · Paginar sem esperar a verificação

1. Em music_sources/ytmusic_innertube.py extrair o processamento de uma única resposta de browse de open_innertube_playlist_session e de fetch_innertube_album. Reaproveitar _extract_playlist_browse_items_and_token e _extract_album_shelf_groups_and_token. Retornar linhas, exclusões, disco corrente e próximo token. Sem chamadas next, busca, gather de faixas ou download. Se há identificação musical insuficiente, manter linha bloqueada. Se impossível distinguir posição perdida, marcar erro estrutural.
2. Em youtube_music_catalog.py expor abertura e continuação do manifesto por tipo. Em music_catalog_engine.py criar caminho opt-in antes de _build_resumable_playlist_page_result e do recorte de álbum. Reutilizar contexto, limites e guardas existentes. O legado só continua disponível com as mesmas proteções contra gravação incorreta. Nunca liberar fallback legado inseguro. No modo novo o número de accepted_entries e verified_up_to_index não participa do cálculo de cursor.
3. Usar sessão opaca aleatória ligada a provider, coleção, tipo, locale, mercado, acesso e revisão. Usar revisão real se fornecida. Caso contrário gerar revisão exclusiva daquela leitura, sem prometer continuidade entre reaberturas. Manter token privado, intervalo já confirmado, sobras brutas, páginas recentes, mapa de resolução por ocorrência e lock por sessão. Cursor identifica sessão e próxima posição bruta, não a quantidade reproduzível.
4. Sob lock, se o cursor já tem resposta válida, devolver a mesma fatia. Se está fora da janela e não recuperável, 410. Se faltam linhas, consumir sobras ou buscar uma página de browse por vez. Validar escopo, avanço e sobreposição em rascunho. Mesmo ID estável na mesma posição é replay. ID estável em posição diferente, conflito de conteúdo ou fronteira ambígua sem prova de continuidade é erro. Mesmo vídeo repetido não identifica replay. Só depois confirmar token, sobras, fatia e contador juntos. Não esperar preencher limit se já há linhas publicáveis. Emitir cursor enquanto restar token ou sobra.
5. WINDOW_CAP_PLAYLIST limita memória de trabalho. Manter páginas recentes em memória e guardar linhas necessárias à verificação atrasada em armazenamento temporário privado por sessão com índice (session_id,entry_id), expiração e limpeza no encerramento. Usar o mecanismo temporário existente se adequado, senão SQLite temporário separado, sem dados de autenticação. Limitar bytes e sessões por configuração. Se esgotar recursos, erro recuperável explícito, sem declarar fim. Evitar bloquear o event loop. Não descartar a posição 1 ao carregar a 501 se ainda precisa de verificação.
6. No POST obter as linhas pelo índice e soltar lock antes da rede. Compartilhar tarefa em voo por sessão e ocorrência. Atualizar seq sob lock apenas com resultado atual. Devolver sucessos mesmo com falhas em pares. Centralizar orçamento de lote no servidor e publicar o máximo aceito no contrato de configuração ou usar o mesmo limite documentado em ambos com teste de paridade. Começar com o orçamento de detalhes já existente como máximo por lote. Um lote e uma continuação simultâneos por sessão, limite compartilhado do provedor para buscas, reservar capacidade para browse e reprodução. Desconexão remove consumidor e cancela tarefa sem assinantes. Não criar milhares de promises ou tasks antecipadas.
7. Teste decisivo em tests/test_music_catalog_fixes.py com evento bloqueando a primeira busca. Obter primeira e última página antes de liberar o evento. Repetir com janela−1, janela, janela+1, dois discos reiniciando em faixa 1, token cíclico, token vazio válido com avanço, página repetida, duas chamadas concorrentes ao mesmo cursor, expiração e falha seguida de retry. Contar chamadas externas e comparar sequência completa de ocorrências. Usar barreira com timeout de teste para detectar deadlock.

### T4 · Unificar o leitor e as ações

- Partir de RemotePlaylistReader em components/music/hub/screens/remotePlaylistState.ts. Extrair núcleo genérico para services/musicCollectionReader.ts (novo) e manter adaptador compatível para seus consumidores. Adaptadores playlist e álbum leem respectivamente detail.entries e detail.tracks. Cada um fornece ref, page, withPage e applyUpdate. O núcleo mantém ordem, Map por entry_id, Map por position, pendências, erros por escopo e estado terminal. Deixar os tipos de Song, Entry e AlbumRow no módulo de catálogo.
- Em services/musicCatalogApi.ts propagar AbortSignal, manifest, locale, market, refresh e cursor. Criar função de POST de T1 com tratamento dos mesmos erros de acesso do GET. Nunca misturar leitura parcial de sessão com snapshot offline. Encaminhar todos os consumidores pela mesma chave de §6.1. Ao trocar usuário ou acesso invalidar também verificações em voo.
- API do leitor: retain devolve liberação idempotente, subscribe devolve unsubscribe, current entrega snapshot, readAll aguarda só manifesto válido, awaitSettled aguarda também verificações e rejeita erro recuperável, retry(scope) repete só o trabalho falho. Iniciar bomba de páginas imediatamente na abertura. A bomba de verificação opera separadamente. Só o leitor inicia fetch de continuação. Em MusicPlaylist retirar efeito que avança um cursor por render depois de migrar para a bomba. Conectar repairCatalogPlaylist, salvar e download a awaitSettled. Em MusicRelease preservar publicação incremental. Em completeAlbum substituir o laço por adaptador, inclusive para saveAlbumMetadata e startAlbumDownload. Limite de persistência não restringe navegação.
- Validar página inteira antes de mutar índices. Exigir cobertura de first_position até through_position por itens e exclusões disjuntas. Intervalo novo começa no próximo ordinal esperado após remover replay comprovado. Rejeitar seq regressivo ou replay conflitante. Enriquecimento altera somente resolution, song e art_owner, preserva fonte e posição. Não rebaixar verified por chegada tardia de página pending. Manter issues por escopo e limpar só a resolvida. Emitir uma atualização por lote, reutilizar objetos inalterados. Evitar reconstruir mapas e ordenar tudo por faixa.
- Prioridade de verificação por clique, viewport e ordem original. Deduplicar por ocorrência. Após um lote prioritário reservar vaga para a pendência mais antiga. Definir em um módulo de política uma repetição automática para falha transitória com atraso e jitter e uma reabertura por 410. Respeitar Retry-After. Repetição de erro expõe retry manual. Em 410 fazer nova leitura paralela de substituição, comparar identidades e nunca anexar à revisão antiga. Se revisão mudar, soltar consumidor antigo e exigir nova intenção para substituir fila ou salvar. 401/403 seguem §6.1. Liberar timers na troca de rota.
- Teste em scripts/test_music_playlists_unit.cjs com promessas controladas. Abrir A, salvar e tocar em paralelo, conferir uma chamada por cursor. Abrir B, resolver A atrasada. Zero atualização de B por A. Se A ainda toca, só o consumidor da fila permanece. Cancelar esse contexto e observar abort. Simular React StrictMode, página final com partial, falha de um único item e uma lacuna com total aparentemente correto.

### T5 · Corrigir a fila antes de ativar o manifesto novo

Falha de integração reproduzível por inspeção. Em MusicPlaylist.tsx a chamada passa initialOccurrenceIds de todas as linhas. Em services/musicProgressivePlaylistPlayback.ts consume marca fresh inteiro como visto mesmo quando toQueue não converteu tudo. Ainda encerra ao sumir next_cursor. Com verificação assíncrona isso perde faixas e encerra a assinatura cedo.

1. Em services/musicQueueSelection.ts carregar a chave de ocorrência da linha clicada até a seleção. Em MusicPlaylist e MusicRelease passar pares {occurrenceId,entry} efetivamente inseridos em vez de map de todas as linhas. Nunca usar entry_id da fila como ID de origem. Preservar vínculo na serialização de MusicQueueEntry. Na seleção explícita de item pendente priorizar só esse item e manter intenção vinculada à geração. Cancelar intenção ao pausar, navegar, trocar contexto ou clicar em outro. Em indisponível não iniciar vizinho.
2. Em store/useMusicPlayerStore.ts trocar seen genérico por estados separados. Manter cursor de processamento, conjuntos de queued, consumed e removed por ocorrência, e identidade do contexto. Uma exclusão explícita passa para removed mesmo que novo patch chegue. Consumir faixa do contexto atualiza consumed. Ações da userQueue não consomem ocorrências de contexto por coincidência de música. Inicializar só com ids realmente materializados e a seleção atual. No início já limitar também a fila inicial à sequência autorizada pelo algoritmo abaixo.
3. Extrair função pura de redução em musicProgressivePlaylistPlayback.ts. Aplicá-la no snapshot inicial, em página nova e em update, antes do appendProgressiveContext. Não reiniciar faixa atual ao publicar. Caminho custom:

```text
ao iniciar em ocorrência X: cursor = posição seguinte a X
enquanto existe posição recebida para o cursor:
  se excluída editorialmente ou fora do filtro congelado ou removida ou já consumida/enfileirada:
    avançar
  senão se unavailable: avançar e manter a linha na tela
  senão se pending: priorizar a posição e parar sem avançar
  senão se retryable_error: sinalizar retry e parar sem avançar
  senão se verified:
    converter uma vez e conferir ocorrência e vínculo
    se conversão falhar: sinalizar erro e parar sem avançar
    inserir no trecho futuro e registrar queued atomicamente, avançar
se geração mudou: descartar resultado inteiro
se falta página ou há pendência relevante: manter assinatura
se origem completa e todo o trecho futuro foi decidido: finalizar e liberar
```

4. Ao tocar uma linha pronta no meio da lista, não esperar as anteriores. Play geral pode começar na primeira elegível e fixa o ponto inicial. Se a próxima não chegou, impedir repeat de contexto, rádio e autoplay no fim provisório. UserQueue explícita tem prioridade. Ao resolver espera continuar só se intenção de tocar ainda ativa. Em falha ficar pausado com recuperação disponível também fora da tela original. Em troca de fila liberar assinaturas mesmo se readAll rejeitou. Evitar que finishProgressiveContext dispare recursão por subscribe.
5. Shuffle inicia com elegíveis já presentes. Atribuir prioridade aleatória uma vez por ocorrência, persistir a ordem sorteada e inserir novas somente no futuro não editado. Congelar trecho manualmente reorganizado. Ordenações por metadados usam comparador existente com desempate por posição e inserção no futuro não tocado. Uma faixa nova que ordenaria antes da atual permanece no futuro. Não prometer ordenação global retroativa. Desligar shuffle recupera contextBaseOrder sem ressuscitar removidas. Preservar filtro e modo do instante do Play. contextIncomplete em restauração não autoriza autoplay. Reconectar por revisão e âncoras comprovadas ou oferecer recarga explícita mantendo a fila conhecida.
6. Novo teste scripts/test_music_progressive_queue_unit.cjs. A verificada toca, B pendente, C verificada, cursor final nulo. Fila futura custom vazia, leitor ainda retido. Chega B verificada e aparecem B,C exatamente uma vez. Repetir patch B e remover C, repetir snapshot inteiro, esperar só B. Variar B indisponível, erro e retry, pausa durante espera, troca de contexto, B e C com mesmo song.ref, seleção direta de C, shuffle e reabertura. Verificar currentEntry, posição do deck, contagem de play e assinaturas liberadas.

### T6 · Fechar o caminho do recurso efetivo

1. Em music_catalog_engine.py registrar binding_id opaco de curta duração após T2, associado no servidor a escopo, fonte, ocorrência, edição, versão, provider e ID autorizado. A validade do vínculo ativo deve ser independente da expulsão de páginas. Nunca salvar o segredo em DB, analytics ou logs. Persistir só identidade musical e proveniência para solicitar nova verificação. Se o app acessa mídia pelo elemento audio, emitir caminho de mídia opaco no mesmo domínio, exigir acesso normal em toda requisição e ocultar o identificador em logs. Reaproveitar Range inclusive para seek.
2. Em music_router.py extrair do stream_audio a operação de servir ID já validado. Rota de áudio de catálogo recebe binding e resolve o ID internamente. Não aceitar ID alternativo do cliente. Download e exportação do catálogo usam a mesma função de autorização. Preservar rotas pessoais. Em music_sources/stream_proxy.py exigir que o extrator retorne o ID aprovado e duração compatível quando comparável antes de enviar bytes. Em discrepância rejeitar. Sem prova suficiente retornar indisponibilidade. Não tratar seleção de formato audio-only como prova de faixa.
3. Em services/musicPlaybackIdentity.ts estender recordingMatchesQueueSource e offlineAudioMatchesQueueSource para comparar versão e edição comprovadas. Em MusicAudioEngine.resolveEntryAudioSource aplicar antes de selecionar blob, track_id ou rede. Em musicPlaybackResilience.ts chave deve incluir a identidade e a qualidade. Impedir fallback de item de catálogo para rota genérica por erro. Em 403 distinguir bloqueio de acesso de URL vencida. Só renovar vínculo se autorizado, mesma fonte e mesma edição. Ao invalidar cancelar preload, crossfade e URL temporária do item divergente. Handoff e restauração exigem nova validação online ou prova offline persistida.
4. Testes em tests/test_music_stream_export.py e scripts/test_music_offline_replace_unit.cjs. Observar chamada real do resolvedor instrumentado, URL final usada pelo deck, primeiro byte e Range. Trocar ID no extrator, inserir blob de edição errada, expirar binding, simular 403 e tentar exportar origem OMV. Esperar zero bytes indevidos, nenhum play de vídeo, nenhuma alteração do arquivo pessoal. Na integração real seguir §5.3 e §13. Um teste com resolvedor falso não atesta o conteúdo musical.

### T7 · Não perder a procedência da arte

1. Antes da correção montar tabela do percurso §7.1 com uma linha por fronteira, anotando occurrenceId, ref, edição, art_owner, chave canônica, resultado de decode e motivo de descarte. Localizar a primeira diferença entre card válido e player. Se Quick Picks não fornecer o caso, manter diagnóstico real pendente. Inspecionar também reducer de atualização e reidratação, pois o patch de áudio pode trazer art=null.
2. No parser guardar a origem antes de converter URL em Art. Em youtube_music_catalog.py emitir art_owner só para imagem musical da própria gravação comprovada ou da edição exata. Thumbnail de OMV, mesmo quadrada e entregue por proxy de art, fica sem candidato. Edição oficial comprovada pode abastecer item sem áudio. Para filas legadas sem prova, tentar recuperar por referência exata. Arquivos pessoais com arte escolhida pelo usuário mantêm seu fluxo.
3. Em services/musicCoverArt.ts criar selectTrackArtCandidates(target,candidates,retained) pura. Filtrar por provider e escopo, rejeitar edição conflitante ou vínculo desconhecido. Se target exige edição, exigir essa edição inclusive em arte de gravação. Sem edição aceitar apenas identidade musical direta ou edição comprovada da própria gravação. Deduplicar por chave canônica. Manter primeiro sucesso retido ainda compatível, depois arte própria, cache local e edição conforme §7.2. Nunca confiar só no caminho, host, proporção, nome ou no ID que entrega áudio.
4. Em MusicTrackList.tsx o ponto de troca é MusicCoverMosaic com covers baseado em song.art.path. Extrair componente de capa por linha montada. Não chamar hook no laço virtualizado. Usar useMusicEditionCover com candidatos filtrados e mesma chave de recuperação usada por useMusicPlayerCover. Em MusicQuickPicksGrid e songToQueueEntry transportar a escolha já válida e owner. Se apenas o card recuperou arte, disponibilizar o resultado por cache compartilhado da identidade antes do clique. Não esperar imagem para play. Preservar dimensões, MusicSafeImage ou mosaico e ícone ao falhar.
5. Em hooks/useMusicEditionCover.ts revisar offlineMatches e recordingCoverMatches. Ausência de release_id não prova compatibilidade. A presença de um offline compatível não valida automaticamente outro cover_url. Associar prova a cada candidato. Ao mudar identidade limpar resultado antigo. Em services/musicEditionCover.ts MAX_RECOVERIES controla concorrência, não total de tentativas. Acrescentar contador por identidade e janela, com limite configurável inicial de duas tentativas incluindo a primeira. Compartilhar requisição entre linha, fila e player. Cada consumidor libera sua assinatura. Abortar só no último. Reutilizar RETRY_MS e MISSING_MS, não contar cancelamento como falha. Reiniciar orçamento quando expirar janela ou mudar revisão legítima da arte, nunca por render.
6. Persistir referência estável e owner, ou cover_blob_key durável quando permitido. Nunca blob URL temporária. Se URL opaca de arte expirar no reinício do servidor, recuperar via edição e atualizar só os campos de arte da identidade ainda ativa. Não disparar playEntries, seek ou recarga do áudio. Offline ou bloqueado não iniciar busca de rede. Testar scripts/test_music_cover_resolver_unit.cjs com duas edições da mesma gravação, vídeo e arte oficial simultâneos, sem prova, 404, decode inválido, resposta atrasada após troca, cache quente e limite após remontagens. Confirmar um play e nenhuma troca de arte válida.

### T8 · Completar sem desfazer alterações pessoais

**T8.1.** Em MusicPlaylist.repairCatalogPlaylist remover o laço independente com limite de cursores. Usar T4 em modo fresco. Obter B pela chave exata da cópia compartilhada imutável, L por leitura da playlist pessoal no IDB, R pelo manifesto concluído. Não usar a quantidade de L como prefixo. Guardar revisão da entidade do servidor e cópia semântica de L antes da rede. Se falta B, há conflito de edição, origem incompleta ou incapacidade de representar uma ocorrência indisponível sem torná-la executável, não escrever. Preservar indisponíveis como entradas com metadados e capacidades falsas. Nunca reduzir R filtrando por can_stream.

**T8.2.** Criar services/musicPlaylistCompletion.ts, função pura planCompletion(B,L,R). Resultado discriminado no_change, conflict(reason) ou apply com entries, missingRecordings, sourceMap e removedSourceKeys. sourceMap liga chave editorial a entry_id pessoal, posição original e versão da origem. Persistir nos tipos de playlist, validação Python, sanitização de sync e IDB. Não enviar credenciais ou referências locais de blobs. Usar §9 para os casos de aceitação.

```text
validar mesma playlist, origem, integridade de B e unicidade dos IDs de L
mapear B para R por source_occurrence_id estável
sem chave estável permitir apenas prefixo integral comprovado com identidade e versão
para cada item de B:
  recuperar ID pessoal pelo mapa ou pelo formato legado playlist_id:ordinal validado
  se removido ou ausente de L, registrar exclusão da ocorrência original
  se editado, manter entrada de L inteira, inclusive edição escolhida
para cada ocorrência de R em ordem:
  se já mapeada em B, L, sourceMap ou remoções, não inserir
  se competir com cópia manual indistinguível, devolver conflict
  criar nova entrada com ID persistente, sem reutilizar tombstone
  classificar em prefixo, intervalo entre âncoras ou sufixo
preservar sequência de L, inclusive adições pessoais
sufixo comprovado entra no fim, mesmo se L foi reordenada
prefixo comprovado entra antes da primeira âncora válida
intervalo interno entra imediatamente antes da âncora direita sobrevivente
se âncoras invertidas, ambíguas ou ausentes para intervalo interno, devolver conflict
renumerar apenas playlist_position, manter ordinal remoto separado
validar que retirar somente as novas entradas reproduz L e que nenhuma remoção reaparece
se não há mudança semântica, devolver no_change
```

Para IDs novos usar hash SHA-256 de JSON canônico da tupla [provider,playlist_id,chaveEditorial] com prefixo próprio e comprimento dentro do limite de sync. Sem chave estável, usar identidade da origem, versão e ordinal da repetição somente após prova de prefixo estável. Guardar esse mapeamento. Não usar revisão efêmera para ID persistente. Checar colisão antes da escrita. Se uma remoção anterior não puder ser associada sem adivinhar, conflito. Exemplo de teste reduzido B=[a,b,c], L=[c editada,a,pessoal], b removida, R=[a,b,c,a2,d]. Mesmo áudio em a e a2, ocorrências distintas. Saída [c editada,a,pessoal,a2,d]. Remover a2 e repetir deve preservar [c editada,a,pessoal,d].

**T8.3.** Em services/musicOfflineDb.ts manter adoção inicial separada da conclusão. Preparar hashes e plano fora do IDB. Na transação readwrite de user_playlists e recordings reler L e comparar revisão e conteúdo relevante com a entrada planejada. Se mudou abortar, reler e recalcular uma vez. Se sumiu cancelar sem recriar. Inserir só gravações ausentes. Se ID existente conflitar com vínculo pretendido, abortar. Gravar playlist e marcador local de sync pendente juntos no próprio registro, com mutationId, revisão de base e referências necessárias. Não guardar marcador no payload compartilhado. Mesmo tratamento de abort de T0. No_change não escreve, não toca updated_at e não dispara novo sync.

**T8.4.** Em useMusicStore.adoptSharedCatalogPlaylist publicar apenas o resultado confirmado. Em musicLibrarySync.ts a outbox usa armazenamento separado. Após commit e ao reabrir, drenar marcadores da conta ativa por enqueueMutation, deduplicar pelo mutationId persistido. Enviar apenas novas referências e playlist, respeitar limite por envio. Limpar marcador mediante confirmação do servidor para a mesma mutação, nunca ao enfileirar. Se houver edição posterior, preservar conteúdo mais recente e sua pendência. Exclusão local cancela conclusão e envia exclusão, sem ressuscitar item. Simular queda imediatamente antes e depois do envio e após resposta perdida.

**T8.5.** Em music_library.py _merge_playlist_payloads começa pelas entradas do servidor e anexa IDs novos. Isso não preserva uma inserção intermediária. Para conclusão, aplicar comparação de revisão no mesmo bloco transacional da escrita. Revisão igual permite a sequência planejada após validar preservação das entradas existentes e remoções. Revisão diferente devolve conflito com revisão corrente sem escrita. Reconciliar remoções de ambos os lados, recomputar com a versão atual e reenviar apenas se a ordem pessoal e as edições puderem ser preservadas. Em conflito real manter pendência, não aplicar o merge genérico de anexação. Registrar mutationId por conta e entidade atomicamente para retry idempotente. Não modificar a política de playlists alheias.

**T8.6.** Testar scripts/test_music_lune_review_and_ux_unit.cjs, tests/test_music_library_sync.py e tests/test_music_library.py. Repetir a tabela §9 e adicionar B=[a,c], L=[a,c], R=[a,b,c] com IDs editoriais estáveis. Segundo dispositivo deve receber [a,b,c]. Testar dois clientes completando simultaneamente, exclusão durante rede, ordem divergente, remoção antiga após mais de 500 exclusões, quota no último put, queda antes da outbox e segunda execução sem alteração de timestamp. Comparar gravações, outras playlists, favoritos e downloads antes/depois. Exercitar remoção individual com faixa compartilhada, nunca oferecer remoção global.

### T9 · Integração e aceite

1. Executar §12 no checkout final. Em qualquer falha guardar primeiro erro e código, corrigir no módulo responsável e repetir suíte inteira. Verificar arquivos não rastreados individualmente, pois git diff não os cobre. Executar também os testes novos de T5 e T8. Sem instalação.
2. Na futura homologação autorizada aplicar §13. Validar primeiro que HTML e hash do JS servido correspondem ao build desta árvore. Se outra instalação ocupar a porta do script, não encerrá-la. Usar porta livre de teste com o mesmo comando do projeto ajustado só no processo, registrar origem e perfil. Não usar resultados anteriores para certificar código alterado.
3. Para cada cenário guardar linha com build, origem, mercado, revisão, entrada, ação, sequência esperada e observada, ID efetivo e duração quando houver, prova da arte, estado da biblioteca e resultado. Separar teste unitário, integração local, catálogo real, observação visual e confirmação de mídia. Sem gravação confirmada o único aceite de segurança é bloqueio sem tentativa de tocar clipe. Isso não conta como sucesso de reprodução.
4. Auditar o diff final de front, back e contratos juntos. Revisão independente somente quando autorizada em etapa posterior. Sem abrir navegador ou iniciar agentes durante a revisão deste plano. Qualquer mudança posterior exige repetir testes atingidos.

---


## 1. Ponto de partida e limites

Trabalhe no checkout local ImageX - Unified, em main, HEAD observado 81572a2 (fix(music): recover missing edition artwork), com modificações locais relevantes. 583c12d é o antecessor observado em origin/main. O texto v6.2.4 na interface não identifica o código executado. Não baixar outra distribuição, restaurar HEAD, trocar branch, limpar arquivos, atualizar dependências ou apagar caches do usuário. O diff de HEAD sozinho não distingue o trabalho anterior deste conserto.

1. Antes de editar, leia AGENTS.md, PROJECT_RULES.md, a skill product-uiux-architect-v2 fornecida em ZIP e suas referências aplicáveis. Use os componentes e tokens do app. Não tocar nos módulos blindados. Nesta etapa de planejamento não abrir navegador ou iniciar agentes. A homologação manual descrita no fim é futura.
2. Execute `git status --short --branch`, `git rev-parse HEAD`, `git diff --stat`, `git diff --cached --stat` e `git ls-files --others --exclude-standard`. Registre hashes dos arquivos de entrada, incluindo não rastreados pertinentes e finais de linha. Preserve cópia local dos arquivos que serão tocados fora dos arquivos de produção. Não inclua dados pessoais. Se a árvore mudou, reconcilie cada função citada antes de aplicar mudanças.
3. Observe especialmente scripts/test_music_lune_review_and_ux_unit.cjs e tests/test_music_catalog_fixes.py, que estavam fora do índice. Não descartar, não pressupor que estejam no commit. Não alterar .gitignore ou mudanças paralelas. Referências frontend abaixo são relativas a frontend-mobile-preview/src/ e backend a src/server/.
4. Rode a bateria da seção 12 antes da primeira alteração e guarde resultados por teste. Use diretório temporário, base SQLite de teste e perfil de teste isolado. Nunca reanalisar metadados em massa, sobrescrever bibliotecas, apagar dados de usuário, alterar preferências globais, instalar, commitar, fazer push ou publicar. Remoção de downloads sempre dentro da seleção confirmada de uma playlist ou álbum.
5. Não criar exceções por nome, artista, duração, idioma, mercado, contagem, ID de vídeo ou playlist. Exemplos reais pertencem apenas aos testes e ao registro de homologação. Limites técnicos devem ter uma única configuração documentada, com unidade, motivo e teste de fronteira.

## 2. Evidência e triagem

|Prioridade|Evidência|O que ainda precisa ser demonstrado|
|---|---|---|
|P0, gravação errada|No Chrome o player avançou em Karma Chameleon, com título de vídeo e duração próxima de 4 min 12 s. Em Thriller, posição 6, o controle estava desabilitado.|O texto da linha não prova o conteúdo. Identificar ID da fonte, da gravação, do stream efetivo e da edição. O aviso pode significar falha de associação, e não ausência definitiva.|
|P0, perda de dados|O teste local de adoção cobre o caso 20 para 47 com simulação. A cópia pessoal não foi encontrada na sessão real usada.|Conservar duplicatas legítimas, remoções, ordem, edições manuais e sincronização em dois clientes. Nunca testar escrita na biblioteca pessoal por padrão.|
|P1, paginação|End of Party Sing-Along avançou de 8 para 24 e 54. A 80s Synth Pop editorial passou de 8 para 47 sem clique. Houve rolagem na segunda. Existe homônima de 32.|Comparar todas as ocorrências com a origem e repetir ambas sem rolagem. A contagem sozinha não comprova ordem.|
|P1, arte|Good News tocou pela busca com a mesma arte no resultado e no player. Nas playlists várias linhas ficaram com a nota. Karma Chameleon ganhou arte no player.|Reproduzir a partir de Quick Picks, conferir fila, recarga e reinício do servidor. Evitar tanto a arte de clipe quanto descartar a capa legítima da própria gravação.|
|P1, regressão|Na execução anterior passaram tipos, build e 94 testes Python. Duas suítes Node falharam.|Confirmar novamente as falhas de descoberta e atualização de áudio antes e depois. Não atribuir automaticamente à implementação ou à base.|

P0 impede distribuição. P1 impede aprovar o fluxo afetado. Se não houver evidência suficiente, registrar “não verificado”. Não considerar falha de rede prova de ausência da gravação.

## 3. Contrato antes do código

Separar cinco identidades. Cada uma resolve uma pergunta diferente.

|Identidade|Uso|Armadilha a evitar|
|---|---|---|
|Coleção e revisão|provider, tipo, id normalizado, mercado, locale, escopo de acesso, revisão da lista|Misturar resposta antiga, outro mercado ou outra edição|
|Ocorrência|ID estável do item da playlist, posição original, ou disco e ordinal na edição|Deduplicar por faixa ou usar índice visível após filtro|
|Item de origem|catalog_source_id ou identificador editorial original|Tocar o ID de um vídeo por ser a única informação disponível|
|Gravação e edição|referência da faixa verificada, versão, duração de áudio, edição e, quando presente, ISRC|Considerar duas edições iguais pelo nome, ou usar ISRC como prova de capa|
|Execução|entry_id da fila, geração do player, contexto e ID efetivo do recurso|Reiniciar a faixa ao corrigir a arte ou atualizar outra ocorrência|

**Arquivos de contrato.** Começar em music_catalog_models.py, music_catalog_router.py, music_catalog_engine.py, music_sources/youtube_music_catalog.py, types/musicCatalog.ts, types/musicHub.ts, types/musicLab.ts e services/musicCatalogApi.ts. Inspecionar modelos estritos e validadores de Song, Entry, AlbumRow, Page e Result. Atualizar fixtures, serializadores e testes juntos. Usar campos opcionais ou modo opt-in para manter clientes antigos. Os nomes novos abaixo são propostas, verificar equivalentes antes de criá-los.

- Separar estado da lista (loading, partial, complete, failed, cancelled) de verificação por ocorrência (pending, verified, unavailable, retryable_error) e de arte (unknown, ready, failed). Exibir uma faixa sem autorização de áudio é válido. Estado pending nunca passa a verified apenas por tempo decorrido.
- Para a lista, devolver revision, next_cursor, origin_exhausted, quantidade conhecida ou nula, posições explicitamente filtradas e issues com motivo e escopo. Contagem estimada é informativa. Contagem exata incompatível impede conclusão. Se houver próximo cursor, a lista ainda está em progresso mesmo com partial=false.
- Para a ocorrência, manter entry_id independente da resolução, position, catalog_source_id, metadados originais e um vínculo opcional com áudio verificado. Para álbuns incluir disco e ordinal global além do número impresso. Não inventar um AlbumRef a partir do título.
- Para itens pendentes, usar representação não reproduzível compatível com os validadores. Se precisar de ref sintética, derivar do ID da ocorrência e da coleção. available, can_stream, can_save_offline e can_export falsos. Nenhuma source_ref executável. Nunca enviar sentinelas para stream, rádio, download ou exportação.
- Para áudio verificado, guardar referência exata, evidência de associação, versão, duração e edição confirmadas. Para arte, registrar tipo de origem, ID da gravação ou edição a que pertence e referência de imagem validada. Não expor URLs assinadas nem credenciais no contrato.
- Cada atualização deve carregar revisão e chave da ocorrência. Nunca alterar a posição, entry_id ou número de disco durante enriquecimento. Publicar o estado e a referência de áudio numa única atualização. Rejeitar atualização de revisão diferente, ocorrência inexistente ou versão anterior.
- Exemplo de transição: ocorrência B, origem V, posição 2, pending, sem stream → mesma B, mesma V, posição 2, verified, áudio A, edição E, capa de A ou E. Se V existe duas vezes, B e C continuam distintas. Se A não puder ser confirmado, B permanece visível e bloqueada.

## 4. Backend de listas progressivas

### 4.1 Separar descoberta e verificação

Hoje open_innertube_playlist_session percorre continuações de browse e consulta next antes de retornar. advance_innertube_playlist_session consome orçamento de 8 detalhes e para em erro. O motor pagina accepted_entries e usa verified_up_to_index como condição de avanço. Isso explica o padrão de oito quando as linhas precisam de busca individual. Aumentar o orçamento só transfere espera para a primeira resposta.

1. Extrair em music_sources/ytmusic_innertube.py um parser puro de uma página de browse. Retornar itens brutos, posição global, IDs, título, créditos, versão, dados de edição, tipo comprovado, duração da origem e token seguinte. Não chamar busca, next ou download de arte no parser. Manter o filtro editorial de material não musical. Uma linha musical com metadados insuficientes recebe estado indisponível ou pendente. Linha ilegível sem identidade deve gerar lacuna explícita e issue, nunca sumir silenciosamente.
2. Em InnertubePlaylistSession armazenar páginas lidas, próximo token privado, tokens consumidos com sucesso, ocorrências ordenadas, revisão, resultados de áudio por ocorrência e bloqueio de avanço. Manter contagem de linhas brutas separada da contagem de faixas exibíveis. Fazer a primeira resposta assim que houver a primeira janela de metadados. Usar evidência direta já presente, sem esperar consultas auxiliares. Padronizar o caminho de álbum em fetch_innertube_album, hoje com gather sobre todas as faixas antes do recorte por offset.
3. Derivar identidade de playlist preferencialmente do playlistSetVideoId no escopo da coleção. Sem ID estável, usar revisão, identificador de origem e posição absoluta determinística para paginação. Nunca usar resolved_id ou unavail_* como identidade da ocorrência. Identidade posicional vale apenas dentro da revisão. A reconciliação entre revisões está na seção 9.
4. No motor, paginar o manifesto de ocorrências, não a lista de aprovadas. Se já houver dados suficientes, recortar a janela e devolver. Caso contrário buscar a próxima continuação sob lock da sessão, revalidando o offset depois de obter o lock. Não manter o lock de paginação durante busca de áudio. Cursor opaco vinculado a escopo, revisão, parâmetros e próximo offset. Repetir um pedido deve devolver as mesmas identidades, mesmo depois de a verificação avançar.
5. Marcar token como consumido só após anexar a página validada. Token repetido, página sem avanço, resposta truncada, erro, limite ou timeout com continuação pendente nunca equivalem a fim. Hoje o ramo de token repetido zera next_token. Trocar por issue explícita de progresso interrompido. Se o provedor permitir página vazia com novo token, avançar sob limite de tentativas e registrar o salto. Não pular lacunas para atingir a contagem.
6. Preservar proteção de recursos. WINDOW_CAP_PLAYLIST=500 limita a janela atual. Transformar esse teto em janela de trabalho com continuação real, sem simplesmente elevar o número. Usar cache limitado por bytes, TTL e número de sessões. Se a revisão for expulsa, responder 410 e permitir recuperação. Não confundir limite de exibição com limite de gravação de 2.000 itens. Não gravar truncado.
7. Para álbuns, garantir que o cursor continue na mesma edição e revisão. Evitar refazer toda a resolução a cada offset. Manter grupos de discos entre continuações e detectar páginas sobrepostas por identidade da ocorrência. Não ordenar toda a coleção apenas por track_number. Proteger faixas bônus, números ausentes e repetições legítimas.

### 4.2 Verificação por lote independente

Implementação recomendada para não acumular trabalhos órfãos: o cliente solicita lotes pequenos de ocorrências pendentes assim que recebe cada página. Um pedido de validação em andamento não impede baixar a página seguinte. Reaproveitar o protocolo de sessão, os limites de concorrência e as proteções do catálogo.

- Criar operação de leitura em lote, por exemplo POST relativo a /{provider}/playlists/{playlist_id}/verification e equivalente para álbum, usando as duas rotas fixadas em T1. Corpo com token opaco de sessão e entry_ids. O servidor recupera candidatos a partir da sessão. Recusar URLs e IDs arbitrários que não pertençam à revisão. Aplicar as mesmas verificações de acesso, Safe Mode, LAN, locale e mercado. Validar tamanho e duplicatas. Não abrir um proxy livre.
- Responder com resultados individuais, revisão, estado, motivo e metadados confirmados. Sucesso parcial no lote não invalida as outras faixas. Usar deadline por pedido, semáforo global por provedor além do limite por sessão, e fila limitada. Reaproveitar mapas de next e busca. Chave do resultado final inclui edição e versão, mesmo quando a consulta bruta é compartilhada. Não usar um counterpart_map por vídeo como decisão final para edições diferentes.
- Priorizar a linha solicitada, depois visíveis, depois restantes em ordem com prevenção de espera infinita. A prioridade nunca condiciona o início da paginação à rolagem. Começar com uma continuação em voo e um lote de verificação em voo por coleção. Usar os limites existentes para trabalho interno, medir latência e ajustar por configuração. Não multiplicar concorrência pelo número de abas.
- Ao desconectar, cancelar operações sem outros consumidores. Reavaliar tarefas protegidas por asyncio.shield e contagem de consumidores. Fechar clientes e liberar semáforos em finally. Se o servidor terminar após cancelamento, não publicar em outra sessão. Não criar tarefa em segundo plano por linha.
- Se uma lista antiga vier sem protocolo novo, usar paginação sequencial compatível com os sinalizadores existentes e não inferir prova de áudio pela extensão do ID. Versionar chaves de cache para impedir que snapshots antigos com clipes sejam reusados como verificados.

### 4.3 Condição objetiva de conclusão

```text
completa = origem explicitamente esgotada
        E nenhum cursor restante
        E revisão única
        E todas as posições explicadas por ocorrência ou exclusão editorial comprovada
        E nenhuma falha de leitura, lacuna ou truncamento
        E total exato compatível quando disponível

verificação encerrada = nenhuma ocorrência pendente ou em processamento
reprodução permitida = áudio confirmado + política de acesso + recurso compatível
```

Uma lista completa pode ter gravações indisponíveis. Informar separadamente quantas posições chegaram, quantas estão em verificação e quais falharam. Para clientes antigos manter hasIncompleteOrigin e a distinção entre filtragem legítima e erro. Não acumular para sempre um erro transitório já resolvido nem apagá-lo porque outra página teve sucesso. Guardar pendências por página e por ocorrência.

## 5. Confirmar áudio antes de tocar

### 5.1 Investigar com dados, antes de alterar pontuação

1. Em ambiente de teste autorizado, capturar para cada caso a linha original de browse, o par do mesmo wrapper de next, os resultados filtrados de songs e a faixa na edição oficial. Registrar somente campos necessários. Não guardar cookies, cabeçalhos, arquivos de áudio, URLs assinadas ou histórico pessoal. Criar fixtures mínimas sanitizadas separadas dos testes reais.
2. Em _extract_playlist_item_watch_fields e _extract_panel_renderer_vid_and_vtype, provar que tipo e ID pertencem ao mesmo endpoint. Não emprestar o tipo de um botão de outro vídeo. Em _index_playlist_next_rows, examinar todos os pares do wrapper. Testar que nenhum ATV empresta créditos aos demais. Não aceitar associação ambígua ou com artista, título ou versão conflitantes.
3. Em _parse_responsive_list_item, a classificação padrão já exige evidência afirmativa. Em _resolve_playlist_row_from_search_items preservar a exigência existente de Song._source_audio_type e testar a perda desse atributo em cache serializado. Auditar também os outros parsers que produzem Song, o fallback de youtube_music_catalog.py e o caminho de álbum. Não concluir que todo resultado existente seja clipe. Exigir prova por candidato.
4. Separar duração do vídeo, duração esperada da faixa da edição e duração retornada pela fonte. O comparador atual permite razão 0,55 a 1,65 quando a origem é OMV. Um clipe narrativo longo pode eliminar o áudio correto. Para Thriller medir efetivamente os três valores, a rejeição e a disponibilidade por mercado. Essa hipótese ainda não foi comprovada. Não alterar o limiar até passar pelo exemplo. Se só existir a duração do clipe, ela não pode atuar como duração de referência do álbum.
5. Manter os dados originais do catálogo para diagnóstico. Usar título limpo apenas para comparação e exibição quando comprovado. Não apagar expressões de versão ao remover marcadores de vídeo. Nunca tornar uma fonte segura apenas mudando o texto.

### 5.2 Matriz de decisão em music_sources/album_audio_matcher.py

|Evidência|Decisão|
|---|---|
|Faixa editorial diretamente identificada como áudio oficial, com créditos e sem inconsistência|Usar referência própria e duração da faixa. Confirmar edição se houver restrição explícita.|
|Vídeo com contraparte oficial distinta e inequívoca vinculada pelo provedor|Confrontar artista principal, título, versão e edição exigida. Validar duração contra a referência musical quando houver. Usar só o ID da contraparte.|
|Busca textual sem associação explícita|Tratar como descoberta. Exigir confirmação independente na listagem da edição ou vínculo confiável de gravação e versão. Uma pontuação alta não autoriza reprodução sozinha.|
|Edição original conhecida e candidato de outra edição|Rejeitar substituição automática. Não herdar arte da edição alternativa.|
|Sem edição original identificável|Permitir gravação própria comprovada pelo provedor, mantendo edição desconhecida se necessário. Não escolher uma coletânea ou remaster por popularidade. Se as versões forem ambíguas, bloquear.|
|Vídeo do usuário, clipe original sem áudio distinto, candidato sem prova ou empate entre versões|Não tocar. Exibir indisponibilidade ou aplicar filtro editorial existente quando comprovadamente fora do escopo musical.|
|Falha de rede, limite, sessão expirada|Manter a posição e permitir tentar novamente. Nunca substituir pelo vídeo nem declarar ausência permanente.|

- Aplicar rejeições antes da pontuação. Verificar artista principal por ID quando disponível, créditos convidados, título base, versão nos dois sentidos, edição, ISRC quando fornecido e duração oficial. Diferenciar ao vivo, acústico, remix, instrumental, demo, regravação, remaster, versão limpa/explícita, rádio, edição longa e outras variantes oferecidas pelo catálogo. Usar metadados estruturados e normalização testada, evitando confundir parte do título com versão. Comparar version_tag além do título. Não descartar termos entre parênteses indiscriminadamente.
- Reusar duration_tolerance_ms para duas durações musicais comparáveis após avaliar arredondamento. Testar limite inferior, superior e ausência. Duração próxima não identifica uma gravação. Não penalizar uma versão ao vivo explicitamente pedida, nem trocá-la pela de estúdio. Pontuar apenas candidatos elegíveis. Quando persistir ambiguidade entre gravações diferentes, falhar de forma segura.
- Usar o mesmo validador nos caminhos direto, next, busca, álbum, cache, retomada, rádio iniciado a partir da linha e operação offline. Não misturar classes de erro. Expor um código interno limitado por motivo, sem acrescentar detalhes técnicos à UI.

### 5.3 Provar o que chega ao player

Em components/music/player/MusicAudioEngine.tsx, resolveEntryAudioSource prioriza blob por recording_id e depois track_id, source_ref.external_id e referência da fila. O stream_audio de music_router.py reconhece um arquivo local ou um ID de YouTube por formato. Extrair só áudio de um videoclipe também gera um stream de áudio válido. Isso não comprova versão.

1. Em MusicHubShell.handlePlaySong e songToQueueEntry carregar o vínculo de gravação verificada na entrada da fila. Não encontrar a linha clicada só pelo ID da música. Testar o risco de selecionar a última repetição. Passar a chave da ocorrência ou índice exato após filtro, preservando provider e edição. Não reutilizar alias inconsistente. Tratar gravações locais escolhidas diretamente pelo usuário separadamente.
2. Criar função única para escolher recurso compatível com o vínculo. Blob local só vale quando procedência e versão correspondem. Se desconhecidas, não descartar ou substituir o arquivo existente. Para a ação de catálogo, usar o stream correto se online, senão avisar indisponibilidade. Ao tocar arquivo local explícito, preservar o fluxo local. Não gerar stream com entry_id, unavail_ ou recording_id opaco.
3. Vincular cache de pré-resolução em musicPlaybackResilience.ts a provider, ID verificado, versão/edição relevante e qualidade. Comparar o identificador exato decodificado do caminho. Na troca de fonte invalidar cache, preload e deck de espera da entrada afetada. Aplicar ao primeiro play, próxima, avanço automático, repetição, retomada, troca de dispositivo e nova resolução após 403/410. Não redirecionar uma falha para outro vídeo.
4. Na rota de catálogo compatível, validar vínculo emitido no servidor ou revalidar o ID contra os dados do provedor antes de servir. Não confiar num booleano enviado pelo cliente. Em music_sources/stream_proxy.py comparar o identificador efetivamente resolvido com o solicitado, checar metadados incompatíveis e manter proteção de URL, Range e retry restrito ao mesmo item. Não bloquear o fluxo genérico de arquivos pessoais. Garantir autorização em cada requisição, inclusive após refresh.
5. Antes de liberar áudio de uma fonte suspeita, interromper se a identidade for divergente. Usar duração obtida pelo decodificador como defesa complementar quando comparável. Não iniciar com o clipe para descobrir o erro depois. Uma incompatibilidade invalida aquela resolução, não a biblioteca. Download e exportação devem obedecer ao mesmo vínculo.
6. Registrar em teste, sob identificador temporário, ocorrência → ID original → ID de áudio aprovado → recurso efetivo local/remoto → ID do extrator → duração do player → edição. Confirmar avanço de currentTime e resposta de mídia. Quando legalmente disponível, comparar amostras decodificadas ou impressão acústica com referência oficial da mesma gravação, tolerando diferenças de codec e silêncio inicial. Se a prova de versão for insuficiente, bloquear. Não reportar escuta ou comparação acústica se só houve inspeção de metadados.

## 6. Frontend progressivo e fila contínua

### 6.1 Um único responsável pelo carregamento

1. Em components/music/hub/screens/MusicPlaylist.tsx preservar a proteção loadedRouteRef já introduzida. Preservar o compartilhamento já existente em RemotePlaylistReader e migrar o laço independente de repairCatalogPlaylist conforme T4.
2. Usar chave com tipo, provider, id normalizado, locale, market, escopo, modo online e geração. Em troca de rota ou recarga, invalidar a geração de forma síncrona, liberar assinaturas, abortar requisições sem consumidores, limpar timers e não renderizar linhas da chave anterior. Checar sinal e geração antes de atualizar estado, cache, fila ou notificação, inclusive em catch/finally. Nenhum hook depois de retorno condicional.
3. Em services/musicCatalogApi.ts manter o mesmo contexto em todas as páginas. Distinguir bypassCache local de refresh do servidor. A rota de playlist observada não recebe refresh como a de álbum. Implementar reabertura explícita de sessão no backend para recuperação, validada em teste. Não responder com cursor de uma sessão vencida a partir de RAM ou IndexedDB. Nunca cair em cache após 401/403, cancelamento ou troca de sessão.
4. Guardar por revisão um mapa de ocorrências, uma sequência de chaves, um mapa de posições e um conjunto de cursores confirmados. Validar referência e revisão inclusive na primeira página. Página repetida com mesma ocorrência e posição é idempotente. Mesma posição com outra identidade ou mesma identidade em outra posição na mesma revisão é conflito. Atualizar por chave os enriquecimentos, preservando a substituição por entry_id que mergeRemotePlaylistEntries já faz e adicionando o controle de seq.
5. Aplicar o fluxo seguinte a playlists e álbuns. Não ligar fetch de páginas a IntersectionObserver, rolagem, clique ou fim da fila.

```text
abrir(chave):
  iniciar geração e estado vazio da chave
  enquanto houver demanda e geração válida:
    buscar primeira página ou o cursor confirmado anterior
    validar geração, identidade, revisão, posições e avanço
    se inválido: preservar último estado válido, registrar erro e parar
    integrar atomicamente a página e publicar linhas
    enfileirar verificação de pendências sem aguardar conclusão
    se não há continuação: avaliar completude e sair
    iniciar continuação imediatamente
  ao sair: liberar recursos da leitura, sem cancelar validação ainda necessária
```

6. Ao falhar uma continuação, continuar exibindo e tocando linhas válidas. Retry repete só a página que falhou. Em cursor expirado reabrir uma vez sem cache de sessão, comparar revisão, recompor em memória e substituir atomicamente. Se mudou a revisão não unir resultados. Repetição de erro exige ação explícita. Em 429 respeitar Retry-After e evitar rajada. Em 5xx/timeout aplicar tentativas limitadas com atraso crescente e variação. Em 401 orientar pareamento, em 403 cancelar e limpar conforme política existente. Não exibir dois botões de retry para o mesmo motivo.
7. Em MusicRelease.tsx preservar o onPage de completeAlbum e migrar a deduplicação para a identidade de T1. Encaminhar todo consumidor à mesma leitura. Não iniciar download de coleção ou salvar como integral com manifesto incompleto. Garantir que cancelar o download não interrompa a tela e vice-versa.
8. Preservar MusicTrackList virtualizada. Reusar referências das linhas não alteradas, agrupar patches por quadro ou lote e evitar reconstruir todas as listas por resposta individual. Medir também o caminho de playlist pessoal. Fazer busca e sort sobre projeção derivada, sem mutar ordem canônica. Na ordem personalizada usar posição original. Manter a âncora de scroll e foco quando linhas mudam. Arte com tamanho reservado e fallback sem salto.
9. Cabeçalho deve informar quantidade carregada enquanto houver páginas ou lacunas. Mostrar total só se confiável. Verificação em andamento tem estado distinto de indisponibilidade. Usar status discreto, anúncios agrupados e alerta acionável só em erro. Reutilizar MusicPlaylistSortMenu, MusicBottomSheet, MusicHero, MusicActionButton e tokens existentes. Não remover paginação da busca geral, que está fora do pedido. Traduzir pt-BR/en-US em musicHubTranslations.ts e conferir composição em translations.ts. Remover fallback textual monolíngue no caminho afetado de MusicTrackList.

### 6.2 Tocar cedo sem perder o final

- Ao tocar linha, Play ou Shuffle, iniciar assim que existir uma ocorrência elegível. Não aguardar loadAllRemotePlaylistPages. Se nenhuma estiver pronta sinalizar verificação e não iniciar áudio inesperadamente após sair da tela. Uma linha pendente nunca deve tocar a seguinte por engano.
- Usar em store/useMusicPlayerStore.ts uma identidade de contexto contendo revisão, geração, ordenação e filtro do instante do clique. Manter currentEntry, userQueue, contextQueue, contextBaseOrder e autoplayQueue independentes. Atualizar apenas o trecho futuro do contexto ativo. Não voltar para faixas anteriores ao ponto já tocado. Não recriar entry_ids existentes nem reiniciar o deck quando chega arte.
- Se a próxima posição estiver pendente, priorizar sua resolução. Ao final do que chegou, distinguir espera, falha recuperável e fim verdadeiro. Não disparar rádio ou repetir a lista parcial enquanto o contexto está avançando. Ao confirmar indisponibilidade, pular só aquela ocorrência na reprodução contínua, mantendo a linha. Evitar loop se todas estiverem bloqueadas.
- Em shuffle, inserir novas ocorrências elegíveis entre as futuras, uma vez por ocorrência. Não reembaralhar o que já foi tocado, desfazer reordenações manuais ou recolocar itens removidos da fila. Troca de contexto cancela extensões do anterior. Na troca de tela cancelar o carregador visual antigo. Se a reprodução ainda depender da lista, manter apenas o consumidor do player com controle próprio e cancelamento ao substituir a fila.
- Em persistSessionSnapshot e rehydrateLastSession preservar restauração pausada, posição e ordem. A segmentação já está em andamento. Aplicar T0 e T5. Não guardar tokens expirados como mecanismo de retomada. Se a revisão mudou, preservar a fila já conhecida e oferecer recuperação segura.

## 7. Capa consistente no card, linha, fila e player

### 7.1 Diagnóstico reproduzível

Percorrer MusicHome.quickPickSongs → MusicQuickPicksGrid → MusicHubShell.handlePlaySong → songToQueueEntry → playEntries → persistSessionSnapshot → rehydrateLastSession → useMusicPlayerCover → MusicPlayerBar/MusicNowPlaying/MusicQueue/MusicAudioEngine. Conferir também MusicDriveMode, MusicPopoutMiniPlayer, handoff e MediaSession. Para playlist acompanhar remoteEntriesToTrackRows → MusicTrackList e, na cópia, toCatalogSnapshot → adoptCatalogPlaylist → baseRows.

- Em cada etapa comparar ocorrência, provider, referência de faixa, recording_id, album_ref, release_id, art, album_art, cover_blob_key, cover_url, origem e motivo de rejeição. Comparar conteúdo ou chave canônica, não a igualdade literal de blob URLs. Registrar se houve falha HTTP, decodificação, permissão, sessão ou edição.
- O ramo que zerava arte device com albumRef já foi alterado no checkout. Não afirmar que ele explica sozinho Good News. Em MusicHome a diversidade elimina itens com base em título sem parênteses e artista. Essa chave pode servir à curadoria, nunca à identificação de gravação. Conferir se a fila usa exatamente o objeto clicado.
- MusicTrackList consome song.art diretamente, enquanto o player consegue recuperar edição. A regra atual descarta arte da contraparte sem dois IDs de álbum iguais. Isso pode deixar linhas vazias quando o vídeo não tem álbum. O caminho oposto, usar qualquer álbum encontrado, é igualmente incorreto.

### 7.2 Resolver a arte pela procedência

1. No backend, antes de registrar a URL opaca em youtube_music_catalog.py, verificar origem semântica, tipo do item e vínculo. Reutilizar validação e recodificação existentes. Rejeitar thumbnail de vídeo, imagem do cabeçalho de playlist, avatar, banner e arte de álbum não correspondente. Proporção quadrada e domínio permitido não provam identidade. Uma arte do próprio ATV comprovado é válida mesmo sem álbum na linha, desde que não contradiga uma edição exigida. Em vídeo sem contraparte, só admitir arte da edição comprovada separadamente.
2. Em services/musicCoverArt.ts centralizar candidatos numa função pura. Conservar primeiro a imagem válida já apresentada para a mesma identidade. Depois verificar arte própria comprovada, cache local compatível, arte da edição exata e outros registros da mesma identidade com procedência. Se houver edição explícita, excluir arte de outra, inclusive de offlineIndex. Sem prova, ícone padrão. Nunca usar título+artista ou primeiro disco do artista como evidência. Revisar resolveRecordingCoverCandidates e os fallbacks de services/musicHome.ts. Não modificar o mosaico da playlist como entidade.
3. Resolver referências com normalizeEditionCoverRef, sameCoverEdition e offlineCoverBelongsToEdition. Não comparar apenas o sufixo de um release_id. Não atribuir a todas as ocorrências a arte do álbum do contexto se o item pertence a outro. Na playlist pessoal incluir savedAlbums e listeningHistory nas dependências da projeção que os utiliza. Evitar percorrer o histórico inteiro para cada linha, criando índices memoizados por identidade comprovada.
4. Em services/musicEditionCover.ts e hooks/useMusicEditionCover.ts reaproveitar deduplicação, cache de probes, limite de recuperação e cooldown. Fazer a mesma resolução em linhas visíveis e player sem criar um hook para todas as linhas fora da janela. Separar cache por gravação e por edição. Priorizar player, depois linhas visíveis, depois pequena margem. Sem download de imagem no caminho crítico do áudio. Preservar a imagem válida até a nova decodificar, exceto quando muda a identidade ou o acesso é bloqueado.
5. Para capa quebrada, tentar bytes locais válidos e depois consultar a própria faixa por ID verificado ou a edição exata. Inspecionar fetch_innertube_song antes de confiar em resultado de rádio. Conferir a referência retornada. Persistir somente imagem decodificada, MIME e tamanho válidos, via proxy autorizado. Não liberar URLs externas arbitrárias para fazer o player aceitar uma imagem. Se o identificador de arte do servidor expirar, recuperar com referência durável. Não persistir blob: nem URL temporária. Revogar object URLs após o último consumidor.
6. Implementar teto de tentativas por chave e janela, incluindo falhas de decodificação. MAX_RECOVERIES limita simultaneidade e não prova limite de tentativas. Coalescer requisições entre superfícies. Limpar erros quando src ou identidade muda. Em offline/Safe Mode seguir bloqueios existentes. Não usar cache negativo permanente para timeout. Não repetir fetch por render.
7. Em toCatalogSnapshot conferir a procedência de art_path em cada linha. Estender o contrato cliente/servidor para guardar referência durável validada por ocorrência, incluindo edição e chave da arte quando aplicável. Não gravar chave IDB privada como URL compartilhada. Restaurar a partir do vínculo, inclusive se o registro de biblioteca ainda não hidratou. Não sobrescrever cover_url válido ou manual. Atualizar apenas campos de arte sem reiniciar playback.

## 8. Persistência e compatibilidade

- Conferir music_router.py (CatalogPlaylistTrack, CatalogPlaylistSnapshot), music_library.py, services/musicApi.ts, services/musicOfflineDb.ts, store/useMusicStore.ts e os sanitizadores de sincronização. Testar ida e volta de cada campo novo por JSON, SQLite, IDB e sync. Se houver validação extra=forbid, atualizar servidor antes de enviar o novo formato. Não editar só o TypeScript.
- O snapshot compartilhado é inserido com ON CONFLICT DO NOTHING. Reenviar a lista completa ao endpoint atual pode devolver a cópia antiga. Manter uma base de importação imutável identificada por revisão, separada da playlist editável e do progresso por ocorrência. Persistir progresso com a própria playlist e sincronizá-lo, evitando que novo dispositivo receba só as 20 originais. Não substituir silenciosamente o snapshot antigo pela lista editada.
- Se precisar de nova store ou índice, migrar incrementalmente, testar upgrade bloqueado por aba aberta, quota, versão antiga e rollback. Preferir campos opcionais compatíveis. Nunca apagar DB, offline_index, blobs, histórico ou configurações para resolver um erro. Não escrever no boot em massa. Migrar a playlist em questão quando solicitada.
- O checkout já usa união das remoções em musicOfflineDb e music_library. Testar a preservação ponta a ponta com mais de 500 remoções e manter removedSourceKeys de T8. Compactar somente com prova de revisão reconhecida pelos clientes e preservação das exclusões. Se os dados antigos já perderam a prova, não preencher lacunas ambíguas automaticamente.

## 9. Completar a cópia de 20 para 47

### 9.1 Implementar primeiro uma função pura, sem escrita

Entradas: B é a base original salva, L é a playlist pessoal mais recente, R é o manifesto remoto integral e coerente. Saída: plano de inserções com âncoras, ocorrências preservadas, exclusões respeitadas, conflitos, versão esperada de L e motivo de eventual bloqueio. Não usar o nome da playlist para localizar B ou R. Confirmar provider, ID editorial normalizado e playlist_id exato.

1. Em repairCatalogPlaylist obter somente a base necessária, preferindo leitura por ID se a API for ampliada. Não percorrer toda a biblioteca para atualizar registros. Obter R pelo leitor comum. Recusar snapshot stale, revisão mista, lacunas, cursor pendente, erro de origem, limite ou total contraditório. Distinguir faixa real indisponível de verificação pendente. Não congelar pendências como indisponibilidade definitiva.
2. Indexar B, L e R por ocorrência de origem. Para registros antigos sem chave, reconciliar com source_id, IDs de áudio equivalentes comprovados, versão, edição e ordinal de repetição entre âncoras. Confirmar correspondência única e monotônica antes de usar o caminho legado de prefixo. Não inferir equivalência por texto. Se o identificador mudou por conversão vídeo→áudio, usar catalog_source_id para a associação, jamais para playback.
3. Manter cada entrada editada de L com seu entry_id, posição relativa, release_id, dados manuais, added_at e vínculos pessoais. Manter também adições pessoais e itens que saíram do catálogo. Se estava em B e não está em L, considerar removido para esta operação, inclusive sem tombstone. Não restaurar entradas apagadas ou uma playlist excluída durante o processo.
4. Para cada ocorrência de R ainda não importada, ignorar remoções e ocorrências já mapeadas. Não usar Set de recording_id para eliminar repetições. Uma faixa repetida em posições distintas precisa de dois entry_ids e pode compartilhar um único registro de gravação. Uma entrada pessoal igual a uma candidata remota exige regra explícita de correspondência, sem apagar ou converter silenciosamente a pessoal.
5. Se L preserva a ordem original, inserir lacunas entre âncoras correspondentes. Para sufixo de prefixo comprovado, anexar o sufixo na ordem remota. Se houve reordenação manual, nunca ordenar L de novo. Inserir apenas em intervalos inequívocos. Se âncoras entrarem em conflito, preservar L e interromper com explicação antes de escrever. A política conservadora é preferível quando não há prova de intenção.
6. Gerar ID determinístico e não colidente para novas ocorrências, compatível com o formato do sync e remoções legadas. Persistir o mapeamento para a segunda execução. Gerar posições consecutivas na cópia local sem perder position da origem. Não sobrescrever gravação existente para corrigir automaticamente uma associação antiga. Se o áudio de um registro antigo for duvidoso, bloquear a reprodução desse vínculo e oferecer verificação dirigida.
7. Aplicar a seguinte tabela de casos antes de conectar à UI.

|Base e situação|Resultado esperado|
|---|---|
|20 originais intactas, 47 remotas em revisão compatível|27 inserções, 47 ocorrências, ordem integral|
|Uma das 20 removida e nenhuma adição pessoal|27 inserções, 46 ocorrências, removida continua ausente|
|Uma remoção, uma adição pessoal, nome e ordem editados|27 inserções quando o sufixo for comprovado, 47 no total, alterações preservadas|
|Mesma gravação nas posições 3 e 28, IDs de ocorrência distintos|Manter as duas se a segunda não foi removida|
|Executar de novo após remover a ocorrência 28 recém-importada|Zero reinserções dessa ocorrência|
|Prefixo antigo aponta para vídeo e novo para áudio verificado|Associar pela ocorrência original, não duplicar, não tocar vídeo|
|Origem reordenada sem identidade inequívoca, ou baseline ausente|Sem escrita. Informar conflito e manter a cópia|
|Playlist excluída em outra aba durante fetch|Cancelar. Não recriar nem reativar sincronização|

### 9.2 Escrita e sincronização

- Fazer toda a rede fora da transação IndexedDB. Abrir readwrite apenas nos stores necessários. Reler L, checar revisão e exclusão. Se mudou, recalcular com a última versão ou abortar sem efeitos. Não confiar só em updated_at de baixa precisão. Proteger duas abas com controle de revisão e transação atômica.
- Inserir apenas gravações ausentes e novas ocorrências. Preservar manual_override_fields, downloads, favoritos, capas válidas, descrição, pasta, ordenação e dados de terceiros. Em exceção abortar tudo. Se nada mudou, não alterar timestamps nem disparar sync. Atualizar Zustand somente após commit e evitar substituir estado mais recente.
- Enfileirar atualização só da playlist e referências necessárias pelo musicLibrarySync. Garantir recuperação se o processo cair entre commit e enqueue, via outbox durável ou marcador de pendência idempotente. Reconciliar conflito de revisão e tombstones no servidor. Testar perda de conexão, reconexão e reabertura por outro dispositivo.
- Revisar remoção em MusicRelease, MusicPlaylist e musicAlbumDownload. O conjunto confirmado precisa ser subconjunto da coleção selecionada. Recalcular se a seleção mudou, proteger compartilhados conforme confirmação existente e jamais implementar exclusão global. Não alterar biblioteca ao remover só downloads.

## 10. Ordem de implementação

Usar exclusivamente T0–T9 no início do documento. As seções seguintes especificam os testes e o aceite.

## 11. Matriz de testes automatizados

Usar Python para parser, matcher, sessão, proxy e SQLite. Usar Node/TypeScript para reducer, fila, resolução de arte, IDB e sync. Preferir testes de comportamento com relógio controlado, respostas fora de ordem e erros injetados. Testes que procuram substrings no código não bastam.

|ID|Preparação e estímulo|Assert obrigatório|
|---|---|---|
|L01|Coleções com 0, 1, 8, 9, 47, 50, 51, 54, 499, 500, 501, 1.500, 2.000 e 2.001 posições|Ordem e identidade exatas, limites de persistência explícitos, nenhuma falsa conclusão|
|L02|Reter resposta de áudio da primeira linha e liberar páginas seguintes|Última página visível antes de resolver a primeira, sem ação do usuário|
|L03|Entregar mesma página duas vezes, sobrepor fronteira, repetir música com outro entry_id|Sem duplicar ocorrência, sem eliminar repetição legítima|
|L04|Cursor A→B→A, token repetido na origem, página vazia, próxima revisão diferente|Parada limitada, estado parcial e recuperação sem misturar revisões|
|L05|Trocar A→B→A, locale e modo offline com pedidos ativos, desmontar e remontar em StrictMode|Nenhuma escrita tardia, requisições e timers liberados, sem loop|
|L06|401, 403, 410, 429, 503, timeout, retorno de stale|Erro correto, bloqueios respeitados, retry limitado, sem apagar linhas válidas|
|L07|Álbum multidisco com repetição, bônus e falha na segunda página|Primeira página tocável, erro visível, retry sem duplicação, mesma edição|
|Q01|Tocar segunda ocorrência antes do fim, enfileirar faixa manual, embaralhar e restaurar ordem|Entrada correta, sem reinício, manual preservada, extensão única|
|Q02|Pular para o fim antes de chegarem páginas e depois trocar contexto|Sem rádio prematuro, sem anexar ao contexto errado|
|Q03|Restaurar sessão maior que 200, com remoção e shuffle|Pausada, posição e próxima sequência corretas, sem ressuscitar removidas|
|A01|Clipe narrativo longo, ATV da edição correta, referência oficial curta|Aceitar só o ID oficial comprovado, mesmo com duração do vídeo discrepante|
|A02|Mesmo nome com demo, live, remaster, cover, regravação e edição diferente|Bloquear versão conflitante, aceitar versão explicitamente correspondente|
|A03|Dois ATVs incompatíveis no wrapper, ID e tipo de endpoints diferentes ou evidência ausente|Nenhuma associação por ordem ou suposição|
|A04|Fila correta, mas blob, alias, cache ou resolvedor aponta para clipe|Nenhum byte dessa fonte é reproduzido. Revalidar ou bloquear|
|A05|403/410 durante Range, preload, transição de deck, download offline|Repetir apenas recurso autorizado, sem salto de versão|
|C01|Card remoto, local com album_ref, fila restaurada antes da hidratação|Mesma arte ou fallback recuperado sem alterar geração de áudio|
|C02|Imagem 404, MIME falso, bytes inválidos, blob revogado, URL antiga|Fallback correto, tentativas limitadas, nenhuma imagem quebrada|
|C03|Mesma faixa em duas edições, histórico homônimo e thumbnail quadrada de vídeo|Sem contaminação entre capas, ícone quando não há prova|
|C04|Vários consumidores da mesma capa, offline e Safe Mode durante fetch|Deduplicação, cancelamento seguro, sem envio indevido ou vazamento de URLs|
|S01|Todos os casos da seção 9, segunda execução e duas abas|Mudança mínima, idempotente e preservando exclusões|
|S02|Quota esgotada, falha de transação, queda após commit e conflito remoto|Rollback local ou retomada durável sem duplicação|
|S03|Mais de 500 remoções e sincronização com cópia antiga|Nenhuma remoção reaparece|
|S04|Remover downloads de uma seleção com faixa compartilhada|Outras coleções e arquivos fora do escopo intactos|

Para desempenho medir tempo até a primeira linha, primeira faixa tocável, lista integral, requests simultâneos, nós montados, renders por página, memória após trocas e tempo de rolagem. Comparar mesma máquina, rede e coleção com baseline. Não inventar SLA. Exigir concorrência dentro dos limites, DOM proporcional à janela visível, zero solicitações de mídia por linha fora da janela sem prioridade e ausência de crescimento contínuo após desmontagem.

## 12. Comandos de regressão e falhas conhecidas

Executar futuramente na raiz do projeto, em PowerShell, com dependências já existentes. Registrar saída, duração e código de cada comando. Não instalar se faltar algo. Para arquivos novos acrescentar os testes aos comandos ou à descoberta automática.

```powershell
git diff --check
if ($LASTEXITCODE) { throw 'Falha na regressão' }
python -m pytest tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py -q
if ($LASTEXITCODE) { throw 'Falha na regressão' }
python -m pytest tests/test_music_library_sync.py tests/test_music_catalog_fixes.py tests/test_youtube_music_catalog.py tests/test_album_audio_matcher.py tests/test_music_catalog_contract.py tests/test_music_cover_origin_shield.py tests/test_music_stream_export.py -q
if ($LASTEXITCODE) { throw 'Falha na regressão' }
node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json
if ($LASTEXITCODE) { throw 'Falha na regressão' }
$musicFailures = @()
foreach ($suite in Get-ChildItem -Path scripts -Filter 'test_music_*.cjs' -File) {
    node $suite.FullName
    if ($LASTEXITCODE -ne 0) { $musicFailures += $suite.Name }
}
if ($musicFailures.Count) { throw ($musicFailures -join ', ') }
Push-Location frontend-mobile-preview
try {
    node node_modules/vite/bin/vite.js build
    if ($LASTEXITCODE -ne 0) { throw 'Vite build failed' }
} finally { Pop-Location }
```

- test_music_discovery_ui_unit.cjs procurou MusicMoodStripGrid e MusicCategoryCardGrid em Explore. Verificar componentes efetivamente usados, acesso às categorias e navegação. Se o contrato visual foi perdido, corrigir o produto. Se a responsabilidade mudou, testar o comportamento no ponto atual. Não inserir imports mortos para passar.
- test_music_offline_replace_unit.cjs procurou o literal refresh: '1'. O cliente observado usa opts.refresh === true e params.set('refresh', '1'). Capturar a URL efetiva em teste, verificar cache canônico, parâmetro enviado em refresh e ausência em requisição normal. Reexecutar a suíte inteira, pois a primeira falha pode ocultar outras.
- Não aceitar exit code final de um laço que ignorou falhas intermediárias. Uma falha anterior documentada não é automaticamente permissão para distribuir. Separar regressões novas, incompatibilidades de testes e problemas de ambiente.

## 13. Homologação futura com o aplicativo real

Esta etapa não foi executada durante a redação do plano. Só executar quando a etapa de implementação e o uso de navegador forem autorizados. Não iniciar agentes durante este planejamento.

1. Confirmar commit, hash do bundle servido e processo do projeto. O start_server.bat da raiz usa porta 8100 e só compila se dist/index.html estiver ausente. Fazer build explícito após editar frontend. Reiniciar apenas instância de teste identificada após mudar backend. Não usar start_all.bat, túnel ou porta presumida. Para diagnóstico usar IMAGEX_SKIP_STARTUP_MAINTENANCE=1 apenas no processo de teste para evitar a manutenção observada de 429 thumbnails. Não mudar a configuração permanente.
2. Usar o mesmo host, porta, perfil e idioma do cenário. localhost e 127.0.0.1 têm armazenamento de origem diferente. Se a cópia não aparecer, verificar perfil e origem antes de concluir que se perdeu. Não copiar credenciais nem escrever na biblioteca pessoal. Conferir service worker e bundle sem limpar dados do usuário.
3. Usar as referências abaixo exclusivamente como casos de homologação, obtidas no histórico do Chrome. Abrir pelo resultado editorial de All, pois o filtro Playlists mostrou homônimas. Se o catálogo variar, registrar a data, mercado e lista bruta atual.
   - End of Party Sing-Along — VLRDCLAK5uy_l0Rvhv_hLSjDlZpgR3TnnGxIOKAZ3BH2w. Referência histórica de 54 posições.
   - 80s Synth Pop — VLRDCLAK5uy_n1i-4KsL0HZ9pwtz4ANf8UgZerROiCH5Q. Referência histórica de 47 posições.
4. Fazer rodada fria e quente para cada lista. Abrir, deixar no topo sem clique nem rolagem até estabilizar, registrar transições e requisições. Comparar manifesto inteiro com sequência independente de browse, incluindo duplicatas e posições filtradas. Virtualização significa que contar os nós do DOM não basta. Em segunda rodada tocar a primeira elegível enquanto o restante está em voo, filtrar, navegar até o fim e trocar de rota rapidamente. Verificar também um álbum real com várias páginas.
5. Em End of Party conferir Take On Me, Bohemian Rhapsody, Thriller, Karma Chameleon, Mr. Brightside e outros casos de versão suspeita, inclusive Something (Demo) e Total Eclipse Of The Heart (Re-Recorded). Uma versão diferente pode ser a escolha original do catálogo. Não normalizar para a versão de estúdio por preferência. Para cada caso anotar a cadeia da seção 5, comparar a edição e duração oficiais e verificar a capa da linha, da fila e do player. Para Thriller exigir o áudio da faixa do álbum, sem trechos narrativos, ou bloqueio comprovado sem stream do clipe.
6. Para Good News registrar se apareceu naturalmente em Quick Picks. Tocar pelo card, abrir fila e player expandido, aguardar avanço, pausar, recarregar e reabrir o app. Conferir arte, posição e ausência de autoplay. Repetir com perda de rede e imagem inválida em ambiente isolado. Se não aparecer em Quick Picks, registrar limitação. Busca, componente isolado e fixture complementam o teste, não substituem a reprodução daquele cenário.
7. Para 80s usar uma cópia isolada da estrutura legada com as primeiras 20 ocorrências reais. Aplicar alterações e remoções na cópia, completar, fechar, reabrir, sincronizar e repetir. Comparar JSON semântico antes/depois de todos os registros afetados e hashes das playlists alheias. Distinguir cópia de teste com dados reais de correção na conta pessoal.
8. Validar em 360×800, 390×844, 768×1024, 1024×768, 1440×900 e 1920×1080. Capturar estados inicial, parcial, concluído, falha, fallback e fila. Checar temas oficiais, pt-BR/en-US, teclado, foco, motion reduzido e disableAllAnimations. Medir controles irmãos com delta de altura zero, ausência de clipping e overflow, imagens concluídas sem naturalWidth zero, ícones retos no hover, clique a 3 px do topo, zero erros de console. Comparar capturas com o visual original. Corrigir e recapturar problemas.
9. Registrar por cenário ambiente, revisão, ação, esperado, observado, evidência e status aprovado/falhou/bloqueado. Avaliar qualidade visual, consistência, usabilidade, responsividade, acessibilidade, desempenho, fidelidade e integridade com evidências. Não atribuir nota de validação real ao que não foi executado.

## 14. Entrega direta no checkout

Preservar as alterações locais anteriores. Relatar arquivos alterados, testes com resultado, evidência real e limitações. Sem empacotamento, instalação, commit, push ou release. Em reversão retirar apenas mudanças próprias identificáveis e manter biblioteca e downloads intactos. Não declarar pronto para produção com perda de dados, gravação incorreta ou fluxo obrigatório sem comprovação.
