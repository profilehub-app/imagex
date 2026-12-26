# Music Hub — registro de validação

Base local `81572a2`, alterações no checkout, Windows, rodada inicial com o servidor do projeto na porta 8100, dados de teste separados da biblioteca pessoal. A revisão do Git identifica a base. A página servida pela rede local apontou para `index-px45C_Z7.js` e o recurso retornou HTTP 200.

## Atualização de 26 de dezembro de 2026 (HEAD `dac5185`)

Auditoria e correção cirúrgica de pontas soltas e regressões introduzidas após `d52ba98`, preservando todas as melhorias posteriores (`INV-001`–`INV-006`):

- **`src/server/music_library_sync_router.py`:** movido `"completion_rebase": result.get("completion_rebase") or {},` da docstring do módulo (linha 3) para o `JSONResponse` de `POST /api/music/library/sync`.
- **`src/server/music_library.py`:** em conflito de conclusão concorrente, `effective_since` agora recua até `max(0, server_rev - 1)` para devolver o payload atualizado da playlist em `entities` mesmo quando `batch_base_rev >= existing["revision"]`; `_merge_playlist_payloads` agora faz união ordenada de `removedSourceKeys` e mescla `sourceMap` preservando chaves do servidor e adições do cliente.
- **`frontend-mobile-preview/src/services/musicStreamProbe.ts` & `MusicAudioEngine.tsx`:** HTTP `410` em `/api/music/media/catalog/{binding_id}` (sem header não-retentável) passa a mapear para `stream_url_expired` (retentável), permitindo renovação do `binding_id`; `handleDeckError` passou a usar `isMusicApiUrl(probedSrc)` para cobrir URLs absolutas no Android/host embutido.
- **`frontend-mobile-preview/src/store/useMusicPlayerStore.ts`:** `resolveEligibleYouTubeFallbackVideoId` ignora `entry.video_id` (possível OMV) quando `entry.catalogOccurrence` existe, usando exclusivamente `catalogOccurrence.audio.id` verificado; `resetForSafeMode` incrementa `persistenceEpoch` para invalidar saves agendados.
- **`frontend-mobile-preview/src/components/music/hub/screens/MusicRelease.tsx`:** `refresh` deixou de ficar preso após reload manual (`bypassCacheNextRef` one-shot); `download` e `saveMetadata` agora aguardam `readerRef.current.awaitSettled()` quando há leitor ativo.
- **Higiene & testes:** exportados os símbolos faltantes em `__all__` (`music_catalog_models.py`, `album_audio_matcher.py`), adicionado `CollectionSessions.close()`, corrigido stub `./useContentSafetyStore` em `scripts/test_music_lune_review_and_ux_unit.cjs`, e adicionados testes para `completion_rebase`/merge de `removedSourceKeys`/`sourceMap`, renovação de binding `410` e fallback YouTube IFrame em `catalogOccurrence`.
- **Resultados verificados:** `git diff --check` (`0`), `verify_ai_guardrails.py --docs-only` (`PASS`, 579 refs), `pytest` (16 suítes music + i18n: `222 passed`), `tsc --noEmit` (`0`), `scripts/test_music_*.cjs` (`40/40 passed`, 0 falhas; contrato `check_music_manifest_contract.cjs` validado via `tests/test_music_catalog_router.py`), `vite build` (`0`).

## Atualização de 13 de dezembro de 2026

T6 e T9, base 81572a2. Em `test_music_offline_replace_unit.cjs`, a troca de edição na fila com prova antiga no arquivo retornou true antes da correção. A validação compartilhada de `musicPlaybackIdentity.ts` e `MusicAudioEngine.tsx` agora recusa a divergência de provedor, edição, versão ou referência na fila. A suíte de iOS também usa o comparador compartilhado. P1, P2, N, TS, V e G retornaram 0. Verificados individualmente os 16 arquivos fora do índice quanto a marcadores de conflito e espaços finais, com análise de sintaxe dos arquivos Python e CJS. A linha 27 do roteiro original tem espaços, preservados por ser material de entrada.

Na interface de rede da porta 8000, processo do projeto 2924, os bytes recebidos via HTTP coincidiram com os arquivos locais. SHA-256 calculado sobre o conteúdo decodificado. Falta validar a reprodução no dispositivo.

|Recurso|SHA-256|
|---|---|
|index.html|5e1ac40158da3227ad78ad2d9983f09476dba4da80a6045b5f0bb74be20d423d|
|index-BJEhcH7y.js|8172134b861c41daf5f4a07d860d27b19a4788fdd1410219dd5870e7959d7250|
|index-BDW_Nx9F.css|4b1082c13c130a5944b2ecf52428a74e8848c9b01cabe4e9aa99329ad69c044a|

O pacote `index-DjLOxrZa.js` retornou HTTP 200 pela rede local na porta 8000. Antes da correção, o teste `lease replacement re-arms a buffering deck` falhou porque o player substituía a fonte sem sair de buffering. Agora a renovação reativa a tentativa de reprodução somente com intenção vigente. O teste executa o manipulador real com elemento e rede simulados, incluindo pausa, troca de fonte, modo offline, bloqueio e controle remoto durante a espera. Passaram as 37 suítes Node, 37 + 123 testes Python, TypeScript, Vite e verificação de espaços. O Vite alertou sobre pacotes acima de 500 kB. O resultado não identifica a causa de todos os relatos de pausa no primeiro toque nem mede o som no aparelho.

### Rastreabilidade do plano

O hash é o HEAD de entrada com alterações locais. Não há uma execução anterior isolada para cada tarefa. A terceira coluna identifica o sintoma histórico quando conhecido. Os arquivos são indicados pelo nome de origem e as letras dos comandos remetem à lista abaixo.

|T e estado|Hash de entrada|Teste que falhou antes|Arquivos tocados, principais|Comando e saída depois|Cenário não verificado|Próxima tarefa|
|---|---|---|---|---|---|---|
|T0 em andamento|81572a2|Sem registro isolado|musicPlayerSessionSegments.ts, musicOfflineDb.ts, useMusicPlayerStore.ts, test_music_lune_review_and_ux_unit.cjs|N 0, TS 0|Rollback nativo|T1 e reteste em T9|
|T1 verificada no contrato|81572a2|Sem registro isolado|music_catalog_models.py, music_catalog_router.py, musicCatalog.ts, musicCatalogApi.ts, check_music_manifest_contract.cjs|P1 0, P2 0, N 0, TS 0|Outros provedores reais|T2|
|T2 verificada nos casos cobertos|81572a2|Relato de clipe e falsos negativos|album_audio_matcher.py, youtube_music_catalog.py, test_album_audio_matcher.py|P2 0|Gravações ambíguas permanecem bloqueadas|T3|
|T3 verificada na API|81572a2|Lista parava em oito linhas|collection_sessions.py, music_catalog_engine.py, music_catalog_router.py, ytmusic_innertube.py|P1 0, P2 0|Catálogo real acima de 500 em dispositivo|T4|
|T4 em andamento|81572a2|Paginação manual|musicCollectionReader.ts, MusicPlaylist.tsx, MusicRelease.tsx, MusicPodcast.tsx, MusicTrackList.tsx|N 0, TS 0, V 0|Rolagem e cancelamento no aparelho|T5|
|T5 em andamento|81572a2|Sem registro isolado|musicProgressivePlaylistPlayback.ts, musicQueueSelection.ts, remotePlaylistState.ts, useMusicPlayerStore.ts, MusicQueue.tsx|N 0, TS 0, V 0|Fila longa com foco e toque reais|T6|
|T6 em andamento|81572a2|Falha em lease replacement re-arms a buffering deck, relato de pausa no primeiro toque|MusicAudioEngine.tsx, usePendingTrackPlay.ts, musicPlaybackIdentity.ts, music_router.py, stream_proxy.py, test_music_ios_offline_playback_unit.cjs|P1 0, P2 0, N 0, TS 0, V 0|Primeiro som e controles bloqueados no iPhone|T7|
|T7 em andamento|81572a2|Ícone no player e no histórico|MusicTrackCover.tsx, musicCoverArt.ts, musicEditionCover.ts, useMusicEditionCover.ts, MusicHome.tsx, MusicSong.tsx|N 0, TS 0, V 0|Histórico e reabertura na versão final|T8|
|T8 em andamento|81572a2|20 de 47 posições salvas|musicPlaylistCompletion.ts, musicSha256.ts, musicOfflineDb.ts, musicLibrarySync.ts, music_library.py, music_library_sync_router.py|P2 0, N 0, TS 0|Concorrência em dois aparelhos reais|T9|
|T9 bloqueada na parte visual|81572a2|Observação anterior de 44 de 54 na tela|MUSIC_HUB_VALIDACAO.md|P1 0, P2 0, N 0, TS 0, V 0, G 0, HTTP 200|Matriz visual, IndexedDB nativo e Safari físico|Homologação em aparelho quando autorizada|

- P1 e P2 são os dois comandos Python da seção 12, respectivamente `python -m pytest tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py -q` e `python -m pytest tests/test_music_library_sync.py tests/test_music_catalog_fixes.py tests/test_youtube_music_catalog.py tests/test_album_audio_matcher.py tests/test_music_catalog_contract.py tests/test_music_cover_origin_shield.py tests/test_music_stream_export.py -q`.
- N executa `node` para cada arquivo `scripts/test_music_*.cjs` e falha se qualquer processo retornar erro.
- TS executa `node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json`. V executa `node node_modules/vite/bin/vite.js build --emptyOutDir false` dentro de `frontend-mobile-preview`. G executa `git diff --check`.

Na última repetição de N, as 37 suítes passaram. O teste de persistência agora simula uma transação com escrita provisória, injeta um valor incompatível com structured clone na segunda parte e confere a fila e a posição anteriores após abortar. Também verifica reutilização das partes ao avançar a posição e a transição de três partes para uma e depois zero. Essa simulação exercita o abort explícito do código. A prova de rollback pelo IndexedDB nativo continua pendente.

O pacote `index-BUEVCOxl.js` com a revisão da fila retornou HTTP 200 na porta 8000. As duas suítes Python passaram com 37 e 123 testes, além das 37 suítes Node, TypeScript, Vite e diff. Os testes da fila exercitaram seleção intermediária, chegada tardia antes do título atual, remoção, reordenação manual, shuffle, retorno à ordem base e nova tentativa depois de sair da tela. O teste do componente de linhas com React e rolagem simulados atingiu a última posição com 51, 54, 80, 81, 1.500 e 2.001 linhas. Acima de 80, o componente gerou no máximo 28 linhas na janela simulada, incluindo a linha com foco. Falta verificar a renderização nativa e os gestos no aparelho.

A compilação `index-BMTL-QvJ.js` foi confirmada por HTTP 200 na porta 8000. A seção 12 passou com 37 + 123 testes Python, 37 suítes Node, TypeScript, Vite e diff. O Vite manteve o alerta de tamanho dos pacotes. A verificação de SHA-256 com e sem SubtleCrypto produziu IDs equivalentes aos do módulo criptográfico do Node. A camada de persistência teve testes de 20 para 47 posições, exclusão seguida de repetição, confirmação de áudio sem novas faixas e recusa acima de 2.000, inclusive quando a soma com entradas pessoais ultrapassa o limite. A base IndexedDB nesses testes foi simulada. O modelo Python aceitou 2.000 e rejeitou 2.001. Falta o ensaio no Safari físico com a versão atual.

Na rodada anterior a página da porta 8000 apontou para `index-CwfiNjdy.js`, com HTTP 200 e correspondência com o build do checkout. A verificação de áudio pode começar no contato inicial com o controle da faixa. A reprodução continua condicionada ao clique e à confirmação da gravação. Foram simulados pausa e retomada antes de renderizar, segundo toque para cancelar, preparação com os dois pedidos ocupados e clique durante uma preparação em andamento.

As duas suítes Python da seção 12 passaram em 36 e 123 testes, respectivamente. As 37 suítes Node, o TypeScript, o Vite e o diff passaram. A matriz automatizada de paginação do backend cobriu 0, 1, 8, 9, 47, 50, 51, 54, 499, 500, 501, 1.500, 2.000 e 2.001 posições com provedor simulado, verificando as identidades e a ordem. A partir de oito posições, o teste reteve a verificação da primeira faixa durante a paginação e solicitou uma segunda faixa em paralelo. Essa matriz não exercita a persistência de listas acima do limite de gravação.

O processo na porta 8100 passou a ser o executável instalado e continuava entregando o pacote anterior. O checkout foi iniciado na porta 8000 com `python -m src.main --server --port 8000` e dados de teste separados. A página apontou para `index-DlJkZEDA.js`, conferido com o arquivo da compilação. A porta faz parte da origem e muda o armazenamento do cliente.

Na porta 8000 o manifesto de Dangerous retornou 14 posições. She Drives Me Wild, Remember the Time e Heal the World retornaram HTTP 206 audio/mp4 para os intervalos 0–1 e 0–65535. Foram lidos os primeiros 2 e 16.384 bytes, respectivamente. Não houve medição do som no aparelho.

Os testes de callbacks nativos simulados cobriram pausa atrasada, pausa real, falha temporária, recusa de permissão, fonte renovada e limite de uma repetição. As 37 suítes Node, 36 testes Python de regressão, TypeScript e Vite passaram nesta rodada. A interface não foi aberta para validar essas mudanças. Ainda falta verificar em Safari físico o primeiro toque, inclusive antes de a gravação ter sido confirmada.

## Tempo de resposta

O leitor TypeScript foi executado em Node com o servidor real pelo endereço de rede local do computador. A tabela mede da abertura até a chegada das primeiras linhas, até a autorização da primeira faixa e até o fim do preparo em segundo plano. As duas últimas colunas medem solicitações independentes depois desse preparo. O cliente pediu os intervalos 0–1 e 0–65535, ambos com retorno HTTP 206. Uma amostra por coleção, em sequência, com possíveis acertos de cache entre elas.

| Coleção | Linhas iniciais | Primeira faixa autorizada | Preparo concluído | Sondagem de 2 bytes | Primeiro bloco de áudio |
|---|---:|---:|---:|---:|---:|
| Dangerous | 406 ms | 685 ms | 2.486 ms | 13 ms | 62 ms |
| 80s Synth Pop | 516 ms | 1.781 ms | 3.295 ms | 5 ms | 82 ms |
| End of Party Sing-Along | 428 ms | 2.231 ms | 2.235 ms | 19 ms | 44 ms |

Ao sair e voltar imediatamente, o leitor publicou 14 posições em 0,08 ms, 47 em 0,73 ms e 54 em 0,82 ms, respectivamente. As playlists conservaram as 8 e 13 autorizações já obtidas e retomaram a verificação em segundo plano. Na abertura inicial de End of Party chegaram 50 linhas e depois mais 4 automaticamente. Os tempos de reabertura medem a leitura em memória no mesmo processo. A janela de reutilização é de 45 segundos e exige lista completa, sem erros e do mesmo contexto.

Em ensaio separado, duas solicitações de renovação simultâneas compartilharam a consulta. Cancelar a preparação manteve ativo o pedido de reprodução nas três coleções. A renovação levou de 366 a 435 ms e as duas solicitações de intervalo de cada coleção retornaram HTTP 206.

Nesse ensaio o cliente iniciou o preparo assim que recebeu a autorização. A tela espera 250 ms de permanência para evitar trabalho durante navegação rápida. Se o usuário tocar antes do preparo, a latência da fonte ainda pode entrar no caminho da reprodução. O teste mede dados na rede, sem renderização, decodificação pelo Safari ou som saindo do alto-falante.

Em outra rodada com o mesmo bundle, o leitor recebeu as primeiras linhas em 447–520 ms. A verificação completa levou 810 ms em Dangerous, 33,2 s em 80s Synth Pop e 34,2 s em End of Party. A primeira faixa foi autorizada em 776 ms, 1.861 ms e 1.699 ms, respectivamente. O leitor entregou as coleções completas na reabertura imediata em menos de 1 ms com zero chamadas HTTP, dentro da janela de 45 s do cache em memória. Uma recarga da página encerra essa janela.

## Catálogo e áudio

Na comparação direta de uma resposta bruta de browse com o manifesto concatenado, a posição, o identificador da ocorrência e o identificador de origem coincidiram nas 54 posições de End of Party Sing-Along e nas 47 de 80s Synth Pop. A disponibilidade varia conforme a resposta do provedor. Em uma rodada de End of Party houve 40 autorizações e 41 capas com procedência. Em outra houve 39 autorizações. A ausência de prova mantém a faixa bloqueada. O vídeo de Thriller tinha 822 s e o vínculo da edição apontou para outra mídia.

O ffprobe leu em memória o início dos arquivos entregues pela rota de reprodução. Todos os recursos da tabela apresentaram uma pista AAC. A identidade abaixo é a da mídia autorizada. A duração é a declarada no contêiner. Este ensaio não compara impressões digitais acústicas.

| Música | ID de áudio | Catálogo em s | Arquivo em s |
|---|---|---:|---:|
| Take on Me | HzdD8kbDzZA | 226 | 225,280 |
| Bohemian Rhapsody | BSTsnWoslP4 | 355 | 354,320 |
| Thriller | Z85lxckrtzg | 358 | 357,800 |
| Karma Chameleon | h5WA79F4UCs | 253 | 252,760 |
| Under Pressure (feat. David Bowie) | BaxnrepwXck | 249 | 248,440 |
| Unbelievable | XQxSM5AVO9o | 210 | 209,813 |
| Total Eclipse Of The Heart (Re-Recorded) | 3NAvMCA3T2U | 275 | 274,876 |
| Something (Demo) | SFYZxHNr_zk | 199 | 198,960 |

Mr. Brightside permaneceu bloqueada por ambiguidade. Em Dangerous, a API confirmou 14 de 14 em inglês e português. She Drives Me Wild, Remember the Time e Heal the World entregaram a mesma imagem decodificada de 544 × 544 com prefixo SHA-256 `6489720c739e`.

## Ordem de verificação durante a navegação

Com o leitor TypeScript em Node e o catálogo real, indiquei as posições 31 a 38 de End of Party como visíveis. Os três primeiros lotes solicitados foram [1], [31, 32] e [2, 3]. O ensaio simula a informação de visibilidade enviada pela tela. A observação de rolagem no Safari ainda está pendente.

Na rodada completa chegaram 50 linhas em 605 ms e a autorização da primeira faixa em 1.869 ms. O leitor terminou em 32.752 ms com 24 chamadas HTTP, 54 ocorrências distintas em ordem e 39 gravações autorizadas. A reabertura da lista completa dispensou chamadas HTTP. A regressão de capas com duas edições, identificadores divergentes e nomes iguais passou no Node, junto com as 37 suítes, a verificação de tipos e o build. O Vite ainda alerta sobre o tamanho do pacote principal e módulos com imports mistos.

## Revisão de bloqueios em End of Party Sing-Along

Em nova rodada HTTP en-US/US houve 41 autorizações em 54 posições e 42 capas. Quatro respostas indicaram `ambiguous_pair` e nove indicaram `no_album_audio`. Nenhuma das 13 trouxe erro transitório nessa rodada. O segundo código indica falta de comprovação suficiente pelo resolvedor, sem provar ausência no catálogo.

Na consulta independente de busca e leitura de edições, as posições 8, 24, 28 e 46 tinham duas edições ligadas ao mesmo vídeo com gravações distintas por ID. As durações das duas candidatas coincidiam em três dos quatro casos. Na posição 5 a faixa de 218 s conferiu com o álbum, mas faltavam créditos adicionais da playlist. Na posição 11 um único vídeo aparecia em dois lugares do mesmo álbum, com 297 e 482 segundos. Nas posições 21 e 35 faltava o vínculo do vídeo com a edição consultada. Para 9, 25, 30, 32 e 33 a sondagem não encontrou candidato de áudio com os critérios simultâneos de título, tipo e artista. São observações de respostas variáveis do catálogo, sem autorização de reprodução por semelhança.

O servidor reiniciado a partir de `start_server.bat` retornou 200 para a página e para o pacote atualizado pela interface de rede do computador. Este ensaio não inclui a conexão de um segundo aparelho.

## Interface e biblioteca

Em compilação anterior, no Chrome, Good News apareceu em Quick Picks e tocou com a capa no player. Também foi observada a restauração da capa depois de recarregar. Thriller tocou e manteve a mesma arte na linha, na fila e no player. Na cópia de teste de 80s Synth Pop a ação de completar adicionou 27 às 20 existentes e a reabertura mostrou 47. A visualização anterior de End of Party progrediu automaticamente, mas indicou apenas 44 de 54. A comparação posterior das 54 posições foi na API. A interface final ainda requer confirmação visual.

O comando de regressão da seção 12 do plano passou em 36 + 112 testes Python, 37 suítes Node, TypeScript, Vite e verificação de espaços do Git. Os testes de toque do WebKit usam controles simulados. Permanecem sem homologação física o Safari no iPhone, a tela bloqueada, o tempo até o som audível, a matriz completa de tamanhos e temas e a recuperação da capa no histórico no bundle final.
