# IMAGEX v6.2.2

Esta atualização melhora os downloads e a biblioteca do Music Hub, facilita encontrar criadores seguidos na Timeline e adiciona uma opção de acesso remoto por Tailscale Serve.

## Português

### Music Hub
- **Downloads offline:** botões nos cabeçalhos de álbuns e playlists pessoais e nas telas de músicas, podcasts e episódios. O controle mostra o andamento quando disponível, indica conclusão ou falha e permite cancelar onde o download já oferece essa opção.
- **Biblioteca de álbuns:** salvar e remover dá retorno imediato. Quando você remove um álbum salvo, os detalhes já carregados ficam visíveis enquanto estiver naquela tela. Os indicadores de álbum salvo e conteúdo baixado agora têm aparência distinta.
- **Capas e faixas curtidas:** ajustes na escolha e recuperação de capas ausentes, na identificação de faixas curtidas e no estado exibido pelos controles em diferentes telas do Music Hub.
- **Armazenamento offline:** o cálculo de SHA-256 para downloads tem um caminho alternativo em ambientes em que a função principal do navegador não está disponível.

### Timeline e perfis
- **Criadores seguidos:** encontre perfis por nome, @ ou fonte na navegação da Timeline. Perfis parecidos de fontes diferentes ficam mais fáceis de distinguir.
- **Metadados dos portais:** ajustes na leitura e limpeza de títulos, nomes de criadores e miniaturas, na recuperação de dados do cache e na identificação de playlists em fontes compatíveis.

### Acesso remoto
- **Tailscale Serve:** as Configurações e as preferências do Music Hub incluem uma opção para consultar a conexão, copiar o link HTTPS e gerenciar o acesso a partir do computador que roda o ImageX. É um recurso opcional; precisa do Tailscale instalado e conectado nos dispositivos que vão usá-lo.
- **Limitação conhecida:** nesta versão, não dependa do pareamento por Wi-Fi para controlar o acesso ao Music Hub. Use apenas uma rede de confiança e não exponha o servidor à internet pública. O acesso por Tailscale ainda não foi validado de ponta a ponta em um iPhone físico.

**Windows:** use `IMAGEX-Setup-6.2.2.exe` para instalar ou atualizar.

## English

### Music Hub
- **Offline downloads:** album and personal playlist headers now have download controls, as do song, podcast and episode screens. The control shows progress when available, distinguishes completion from failure and allows cancellation where the underlying download supports it.
- **Album library:** saving and removing albums gives immediate feedback. Already loaded album details stay visible when you remove an album without leaving its screen. Saved albums and downloaded content now have visually distinct indicators.
- **Artwork and liked tracks:** updated missing-artwork selection and recovery, liked-track matching, and action states across Music Hub screens.
- **Offline storage:** download hashing has a SHA-256 fallback for environments where the primary browser function is unavailable.

### Timeline and profiles
- **Followed creators:** find profiles in the Timeline navigation by name, handle or source. Similar profiles from different sources are easier to tell apart.
- **Portal metadata:** improved title, creator and thumbnail cleanup, cached metadata recovery and playlist recognition on supported sources.

### Remote access
- **Tailscale Serve:** Settings and Music Hub preferences include an option to check connection status, copy an HTTPS link and manage access from the computer running ImageX. Tailscale is optional and must be installed and connected on the devices using it.
- **Known limitation:** do not rely on Wi-Fi pairing to control Music Hub access in this version. Use a trusted network and do not expose the server to the public internet. Tailscale access has not been validated end to end on a physical iPhone.

**Windows:** use `IMAGEX-Setup-6.2.2.exe` to install or update.

[Ver todas as mudanças / Full changelog](https://github.com/profilehub-app/imagex/compare/v6.2.1...v6.2.2)

The Windows packages include FFprobe under LGPL 2.1 or later. `FFprobe-Source.zip` contains the corresponding source, license and build script.
