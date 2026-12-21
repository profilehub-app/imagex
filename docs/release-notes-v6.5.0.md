# IMAGEX v6.5.0

## Português (BR)

A versão **6.5.0** transforma a experiência mobile do ImageX no Android e no iPhone com interface completa funcionando offline, renova a interface de vídeos, álbuns e música nos 5 temas, adiciona gestos fluidos para telas de 120Hz, traz uma central unificada de atividades em segundo plano e estabiliza profundamente o aplicativo Windows, o overlay sobre jogos e as conexões do Music Hub.

### Novidades

#### 📱 App Android Reconstruído para Uso Real
- **Abertura instantânea mesmo sem internet:** A interface completa agora vem embutida diretamente no aplicativo Android, permitindo abrir o app, navegar e acessar sua biblioteca local mesmo quando o servidor não está acessível.
- **Conexão rápida por QR Code e status ao vivo:** Nova tela de configuração do servidor com leitura de QR Code (incluindo acesso remoto), banner de status da conexão e telas claras para modo offline.
- **Atualizações automáticas com proteção:** Novo atualizador integrado no app com verificação de versão e reversão automática caso alguma atualização falhe.
- **Integração nativa no Android:** Suporte a telas de alta taxa de atualização (120Hz), resposta tátil nativa, integração do botão Voltar com janelas e overlays e proteção de espaço de armazenamento.

#### 🍎 Paridade Offline Completa no iPhone
- **Mesma interface online e offline no iPhone:** O aplicativo instalado na tela inicial do iPhone agora abre offline com a mesma interface completa do modo online, igualando a experiência do Android.
- **Barra de progresso do carregamento da interface:** Novo indicador visual mostrando em tempo real o preparo da interface offline no celular para você acompanhar quando tudo está pronto.
- **Armazenamento mais resistente no iOS:** Proteção de armazenamento persistente para evitar perda de dados locais, aviso dedicado caso o app seja aberto em conexão não segura e gravação dedicada para vídeos e álbuns locais sem travar o navegador.

#### 📦 Biblioteca Offline Unificada — Vídeos e Álbuns
- **Pausar e retomar vídeos offline:** Sincronize vídeos da sua biblioteca para acesso sem conexão podendo pausar, retomar e cancelar exatamente de onde parou, sem perder o progresso ao trocar de tela.
- **Filtros offline integrados:** Acesse seus itens disponíveis localmente diretamente pelos filtros dentro da Galeria e de Vídeos, com selos unificados indicando o que já está salvo no aparelho.
- **Interface de Vídeos e Álbuns redesenhada:** Cards da tela de Vídeos completamente reformulados e novo cabeçalho nos detalhes do álbum com barra de progresso integrada, botões alinhados e confirmação antes de remover cópias locais.
- **Modo Seguro consistente em todo o app:** Suas preferências do Modo Seguro agora são respeitadas automaticamente tanto online quanto offline no Desktop, Android e iPhone, com ocultação silenciosa e aviso discreto de itens ocultos quando ativo.

#### 🎵 Music Hub — Descoberta, Interface Renovada e Modo Offline Completo
- **Descoberta global e player híbrido:** Novo motor de regiões para explorar músicas por país, seleções mais variadas fora da bolha habitual, seção *Today's Hits* e alternância direta entre áudio e vídeo no mesmo player.
- **Interface do Music Hub polida nos detalhes:** Barra inferior com aviso de status offline integrado de forma natural em todos os temas (sem linhas divisórias artificiais), controles do player centralizados dinamicamente, botão de curtir alinhado a títulos curtos, alvos de toque mais confortáveis no celular, vidro fosco no banner remoto e rodapé da biblioteca equilibrado no Desktop.
- **Experiência offline completa para música:** Ouça faixas da sua biblioteca local e importadas sem internet com capas preservadas, faixas indisponíveis claramente diferenciadas, filtro real de colaborações e opção de sincronização automática para playlists salvas.
- **Controles de volume adaptados por plataforma:** O ajuste de volume agora segue o comportamento ideal de cada plataforma (Windows Desktop, Web, Android e iPhone), inclusive dentro do card de música nas notificações.

#### ✨ Gestos 120Hz e Central de Notificações Renovada
- **Novo motor de gestos fluidos:** Expanda e minimize o mini-player de música com movimento contínuo 1:1, deslize para trocar de faixa, minimize vídeos deslizando para baixo, use pinça para zoom em fotos, GIFs e vídeos, puxe para atualizar na Galeria, Vídeos, Timeline, perfis e Música e feche o menu lateral com gesto.
- **Resposta tátil configurável:** Feedback tátil nas interações móveis no Android e iPhone com opção dedicada nas Configurações.
- **Central de Atividades unificada (`Alt + N`):** Acompanhe e controle todas as sincronizações locais (fotos, músicas e vídeos) e tarefas do servidor em um só lugar — com pausa, retomada, cancelamento e repetição que continuam rodando em segundo plano.
- **Notificações mais vivas e práticas:** Nova animação direcionada ao sino ao iniciar atividades, efeitos sonoros e táteis, contador de tarefas ativas, supressão inteligente de avisos enquanto o painel está aberto e botão para limpar todas as notificações.

### ⚡ Melhorias de Interface e Desempenho
- **Contraste e acabamento nos 5 temas:** Calibração completa de cores, foco e legibilidade em Dark Slate, Deep OLED, Clean Light, Cyber Studio e Hub Violet na Galeria, filtro de cores e menu de pastas.
- **Ajustes de tela no Android e iPhone:** Correções de espaçamento e margens na gaveta de IA, folhas inferiores, altura de tela cheia no iPhone e proteção nas bordas para que gestos não conflitem com a navegação do sistema.
- **Carregamento de áudio mais inteligente:** A barra de duração do Music Hub exibe em tempo real o trecho já carregado e prioriza concluir a faixa atual antes de pré-carregar a próxima.
- **Inicialização mais rápida no Windows:** A bandeja do sistema abre mais cedo e o carregamento em segundo plano está mais ágil e resistente a atrasos no início.
- **Logs de sessão com privacidade:** Registros temporários de diagnóstico ocultam dados sensíveis automaticamente e são removidos ao fechar o aplicativo.
- **Contagem anônima de uso por plataforma:** A contagem opcional (da v6.0.0) agora diferencia Windows Desktop, Android (app/web) e iPhone (app/web) e marca apenas um simples sim/não se o modo offline foi aberto no dia, para sabermos onde focar melhorias e correções. Não incluímos nenhuma forma de identificar IP, localização, uso do app ou dados pessoais (nem links ou conteúdo da biblioteca). Usamos apenas um UUID — um código aleatório único (tipo um número de bilhete sorteado), criado no próprio aparelho e sem ligação nenhuma com você — só para não contar a mesma instalação duas vezes no mesmo dia (no máximo 1 envio por dia). Ao desativar nas **Configurações**, apenas um único aviso anônimo de desativação é enviado e a contagem para totalmente.

### 🛠️ Correções
- **Overlay sobre jogos (`Alt + N`):** Revisão profunda no Windows para garantir abertura e reabertura confiáveis sobre jogos sem perder foco ou camada superior, pré-aquecimento invisível para resposta rápida, travamento contra arraste acidental nas bordas, remoção de dicas nativas indesejadas e nova pré-visualização nas Configurações.
- **Conexões e reprodução no Music Hub:** Corrigidas quedas de conexão, travamentos perto do fim das faixas, carregamento lento no iPhone, pausas intermitentes ao minimizar, troca de abas na Biblioteca, loop de aviso de cópia offline e funcionamento dos botões Anterior e Próxima na tela de bloqueio do iPhone também no modo offline.
- **Sincronização simultânea sem travamentos:** Corrigidos gargalos de conexão que causavam lentidão ou travamentos ao sincronizar álbuns e vídeos enquanto reproduzia música, além de falhas em redirecionamentos durante a sincronização de mídias.
- **Timeline e player de vídeo:** Recuperação automática contra congelamentos ocasionais no carregamento da Timeline e na reprodução de vídeos.
- **Bandeja do sistema e Lixeira no Windows:** Restaurado o menu de clique direito na bandeja do Windows e corrigidos conflitos de nome e identificador ao mover álbuns para a lixeira.

---

## English

Version **6.5.0** transforms the mobile experience on Android and iPhone with full offline interface parity, refreshes the interface across Videos, Albums, and Music in all 5 themes, introduces fluid 120Hz gestures, adds a unified background activity center, and delivers deep stability upgrades across the Windows desktop app, in-game overlay, and Music Hub connections.

### What's New

#### 📱 Rebuilt Standalone Android App
- **Instant offline launch:** The full app interface is now bundled directly inside the Android app, letting you launch, navigate, and access your local library even when the server is unreachable.
- **Fast QR code setup and live status:** New server settings card with QR code scanning (including remote access), live connection status banner, and clear offline views.
- **Automatic updates with safety rollback:** Built-in updater with version checks and automatic rollback protection if an update fails.
- **Native Android polish:** Support for high-refresh-rate displays (120Hz), native haptic feedback, hardware Back button integration for modals and overlays, and storage quota protection.

#### 🍎 Full Offline Parity on iPhone
- **Same full interface online and offline:** The installed iPhone web app now launches offline with the exact same interface as online mode, bringing full parity with Android.
- **Live interface caching progress bar:** New visual indicator showing real-time progress while the mobile offline interface finishes preparing.
- **More resilient iOS storage:** Persistent storage protection so local data stays safe, a dedicated notice when opened over an insecure connection, and background storage handling so local videos and albums save smoothly without freezing.

#### 📦 Unified Offline Library — Videos and Albums
- **Pause and resume local videos:** Sync videos from your library for offline playback with pause, resume, and cancel controls that preserve progress even when switching screens.
- **Integrated offline filters:** Filter locally available items directly inside Gallery and Videos, backed by unified offline availability badges across the app.
- **Redesigned Video Cards and Album Header:** Overhauled cards in the Videos view and a redesigned Album Detail header with an integrated progress bar, cleaner action alignment, and confirmation before removing local copies.
- **Consistent Safe Mode everywhere:** Your Safe Mode viewing preferences are honored automatically both online and offline across Desktop, Android, and iPhone, with silent hiding and a discreet hidden-item counter when active.

#### 🎵 Music Hub — Discovery, Refreshed UI, and Complete Offline Mode
- **Global discovery and hybrid player:** New region engine to explore music by country, fresher mixes outside your usual listening bubble, *Today's Hits*, and instant switching between audio and video in the same player.
- **Refined Music Hub interface:** Subtle offline status bar seamlessly blended into the bottom navigation across all themes (with no artificial divider lines), dynamically centered player controls, Like button aligned beside short titles, larger mobile touch targets, frosted glass on the remote playback banner, and a balanced desktop library import footer.
- **Complete offline listening:** Play your local and imported tracks without internet with preserved cover art, clearly dimmed unavailable tracks, a real collaborations filter, and optional automatic offline sync for saved playlists.
- **Platform-aware volume controls:** Volume controls now adapt cleanly to Windows Desktop, Web, Android, and iPhone, including inside the notification music card.

#### ✨ 120Hz Gestures and Upgraded Notification Center
- **Fluid 120Hz gesture engine:** Continuously expand and collapse the music mini-player with 1:1 spring motion, swipe to change tracks, swipe down to minimize videos, pinch to zoom on photos, GIFs, and videos, pull to refresh across Gallery, Videos, Timeline, profiles, and Music, and swipe to close the sidebar.
- **Configurable haptic feedback:** Tactile feedback for mobile interactions on Android and iPhone with a toggle in Settings.
- **Unified Background Activity Center (`Alt + N`):** Monitor and control all local library sync tasks (photos, music, and videos) alongside server jobs in one panel — with pause, resume, cancel, and retry that keep running in the background.
- **More responsive notifications:** Animated fly-to-bell feedback when starting tasks, confirmation sounds and haptics, active-task count badge, smart toast suppression while the drawer is open, and a clear-all notifications button.

### ⚡ UI & Performance Improvements
- **Theme contrast across all 5 themes:** Calibrated colors, focus indicators, and readability across Dark Slate, Deep OLED, Clean Light, Cyber Studio, and Hub Violet in Gallery, Color Filter, and Folder Mega Menu.
- **Mobile layout and edge refinements:** Improved spacing on the AI drawer, bottom sheets, full-screen iPhone viewport height, and edge-swipe protection so app gestures never fight system navigation.
- **Smarter audio buffering:** The Music Hub scrubber displays real-time buffered progress and prioritizes finishing the current track before preloading the next one.
- **Faster Windows startup:** The system tray starts earlier and cold background startup is faster and more resilient against silent delays.
- **Privacy-conscious session logs:** Temporary diagnostic logs automatically redact sensitive information and clean themselves up when the app closes.
- **Anonymous per-platform usage counts:** The optional count (from v6.0.0) now distinguishes Windows Desktop, Android (app/web), and iPhone (app/web), plus a simple yes/no flag if offline mode was opened that day, so we know where to focus improvements and fixes. We do not include any way to identify your IP, location, app usage, or personal data (nor links or library content). It uses only a UUID — a unique random code (like a drawn ticket number), generated on your own device and completely unconnected to you — just to avoid counting the same install twice on the same day (at most once per day). Turning it off in **Settings** sends a single anonymous disable notice and stops counting completely.

### 🛠️ Bug Fixes
- **In-game overlay (`Alt + N`):** Deep Windows stabilization so the overlay opens and reopens reliably over games without losing focus or topmost placement, with invisible warm-up, locked edges against accidental dragging, unwanted native tooltips removed, and a preview option in Settings.
- **Music Hub connections and playback:** Fixed connection drops, end-of-track freezes, slow iOS audio loading, intermittent pauses when minimizing, Library tab switching, repeated offline-copy prompts, and Previous/Next controls on the iPhone lock screen in offline mode.
- **Smooth concurrent sync and playback:** Fixed connection bottlenecks that caused stalls when syncing albums and videos while playing music, plus redirect errors during media sync.
- **Timeline and video player stability:** Automatic recovery from occasional freezes when loading the Timeline or playing videos.
- **Windows system tray and Album Trash:** Restored reliable right-click menu behavior on the Windows tray icon and fixed filename and identifier collisions when moving albums to Trash.
