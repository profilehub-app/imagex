# IMAGEX v6.2.0

Atualização da Timeline e do Profile Hub: feed **Seguindo** mais equilibrado, atalhos da Galeria em mais telas e navegação lateral mais simples. A v6.2.0 mantém as melhorias da Timeline já presentes no código da v6.1.3.

## Português

- **Timeline · Seguindo:** com **Todas as fontes** selecionado, o feed dá espaço a fontes que antes ficavam enterradas, inclusive quando elas não informam a data de publicação. A ordem dos posts de cada fonte é preservada, sem inventar datas. Ao selecionar uma única fonte, a ordenação continua cronológica.
- **Salvar na Galeria:** o botão agora aparece também na tela em que você assiste ao vídeo e nas seções de histórico, favoritos, curtidos e playlists do Profile Hub. Ele mostra quando o vídeo já está salvo.
- **Miniaturas nos perfis:** se a imagem direta de um vídeo, playlist ou álbum não abrir, o app tenta carregá-la por outro caminho. Se ainda falhar, não fica mostrando a imagem quebrada.
- **Barra lateral da Timeline:** contadores de fontes alinhados, sem rolagem dupla na lista. Ao adicionar um link, o formulário mantém a mensagem de erro visível se não conseguir aceitar a fonte.

No Windows, use `IMAGEX-Setup-6.2.0.exe` para instalar ou atualizar.

## English

This release carries forward the Timeline improvements already in the v6.1.3 code and records them as a frontend update.

- **Timeline · Following:** with **All Sources** selected, sources that used to get buried can show up, even when they do not provide publication dates. The feed keeps each source’s own order without making up timestamps. A single source still sorts chronologically.
- **Save to Gallery:** the button is now available on the video watch screen and in Profile Hub’s history, favorites, likes, and playlists. It also shows when a video is already saved.
- **Profile thumbnails:** the app retries failed video, playlist, and album images through its image proxy instead of leaving broken thumbnails.
- **Timeline sidebar:** source counts line up, sources share one scrollbar, and adding a link keeps validation errors visible when something goes wrong.

On Windows, use `IMAGEX-Setup-6.2.0.exe` to install or update.

The Windows packages include FFprobe under LGPL 2.1 or later. `FFprobe-Source.zip` contains the corresponding source, license, and build script.
