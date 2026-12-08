# IMAGEX v6.2.3

Esta atualização melhora os downloads e a biblioteca do Music Hub, facilita encontrar criadores seguidos na Timeline e adiciona uma opção de acesso remoto por Tailscale Serve.

## Português

### Music Hub
- **Downloads offline:** botões nos cabeçalhos de álbuns e playlists pessoais e nas telas de músicas, podcasts e episódios. O controle mostra o andamento quando disponível, indica conclusão ou falha e permite cancelar onde o download já oferece essa opção.
- **Biblioteca de álbuns:** salvar e remover dá retorno imediato. Quando você remove um álbum salvo, os detalhes já carregados ficam visíveis enquanto estiver naquela tela. Os indicadores de álbum salvo e conteúdo baixado agora têm aparência distinta.
- **Capas e faixas curtidas:** ajustes na escolha e recuperação de capas ausentes, na identificação de faixas curtidas e no estado exibido pelos controles em diferentes telas do Music Hub.
- **Recuperação segura de capas:** quando falta uma capa, o app verifica o destino de cada redirecionamento antes de buscar a imagem.
- **Armazenamento offline:** o cálculo de SHA-256 para downloads tem um caminho alternativo em ambientes em que a função principal do navegador não está disponível.

### Timeline e perfis
- **Criadores seguidos:** encontre perfis por nome, @ ou fonte na navegação da Timeline. Perfis parecidos de fontes diferentes ficam mais fáceis de distinguir.
- **Metadados dos portais:** ajustes na leitura e limpeza de títulos, nomes de criadores e miniaturas, na recuperação de dados do cache e na identificação de playlists em fontes compatíveis.

### Acesso remoto
- **Tailscale Serve:** as Configurações e as preferências do Music Hub incluem uma opção para consultar a conexão, copiar o link HTTPS e gerenciar o acesso a partir do computador que roda o ImageX. É um recurso opcional; precisa do Tailscale instalado e conectado nos dispositivos que vão usá-lo.
- **Pareamento opcional no Wi-Fi:** o Music Hub volta a exigir o código em outros dispositivos quando a opção está ligada. Com a opção desligada, o acesso local continua sem código. O Tailscale ainda não foi validado de ponta a ponta em um iPhone físico.

### Diagnóstico de erros
- Quando os relatórios automáticos estão habilitados, o Sentry pode agrupar falhas por operação e categoria técnica. O carregamento de álbuns do Music Hub já usa esse formato. O relatório pode incluir a tela ativa, a plataforma, a posição no código e ações técnicas recentes. A mensagem original da exceção continua fora do relatório automático, e o envio de feedback continua separado.

**Windows:** use `IMAGEX-Setup-6.2.3.exe` para instalar ou atualizar.

## English

### Music Hub
- **Offline downloads:** album and personal playlist headers now have download controls, as do song, podcast and episode screens. The control shows progress when available, distinguishes completion from failure and allows cancellation where the underlying download supports it.
- **Album library:** saving and removing albums gives immediate feedback. Already loaded album details stay visible when you remove an album without leaving its screen. Saved albums and downloaded content now have visually distinct indicators.
- **Artwork and liked tracks:** updated missing-artwork selection and recovery, liked-track matching, and action states across Music Hub screens.
- **Safer artwork recovery:** when artwork is missing, the app checks each redirect destination before fetching the image.
- **Offline storage:** download hashing has a SHA-256 fallback for environments where the primary browser function is unavailable.

### Timeline and profiles
- **Followed creators:** find profiles in the Timeline navigation by name, handle or source. Similar profiles from different sources are easier to tell apart.
- **Portal metadata:** improved title, creator and thumbnail cleanup, cached metadata recovery and playlist recognition on supported sources.

### Remote access
- **Tailscale Serve:** Settings and Music Hub preferences include an option to check connection status, copy an HTTPS link and manage access from the computer running ImageX. Tailscale is optional and must be installed and connected on the devices using it.
- **Optional Wi-Fi pairing:** Music Hub again requires a pairing code from other devices when the setting is on. Local network access remains code-free when it is off. Tailscale was not tested end to end on a physical iPhone.

### Error diagnostics
- When automatic reporting is enabled, Sentry can group failures by operation and technical category. Music Hub album loading now uses this format. Reports can include the active screen, platform, code location and recent technical actions. The original exception message is still omitted from automatic reports, and feedback remains separate.

**Windows:** use `IMAGEX-Setup-6.2.3.exe` to install or update.

[Ver todas as mudanças / Full changelog](https://github.com/profilehub-app/imagex/compare/v6.2.1...v6.2.3)

The Windows packages include FFprobe under LGPL 2.1 or later. `FFprobe-Source.zip` contains the corresponding source, license and build script.
