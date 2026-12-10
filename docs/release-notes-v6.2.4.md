# IMAGEX v6.2.4

Esta atualização corrige a reprodução na Timeline, restaura a navegação nos catálogos de perfis e melhora o uso do Music Hub entre dispositivos e sem internet.

## Português

### Timeline e Explore
- **Reprodução na Timeline:** restaurada a reprodução de vídeos incorporados nos casos afetados.
- **Catálogos de perfis:** o Explore volta a reconhecer links de catálogo como listas, em vez de abrir um perfil vazio. A navegação mantém a seção ao mudar filtros e preserva a opção de seguir para a próxima página quando houver mais resultados.

### Music Hub
- **Início de reprodução:** ao trocar de faixa, eventos atrasados da música anterior não devem mais alterar o estado da nova enquanto ela carrega. A pausa escolhida por você continua sendo respeitada.
- **Downloads parciais:** o Music Hub mantém as faixas já salvas, permite dispensar o aviso e tentar baixar apenas o que falta. Um erro do servidor sem causa identificada não interrompe as próximas faixas do lote. O aviso antigo desaparece se a faixa afetada for baixada separadamente.
- **Importação de playlists:** a ação **Importar** continua disponível ao lado de **Nova playlist** depois que a biblioteca deixa de estar vazia.
- **Reprodução offline no iPhone:** ajustes na continuidade da fila com a tela bloqueada e no avanço para a próxima faixa já baixada.
- **Versão da faixa:** o Music Hub dá preferência à gravação do álbum em vez do áudio do videoclipe. Para uma faixa já salva com o áudio antigo, use a opção de substituir o áudio offline da faixa.
- **Biblioteca compartilhada e controle remoto:** mais consistência ao sincronizar edições de playlists e controlar a reprodução entre dispositivos. Ao transferir a reprodução, o dispositivo original só para depois que o destino confirma que começou a tocar.
- **Capas e interface:** melhorias na persistência e recuperação das capas, no feedback visual dos downloads e na exibição de avisos de reprodução dentro do Music Hub. O módulo continua acessível com o Modo Seguro ligado.

### Instalação e acesso
- **Tailscale:** orientações mais claras para ativar HTTPS no primeiro uso.
- **Android:** ajustes nos arquivos de build para voltar a gerar um APK a partir do código-fonte. Esta release do Windows não inclui um APK.

**Windows:** use `IMAGEX-Setup-6.2.4.exe` para instalar ou atualizar.

## English

### Timeline and Explore
- **Timeline playback:** restored embedded video playback in affected cases.
- **Profile catalogs:** Explore treats catalog links as lists rather than opening an empty individual profile. Changing filters keeps you in the selected section, and the next page stays accessible when more results are available.

### Music Hub
- **Starting playback:** when you switch tracks, delayed events from the previous track no longer change the new track's state while it is loading. Intentional pauses are still respected.
- **Partial downloads:** Music Hub keeps the tracks already saved, lets you dismiss the notice, and retries only missing tracks. An unexplained server error does not stop the rest of the batch. Old warnings clear if the affected track is downloaded separately.
- **Playlist import:** **Import** stays available next to **New playlist** after the library is no longer empty.
- **Offline iPhone playback:** improved queue continuation with the screen locked and transitions to the next downloaded track.
- **Track selection:** Music Hub prefers the album recording over music-video audio. For tracks downloaded with the previous audio, use the per-track offline audio replacement option.
- **Shared library and remote playback:** improved synchronization of playlist edits and playback controls across devices. During playback transfer, the source device stops only after the destination confirms that playback has started.
- **Artwork and interface:** improvements to cover storage and recovery, visual download feedback, and where playback notices appear. Music Hub remains available in Safe Mode.

### Installation and access
- **Tailscale:** clearer guidance for enabling HTTPS on first use.
- **Android:** restored files needed to build an APK from source. This Windows release does not include an APK.

**Windows:** use `IMAGEX-Setup-6.2.4.exe` to install or update.

[Ver todas as mudanças / Full changelog](https://github.com/profilehub-app/imagex/compare/v6.2.3...v6.2.4)
