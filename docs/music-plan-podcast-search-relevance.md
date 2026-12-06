# Plano de relevância na busca de podcasts · IMAGEX Music Hub

Proposta de implementação · 6 de dezembro de 2026

Ao buscar `joe rogan`, **The Joe Rogan Experience**, de Joe Rogan, deve ser o primeiro programa no filtro **Podcasts** e o primeiro podcast da lista **Todos / All**. A correção entra no backend antes da paginação. Assim, a mesma relevância vale na busca direta do provedor RSS, no aplicativo desktop e no acesso via LAN.

## 1. Diagnóstico confirmado

| Verificação | Resultado |
|---|---|
| Consulta da Apple com `term=joe rogan`, `media=podcast`, `entity=podcast` e `limit=10` | O programa oficial, ID Apple `360084272`, veio em **1º** nos mercados `US` e `BR`. A consulta pelo título completo também o retornou em primeiro. |
| Catálogo SQLite da instalação, consultado em modo somente leitura | O feed oficial já estava cadastrado. Havia oito programas com correspondência para `joe rogan`. O oficial era o oitavo e tinha zero episódios carregados. |
| Busca do IMAGEX em cópia do banco em memória | O resultado oficial continuou em **8º entre os podcasts** mesmo com a consulta à Apple. Os cinco primeiros podcasts saíram na mesma ordem do print. |
| Leitura do RSS oficial em memória | O feed retornou 2.794 entradas. O parser do IMAGEX processou 500 episódios de áudio, o limite atual por feed. |

O provedor RSS indexa os programas devolvidos pela Apple e perde a posição que veio na resposta. A consulta seguinte lê `podcast_feeds` por `updated_at DESC` e aceita os termos em título, autor, descrição ou categoria. O agregador alterna itens por provedor, o que empurra um podcast já rebaixado para mais abaixo na busca **Todos / All**. Na tela, o destaque existente exige um título exatamente igual à consulta, então `joe rogan` também fica sem esse atalho. [Busca RSS](../src/server/music_sources/podcast_rss.py#L902) · [Consulta SQLite](../src/server/music_library.py#L1142) · [Agregação](../src/server/music_catalog_engine.py#L1312) · [Destaque](../frontend-mobile-preview/src/components/music/hub/screens/MusicSearch.tsx#L328)

## 2. Regra de relevância proposta

Aplicar o mesmo tratamento de texto à consulta, ao título e ao autor/editor publicado pelo feed. Usar normalização Unicode, `casefold`, remoção de diacríticos e agrupamento de espaços e pontuação como separadores de palavras. Comparar termos inteiros nos níveis mais fortes. Tratar campos ausentes como vazios e preservar os textos originais para exibição.

| Prioridade | Correspondência | Exemplo para `joe rogan` |
|---|---|---|
| 1 | Título completo igual à consulta normalizada | Para `the joe rogan experience`, o título oficial entra neste nível. |
| 2 | Autor/editor exatamente igual à consulta e frase presente no título | **The Joe Rogan Experience**, de **Joe Rogan**. |
| 3 | Frase completa no título | **Joe Rogan Experience Recaps**, de Minipods. |
| 4 | Todos os termos no título, em qualquer ordem | **Rogan em conversa com Joe**. |
| 5 | Todos os termos no autor/editor ou distribuídos entre título e autor/editor | Um programa de **Joe Rogan** com título diferente. |
| 6 | Correspondência que depende da descrição, categoria ou da regra de substring legada | Um programa sobre outro assunto cuja descrição menciona Joe Rogan. |

Desempatar dentro de cada nível pela posição na resposta da Apple para **aquela consulta e mercado**, com posições conhecidas antes das ausentes. Feeds da biblioteca com correspondência de nível mais alto continuam à frente de resultados remotos menos relevantes. Em seguida, desempatar por título normalizado e `feed_id`, garantindo a mesma ordem após refresh da capa, do RSS ou dos cabeçalhos HTTP. Manter o mapa de posições em memória durante a consulta e usar o menor índice se a Apple repetir o mesmo feed. A posição pertence à consulta, então gravá-la no registro compartilhado do programa tornaria buscas concorrentes dependentes umas das outras.

A busca simples por trechos de palavras continua disponível no último nível. Para uma consulta composta só de sinais, aplicar a correspondência literal legada sem atribuir níveis de texto. Manter a validação atual para consultas realmente vazias. Com títulos idênticos em feeds diferentes, manter ambos quando as referências forem distintas. O destaque da tela continua condicionado a uma correspondência exata e única.

## 3. Implementação

### 3.1. Preservar a ordem da descoberta durante a consulta

1. Em `PodcastRssCatalogProvider.search`, registrar a posição da Apple por `feed_id` usando a mesma derivação de ID e os mesmos critérios de aceitação de título e URL HTTPS do fluxo de descoberta atual. Se o upsert resolver o feed para um ID já existente, associar a posição à identidade efetivamente indexada.
2. Manter a indexação incremental atual. Um registro antigo pode participar sem posição da Apple e sem episódios ainda carregados. A categorização, a URL do feed, o ID e os metadados persistidos continuam sendo lidos pelo contrato atual. A ordenação em si só usa leitura e o mapa em memória.
3. Usar os parâmetros de país, idioma, limite e timeout atuais da Apple. A correção precisa funcionar com os dez candidatos já consultados e com o índice local quando a descoberta remota estiver desabilitada. Usar `collectionId=360084272` apenas para identificar o controle no teste ao vivo.

[Provedor RSS](../src/server/music_sources/podcast_rss.py#L902) · [Identidade por URL](../src/server/music_sources/podcast_rss.py#L188) · [Upsert do feed](../src/server/music_library.py#L933)

### 3.2. Classificar no índice antes de aplicar limites

1. Em `MusicLibrary.search_podcasts_and_episodes`, receber opcionalmente o mapa de posições dos feeds e avaliar cada candidato de programa com a regra da seção 2. Ordenar o conjunto que corresponde à busca **antes** do `limit` local. Um feed antigo relevante precisa chegar à primeira página mesmo quando houver mais de 50 correspondências recentes.
2. Calcular campos normalizados uma vez por candidato e reaproveitar os dados da consulta SQLite. Comparar o tempo com a busca atual em um conjunto representativo, incluindo mais de 50 programas correspondentes. Manter a leitura dentro do fluxo existente, com a ordenação fora da transação quando os dados já tiverem sido materializados.
3. Preservar o caminho de busca por episódios, inclusive correspondência pelo programa pai e ordem de publicação. Em **Todos / All**, o provedor RSS devolve os programas reordenados seguidos dos episódios, como prevê o fluxo atual.
4. Manter os itens sem campos de ranking no JSON público. Os pontos de entrada continuam sendo as rotas de catálogo existentes, com `Result<Search>` v1, os mesmos filtros, o mesmo orçamento de páginas e deduplicação pela referência.

[Método de busca da biblioteca](../src/server/music_library.py#L1142) · [Corte por provedor](../src/server/music_catalog_engine.py#L1257) · [Contrato de catálogo](music-plan-2-catalog.md#2-contrato-público-v1)

### 3.3. Validar a busca agregada e o estado de falha

1. Em **Todos / All**, usar a alternância existente. Com os dois provedores padrão e pelo menos uma música, o primeiro podcast ocupa a segunda posição; com apenas o RSS retornando itens, ele ocupa a primeira. Em **Podcasts**, ele ocupa a primeira posição. A posição de carregamento adicional deve vir do mesmo conjunto paginado já ordenado.
2. Na mesma entrega, tornar visível no contrato de busca a falha da consulta à Apple. Para timeout, `429` e `5xx`, devolver os resultados locais com `partial=true` e um `Issue` de `podcast_rss` com código de catálogo existente e `retryable=true`. Para uma resposta inválida, registrar o código aplicável e usar a política de retentativa correspondente. Uma resposta válida com zero resultados e a descoberta intencionalmente desativada seguem como estados normais. Restringir o tratamento de falha ao trecho de rede e leitura da resposta para distinguir problemas do diretório de erros SQLite.
3. Usar a política de cache existente para falhas transitórias. Verificar que a resposta local marcada como parcial ou um resultado anterior disponível continua utilizável, que o escopo do cache inclui consulta e mercado e que o Safe Mode continua bloqueando o catálogo antes da consulta e da entrega.

[Mistura e paginação](../src/server/music_catalog_engine.py#L1354) · [Fallback de cache](../src/server/music_catalog_engine.py#L969) · [Modelo de resultado parcial](../src/server/music_catalog_models.py#L512)

## 4. Testes e critérios de aceite

| Cenário | Aceite |
|---|---|
| Reprodução da investigação | Fixture com programa oficial antigo, autor `Joe Rogan`, recaps recentes e podcasts de terceiros. A Apple simulada retorna o oficial em primeiro. O oficial é o primeiro em **Podcasts** e o primeiro item do tipo `podcast` em **Todos / All**, na primeira página. |
| Busca pelo título completo | A correspondência de título completo vence recap, título que contém `AI` e podcast de outro editor. A tela mostra o destaque atual quando o título exato é único. |
| Limite e empate | Colocar o oficial atrás de pelo menos 50 candidatos na ordem antiga. Confirmar que sobe antes do corte. Exercitar mesmo nível com posição remota, sem posição remota, empate de títulos e atualização recente de um feed irrelevante. |
| Variações e dados antigos | Testar maiúsculas, acentos em pt-BR, espaços extras, pontuação, campos ausentes e correspondência legada por trecho. Confirmar o mesmo ID do feed antes e depois. |
| Diretório indisponível | Simular timeout, `429`, `5xx` e payload inválido. A busca usa o índice existente e sinaliza a falha. Exercitar cache anterior e recuperação em nova consulta após a volta do diretório. Simular zero resultados válidos e descoberta desativada separadamente. |
| Paginação e tipos | Passar para a segunda página sem duplicar itens nem alterar a ordem da primeira. Confirmar integridade dos filtros **Podcasts**, **Episódios** e dos tipos musicais. Validar neste escopo a janela de paginação atual, com o mesmo cursor e sem misturar mercados. |
| Desktop e LAN | Repetir `joe rogan` e o título completo com `pt-BR/BR` e `en-US/US`. Abrir o card oficial e confirmar o carregamento dos episódios quando o feed é acessível. Ativar Safe Mode e verificar que o bloqueio atual continua valendo. |

Adicionar os casos determinísticos às suítes existentes de RSS e busca agregada. Usar respostas da Apple simuladas e banco temporário de teste no CI. Rodar uma verificação ao vivo à parte com o feed oficial para confirmar o fluxo do ambiente distribuído. Se a Apple mudar a lista futuramente, distinguir o ranking que voltou da origem do ranking calculado com os feeds já indexados. [Testes RSS](../tests/test_music_podcast_rss.py) · [Testes da busca agregada](../tests/test_music_aggregated_search.py)

Após implementar, rodar os gates do Music Hub na raiz do repositório.

```powershell
python -m pytest tests/test_music_podcast_rss.py tests/test_music_aggregated_search.py tests/test_music_ui_regression.py tests/test_music_library.py tests/test_music_router.py tests/test_music_catalog_router.py -q
node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json
Get-ChildItem scripts -Filter 'test_music_*.cjs' | ForEach-Object {
    node $_.FullName
    if ($LASTEXITCODE -ne 0) { throw "Falha em $($_.Name)" }
}
```

O plano usa o componente de resultados atual. Se a implementação tocar em UI ou CSS, rodar `npm --prefix frontend-mobile-preview run build` e completar a validação em Chromium/Playwright conforme `AGENTS.md`. Conferir altura idêntica entre controles vizinhos, ausência de overflow, recortes, imagens quebradas e erros de console, postura a `0°` no hover e captura de clique a `3px` da borda superior onde essa regra se aplica. Qualquer texto visível novo deve cobrir `pt-BR` e `en-US`.

## 5. Entrega e reversão

1. Implementar e validar primeiro o ranking local com fixtures, depois a procedência do desempate e o fallback para o índice. Manter os testes de agregação no mesmo conjunto de mudanças.
2. Validar o pacote desktop que incorpora o backend e repetir o cenário na instalação de teste. Registrar consulta, mercado, posição do programa, posição na lista mista e resultado da abertura do card. Usar perfil de teste para a verificação que grava episódios.
3. Entregar com o schema existente e IDs estáveis. Se houver regressão, reverter a alteração de busca e reinstalar o build anterior. O banco permanece compatível com as duas versões.

Seguir as regras de proteção do projeto e manter o trabalho restrito à busca de programas. O teto de 500 episódios por feed e a cobertura histórica do acervo são temas próprios. O programa oficial já pode ser aberto via **Biblioteca / Your Library → Podcasts → Adicionar por RSS / Add by RSS** usando o feed confirmado na investigação. [Regras do projeto](../PROJECT_RULES.md) · [Apple Podcasts](https://podcasts.apple.com/br/podcast/the-joe-rogan-experience/id360084272) · [RSS oficial](https://feeds.megaphone.fm/GLT1412515089)
