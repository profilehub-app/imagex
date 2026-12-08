# IMAGEX v6.2.1

Esta atualização melhora a busca da Timeline, ajusta a reprodução de vídeos no iPhone e facilita encontrar músicas já salvas offline. Também traz correções no Profile Hub e no tratamento de fontes.

## Português

### Timeline e busca
- **Resultados mais consistentes:** a interface preserva a ordem calculada pelo servidor, inclusive ao carregar mais resultados. A busca interpreta melhor datas e números de popularidade em formatos locais e mantém as opções de busca ao trocar de fonte ou avançar de página.
- **Falhas por fonte mais claras:** se uma fonte não responder, a busca distingue resultados parciais de uma falha geral. É possível ver o que chegou sem confundir erro de carregamento com ausência de conteúdo.
- **Novas publicações por fonte:** o contador acompanha a fonte selecionada, com limite de 50 publicações pendentes. Ao incorporá-las, a Timeline salva o catálogo atualizado e registra falhas de atualização.
- **Navegação e leitura do feed:** o feed fica oculto enquanto você assiste a um vídeo ou abre um perfil, discussão ou galeria. No celular, a navegação fica acima do mini-player e da área reservada aos gestos do aparelho. Os cards deixam de repetir a identificação da fonte e não inventam datas quando a publicação não informa uma.

### Profile Hub e reprodução de vídeo
- **Perfis e miniaturas:** títulos, avatares e capas são identificados com mais precisão nas fontes compatíveis. O carregamento de miniaturas tem caminhos alternativos quando a imagem principal falha. O reconhecimento de perfis seguidos também é mais consistente na tela do vídeo.
- **Streaming HLS no iPhone:** o player prioriza a reprodução nativa quando disponível e pode alternar para ela se o motor HLS falhar. O servidor passou a entregar playlists de vídeo sem tratar seus manifestos como se fossem trechos de um arquivo MP4.
- **Comentários e diagnóstico:** a tela do vídeo distingue uma consulta que ainda não pôde ser confirmada de uma lista realmente vazia. Foram ampliados os testes de metadados, seleção de qualidade, retomada de streams e respostas parciais do servidor.

### Music Hub, fontes e acesso móvel
- **Busca offline:** encontre faixas já baixadas diretamente na biblioteca local. O servidor prefere áudio AAC quando disponível e o player ajusta a troca entre faixas no WebKit.
- **Modo Seguro:** novas tentativas de consultar o estado ficam mais espaçadas quando o servidor está indisponível. Uma recusa explícita de acesso não é tratada como falha temporária de conexão.
- **Descoberta de fontes:** ao adicionar um link, o app reconhece mais estruturas de portais e players HTML5, mantém o domínio correto após redirecionamentos e inclui os adaptadores nativos no resumo da fonte.
- **Pareamento por Wi-Fi:** a opção de exigir código volta a ser respeitada na rede local. Se estiver desativada, o acesso pela rede local continua sem código.
- **Acesso por Quick Tunnel:** o túnel opcional passou a usar o link HTTPS direto. O pareamento da rede local não protege o Quick Tunnel: qualquer pessoa com o link pode acessar o que o túnel expõe. Não compartilhe o endereço e encerre o túnel quando terminar.

**Windows:** use `IMAGEX-Setup-6.2.1.exe` para instalar ou atualizar. As correções de áudio e vídeo para WebKit ainda não foram validadas de ponta a ponta em um iPhone físico.

## English

### Timeline and search
- **More consistent results:** the interface keeps the server's ranking when more results load, better recognizes localized dates and popularity counts, and keeps search options when switching sources or loading the next page.
- **Clearer source errors:** partial results remain visible when one source fails, and a source failure is distinguished from an empty result or a wider search failure.
- **Source-specific new-post counts:** the indicator follows the selected source. The pending queue is capped at 50 posts, the updated catalog is saved when new posts are merged, and failed refreshes are recorded.
- **Cleaner navigation:** the feed stays out of the way while a video, profile, discussion or gallery is open. Mobile navigation sits above the mini-player and gesture area. Cards no longer repeat source labels or invent missing publication dates.

### Profile Hub and video playback
- **Profiles and thumbnails:** compatible sources get better title, avatar and cover detection. Thumbnail loading has additional fallbacks, and the watch page better recognizes followed profiles.
- **HLS on iPhone:** the player prefers native playback when available and can switch to it if the HLS engine fails. The server no longer treats HLS manifests like byte ranges from an MP4 file.
- **Comments and diagnostics:** the watch page distinguishes unconfirmed comments from an empty list. New or updated tests cover metadata, quality selection, stream recovery and partial responses.

### Music Hub, source discovery and mobile access
- **Offline search:** find downloaded tracks directly in the local library. The server prefers AAC audio when available, and WebKit track transitions have been adjusted.
- **Safe Mode:** status checks back off when the server is unavailable. An explicit access denial is not treated as a temporary connectivity error.
- **Source discovery:** adding a link now recognizes more portal and HTML5 player layouts, retains the canonical domain after redirects, and includes native adapters in source summaries.
- **Wi-Fi pairing:** the local network honors the pairing setting again. With the setting off, local access does not require a code.
- **Quick Tunnel:** the optional tunnel uses a direct HTTPS link without a login prompt. Local Wi-Fi pairing does not protect the tunnel. Anyone with that link can access what the tunnel exposes. Keep the link private and shut the tunnel down when finished.

**Windows:** use `IMAGEX-Setup-6.2.1.exe` to install or update. The WebKit playback changes have not been validated end to end on a physical iPhone.

[Ver todas as mudanças / Full changelog](https://github.com/profilehub-app/imagex/compare/v6.2.0...v6.2.1)

The Windows packages include FFprobe under LGPL 2.1 or later. `FFprobe-Source.zip` contains the corresponding source, license and build script.
