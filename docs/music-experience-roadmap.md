# IMAGEX: música online, biblioteca offline e detalhe de álbum

Branch experimental: feat/music-library-lab. Manter a main, a biblioteca principal, o player de vídeos, PiP, Timeline e os contratos do Safe Mode intactos. Referência visual: os dois prints de Jardiel de 02/12/2026 (XSCAPE no YouTube Music e a exportação no Windows). Não copiar a marca, a barra lateral ou o tema do YouTube Music. Não separar em outro aplicativo.

## Evidência atual

O catálogo de teste contém Album - XSCAPE com 17 entradas na ordem do link. Todos os 17 MP3s decodificaram integralmente sem erro, 0 tinham capa, e as médias por arquivo vão de 151,6 a 188,9 kbps. Os MP3s têm título, artista da faixa e álbum. Não trazem capa, número da faixa, disco, ano, artista do álbum, ISRC ou letra. A playlist preserva a ordem, mas isso não grava o número no MP3. Chicago exportado abriu no Reprodutor Multimídia do Windows e o arquivo decodificou sem erro; é MP3 estéreo a 44,1 kHz, com média de 176 kbps. Bitrate de saída não mede fidelidade da origem. Na consulta atual da mesma edição, Chicago aparece em AAC (formato 140, estimativa de 129,6 kbps), estéreo 44,1 kHz. O import antigo não registrou o formato original, então esse dado descreve a seleção atual do adaptador, não uma trilha de auditoria histórica. Chicago e Chicago (Original Version) são itens distintos, assim como os créditos de Justin Timberlake na faixa correspondente.

## Fase 1: qualidade de download e diagnóstico

- Seletor de MP3: Compacta (128 kbps CBR a 44,1 kHz), Equilibrada (VBR 2, padrão anterior), Alta (VBR 0). Usar a mesma escolha numa playlist inteira. Não reconverter ou substituir downloads existentes automaticamente.
- Próxima etapa: registrar formato, codec, bitrate se conhecido, canais, sample rate, duração e tamanho tanto da fonte recebida quanto do resultado. Mostrar a informação observada, com “desconhecido” para campos não fornecidos. Medir o áudio exportado, não apenas o alvo do encoder.
- Oferecer “Original da fonte” como formato sem segunda compressão quando o adaptador, as tags e o player da plataforma forem compatíveis. Não chamar AAC ou Opus de lossless. Se faltar compatibilidade, explicar e oferecer MP3, sem trocar de modo silenciosamente.
- Aceite: arquivo da opção selecionada decodifica inteiro; compacta corresponde ao bitrate configurado; comparar saída e fonte em amostra real; presets inválidos são rejeitados. Testar cancelamento e falha sem marcar um arquivo incompleto como local.

## Fase 2: identidade musical, metadados e capa

- Separar faixa/gravação, lançamento/edição, playlist, formato do ativo e estado local. Identidade de faixa por ID de provedor ou ISRC validado; identidade de edição por ID de lançamento confirmado. Sem ID: casar por título, artistas, duração e versão, exigir coerência da edição, sinalizar ambiguidade e permitir correção manual. Não deduplicar por título.
- Preservar fonte, campos manuais e proveniência. Novos downloads aproveitam a data de lançamento e os números de faixa/disco quando o provedor os declarar explicitamente. Tags: título, artista da faixa, artista do álbum, álbum, faixa/disco, ano/data, gênero, créditos e ISRC quando confirmados. Letras apenas de fonte autorizada; não confundir legenda e letra. Tags dos formatos são independentes do banco.
- Capa frontal da edição certa, nunca miniatura de vídeo. Preferir capa embutida, arquivo selecionado ou provedor autorizado a permitir a exportação. Apenas ser público não implica permissão de reutilização. Validar formato e tamanho, armazenar representação adequada localmente e embutir no MP3 como APIC. Sem correspondência segura, usar placeholder explícito e não inserir capa errada. Enriquecer cópias existentes de forma opt-in e atômica, sem rebaixar áudio.
- Aceite: abrir arquivo fora do IMAGEX, inclusive sem rede, e ver a capa correta, número e créditos. XSCAPE: conferir edição de 17 entradas, “Chicago” em 2 e original separado; faixa com Justin Timberlake não deve perder o crédito. Usar material autorizado para teste e não empregar dados sintéticos como prova comercial.

## Fase 3: tocar online sem baixar e biblioteca offline

- “Tocar” resolve fonte em tempo de reprodução, sem criar arquivo ou registro de download. Manter fila, busca de posição, pausa, próxima faixa, sessão de mídia e atualização de URL expirada. Quando a fonte não autorizar/viabilizar reprodução de áudio isolado, usar player oficial ou indicar indisponibilidade; não prometer áudio isolado universal. Seguir a política atual de segurança e controles de acesso.
- “Salvar offline” é ação explícita com qualidade, progresso, retomada e falhas por item; só exibir salvo após validação dos bytes. Preferir cópia local ao tocar a mesma faixa; não rebaixar silenciosamente para versão diferente. “Exportar” gera/entrega um arquivo para outro player e não substitui o armazenamento no app.
- Biblioteca do IMAGEX com Álbuns, Playlists e Faixas, filtros Local/Online e estado parcial no álbum. Preservar ordem original e edições. Separar “Salvo neste PC” de “Salvo neste celular”; Android/iPhone precisam persistência no próprio dispositivo para funcionar sem o PC. Não transformar o celular em servidor. Qualquer capacidade de segundo plano deve ser testada no dispositivo físico.
- Aceite: tocar do link sem aumentar biblioteca; salvar duas faixas ou álbum; fechar/reabrir com internet desligada, tocar apenas as salvas. No celular, repetir com PC desligado e tela bloqueada. Validar também que Safe Mode impede exposições/revoga reprodução segundo regras do app.

## Fase 4: interface contextual no design do IMAGEX

- Preservar shell, navegação, tipografia, componentes, temas e tokens do IMAGEX. Na categoria Música, usar a hierarquia da referência: capa quadrada + artista/edição/ano e ações Tocar/Salvar offline em um bloco; lista numerada com duração e status local no outro (desktop), empilhados no mobile. Não mostrar “play count” se não houver dado real.
- Trocar o bloco flutuante de controles do navegador por barra de música ancorada ao shell, reutilizando o motor/estado, visível enquanto navega, com capa, título, navegação, progresso e fila. Garantir acessibilidade e não disputar áudio com player de vídeo. “Exportar” vai ao menu por faixa; não repetir dois botões em todas as linhas.
- Álbuns/playlists musicais têm layout de faixas. Playlists de vídeo mantêm os cartões e player atuais. Em conteúdo misto ou não classificado, manter visual normal e permitir escolha explícita. Não inferir uma coleção como álbum só porque todas as linhas têm tags semelhantes; usar metadados verificados e manter precedência da escolha da pessoa.
- Aceite: desktop e tela estreita com CSS global, comparação com os prints, microfluxos online/offline/sem capa/falha parcial, contraste/foco/teclado e verificação visual antes de apresentar; zero regressões observadas em playlists de vídeo, PiP e navegação.

## Ordem de entrega

Entregar controles e medição primeiro. Depois metadados/capa e identidade de edição, seguidos de streaming e biblioteca offline. A UI pode ser definida em paralelo a partir dos prints, mas só deve comunicar capacidades já comprovadas. Fazer cada etapa na branch de teste, separar verificação com arquivos reais de teste controlado, e não publicar nem mesclar automaticamente.

Fontes: https://www.michaeljackson.com/albums/xscape/ ; https://support.google.com/youtubemusic/answer/9076559 ; https://www.ffmpeg.org/ffmpeg-codecs.html#libmp3lame ; https://musicbrainz.org/doc/Cover_Art_Archive ; https://musicbrainz.org/doc/Style/Release
