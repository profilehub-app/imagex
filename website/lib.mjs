export const DEFAULT_GITHUB_REPO = 'profilehub-app/imagex';

const GITHUB_REPO_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;

export function normalizeGithubRepo(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.toLowerCase().endsWith('.git') ||
    !GITHUB_REPO_RE.test(trimmed)
  ) {
    return DEFAULT_GITHUB_REPO;
  }
  return trimmed;
}

export function sanitizeExternalUrl(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

export function resolveLanguage({ search = '', stored = '' } = {}) {
  const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`);
  const queryLang = (params.get('lang') || '').trim().toLowerCase();
  if (queryLang === 'pt' || queryLang === 'pt-br') return 'pt-BR';
  if (queryLang === 'en' || queryLang === 'en-us') return 'en';
  const storedClean = String(stored || '').trim().toLowerCase();
  if (storedClean === 'pt' || storedClean === 'pt-br') return 'pt-BR';
  return 'en';
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

export function selectReleaseAsset(releaseData, rawRepo) {
  const repo = normalizeGithubRepo(rawRepo);
  const fallbackUrl = `https://github.com/${repo}/releases/latest`;
  if (!releaseData || typeof releaseData !== 'object') {
    return {
      version: null,
      assetName: 'IMAGEX-Setup-6.6.0.exe',
      sizeBytes: 0,
      downloadUrl: fallbackUrl,
      androidAssetName: 'IMAGEX-Android-6.6.0.apk',
      androidSizeBytes: 0,
      androidDownloadUrl: fallbackUrl,
      releaseUrl: fallbackUrl,
    };
  }

  const version = typeof releaseData.tag_name === 'string' && releaseData.tag_name.trim()
    ? releaseData.tag_name.trim()
    : null;
  const releaseUrl = sanitizeExternalUrl(releaseData.html_url) || fallbackUrl;
  const assets = Array.isArray(releaseData.assets) ? releaseData.assets : [];

  const preferredSetup = assets.find((a) => {
    const n = String(a?.name || '').toLowerCase();
    return n.endsWith('.exe') && (n.includes('setup') || n.includes('installer'));
  });
  const preferredZip = assets.find((a) => String(a?.name || '').toLowerCase() === 'imagex-windows.zip');
  const anyZip = preferredZip || assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.zip') && !String(a?.name || '').toLowerCase().includes('web-bundle'));
  const anyExe = assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.exe'));
  const chosen = preferredSetup || anyZip || anyExe || null;
  const chosenUrl = chosen ? sanitizeExternalUrl(chosen.browser_download_url) : '';

  const androidApk = assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.apk')) || null;
  const androidUrl = androidApk ? sanitizeExternalUrl(androidApk.browser_download_url) : '';

  return {
    version,
    assetName: chosen?.name || 'IMAGEX-Setup-6.6.0.exe',
    sizeBytes: Number(chosen?.size || 0),
    downloadUrl: chosenUrl || releaseUrl,
    androidAssetName: androidApk?.name || 'IMAGEX-Android-6.6.0.apk',
    androidSizeBytes: Number(androidApk?.size || 0),
    androidDownloadUrl: androidUrl || releaseUrl,
    releaseUrl,
  };
}

export const TUTORIALS = {
  en: [
    {
      id: 'windows-install-tray',
      filterGroup: 'desktop',
      category: 'Desktop',
      badge: 'Windows',
      title: 'Installation, SLSA/SHA-256 Verification & Background Tray',
      summary: 'Pick the right package for your PC, verify file authenticity, and keep ImageX running in the system tray so your mobile devices can connect.',
      imageAsset: null,
      imageAlt: null,
      steps: [
        {
          title: 'Choose the right package',
          body: 'For most users, choose IMAGEX-Setup-6.6.0.exe (installs without administrator privileges). If you prefer a standalone executable, download IMAGEX.exe directly from the release assets.',
        },
        {
          title: 'Verify file integrity',
          body: 'Before launching for the first time, compare the file SHA-256 checksum with the value published on the official releases page. Official builds also include SLSA provenance attestation to confirm authenticity.',
        },
        {
          title: 'Keep it running in the system tray',
          body: 'When you close the main window, ImageX stays active in the background next to the Windows clock. This lets your Android or iPhone stay connected to your personal library over the local network.',
        },
        {
          title: 'Reopen or quit with one click',
          body: 'Double-click the ImageX tray icon to bring the window back, or right-click for quick actions and to shut down the server when you are done.',
        },
      ],
      tip: 'If your phone cannot find your PC over Wi-Fi, make sure the ImageX icon is visible in the system tray and that both devices are on the same network.',
    },
    {
      id: 'android-apk-qr-ota',
      filterGroup: 'mobile',
      category: 'Mobile',
      badge: 'Android APK',
      title: 'APK Setup, QR Code Pairing & OTA Updates',
      summary: 'Install the native Android app, pair with your PC server via QR code, and stay up to date automatically without reinstalling manually.',
      imageAsset: './assets/music-hub-mobile.webp',
      imageAlt: 'ImageX Music Hub interface running on a smartphone after pairing',
      steps: [
        {
          title: 'Install the Android app',
          body: 'Transfer and open IMAGEX-Android-6.6.0.apk on your phone. If Android prompts you to allow app installation from this source, confirm to finish setup.',
        },
        {
          title: 'Scan your PC QR code',
          body: 'On Windows, open Settings → Remote Access to display your server QR code. In the Android app, scan it over the same Wi-Fi network or using your configured remote access address.',
        },
        {
          title: 'Sync your library for offline use',
          body: 'Once paired, sync your favorite personal media and playlists locally so you can access them even without a signal or away from home.',
        },
        {
          title: 'Enjoy automatic OTA updates',
          body: 'Whenever a new release ships, the app checks automatically (OTA) and notifies you so your Android app stays aligned with your desktop version.',
        },
      ],
      tip: 'Need to connect outside your home Wi-Fi? Configure an address under Settings → Remote Access before generating a new QR code.',
    },
    {
      id: 'ios-pwa-offline',
      filterGroup: 'mobile',
      category: 'Mobile',
      badge: 'iPhone (iOS)',
      title: 'Add to Home Screen & Full Offline Mode',
      summary: 'Install ImageX as a web app on iPhone via Safari and prepare the interface for full offline browsing with the exact same layout.',
      imageAsset: './assets/timeline-mobile.webp',
      imageAlt: 'Mobile view of the ImageX Timeline on a smartphone',
      steps: [
        {
          title: 'Open your PC address in Safari',
          body: 'On Windows, go to Settings → Remote Access to find your local or remote server URL. Open that link directly in Safari on your iPhone.',
        },
        {
          title: 'Tap Add to Home Screen',
          body: 'Tap the Share button in Safari bottom bar and select Add to Home Screen. Confirm the name ImageX to create the app icon.',
        },
        {
          title: 'Wait for offline interface preparation',
          body: 'When launching ImageX from the Home Screen for the first time, wait for the offline preparation progress bar to finish. This ensures the entire interface opens instantly even without internet.',
        },
        {
          title: 'Browse offline with the same interface',
          body: 'Once preparation completes, you can switch between sections and access your synced personal library normally with the same look and responsiveness.',
        },
      ],
      tip: 'Always use Safari when adding to the Home Screen on iOS; other browsers on iPhone can limit full-screen mode and offline behavior.',
    },
    {
      id: 'music-hub-player-playlists',
      filterGroup: 'media',
      category: 'Media',
      badge: 'Music Hub',
      title: 'Global Discovery, Hybrid Player & Offline Playlists',
      summary: 'Explore music by region, switch between audio and video in the same player, sync personal playlists, and navigate with 120Hz mobile gestures.',
      imageAsset: './assets/music-hub-desktop.webp',
      imageAlt: 'ImageX Music Hub screen on desktop showing music discovery and playback controls',
      steps: [
        {
          title: 'Explore regions and Today’s Hits',
          body: 'Open Music Hub to browse featured tracks in Today’s Hits and switch between global regions to refresh your discovery feed.',
        },
        {
          title: 'Switch between audio and video',
          body: 'While a track is playing, use the hybrid player toggle to switch between audio mode (great for saving battery and screen time) and video mode without interrupting playback.',
        },
        {
          title: 'Sync personal playlists offline',
          body: 'Organize your tracks into playlists and enable local sync to keep offline access to your music library while traveling or on spotty connections.',
        },
        {
          title: 'Use 120Hz gestures on mobile',
          body: 'On your phone, swipe the mini-player to skip tracks quickly, drag to expand or collapse the player view, and enjoy smooth animations on 120Hz displays.',
        },
      ],
      tip: 'On desktop, you can keep controlling playback without leaving a game or other apps using the Alt + N overlay.',
    },
    {
      id: 'offline-library-safe-mode',
      filterGroup: 'media',
      category: 'Library',
      badge: 'Offline & Safety',
      title: 'Offline Library, Activity Center & Safe Mode',
      summary: 'Find synced items with unified filters, manage local videos in the background, and keep consistent Safe Mode protection both online and offline.',
      imageAsset: './assets/timeline-desktop.webp',
      imageAlt: 'ImageX desktop interface displaying the Timeline layout and filters',
      steps: [
        {
          title: 'Filter offline items in Gallery & Videos',
          body: 'Use the unified offline filter in Gallery and Videos to show only items already available in your local personal library, making offline browsing effortless.',
        },
        {
          title: 'Manage tasks in Activity Center',
          body: 'Open Activity Center to monitor active local sync tasks and pause or resume local videos running in the background at any time.',
        },
        {
          title: 'Configure Safe Mode preferences',
          body: 'Open Settings to adjust your Safe Mode preferences to match how and where you browse (such as when sharing your screen or using ImageX in public).',
        },
        {
          title: 'Consistent protection online and offline',
          body: 'Your selected Safe Mode preferences remain consistently applied whether you are browsing online or accessing your library offline.',
        },
      ],
      tip: 'Before heading out, glance at Activity Center to make sure your personal library items have finished syncing locally.',
    },
    {
      id: 'game-overlay-timeline',
      filterGroup: 'desktop',
      category: 'Productivity',
      badge: 'Alt + N & Timeline',
      title: 'In-Game Overlay (Alt + N) & Unified Timeline',
      summary: 'Control music and notifications over any Windows game with Alt + N and set up your first source in the unified Timeline.',
      imageAsset: './assets/timeline-mobile-first-source.webp',
      imageAlt: 'Mobile Timeline screen highlighting how to add your first source',
      steps: [
        {
          title: 'Open the quick overlay with Alt + N',
          body: 'With ImageX running on Windows (even minimized to the system tray), press Alt + N to open or preview the quick overlay right over your game.',
        },
        {
          title: 'Control music and notifications in-game',
          body: 'Use the overlay to pause, skip tracks, manage Music Hub playback, and glance at key notifications without alt-tabbing out of your game.',
        },
        {
          title: 'Add your first Timeline source',
          body: 'Open the Timeline tab and tap the prompt to add your first source. Pick the collections or sources you want to follow in one organized feed.',
        },
        {
          title: 'Browse all sources in one stream',
          body: 'Once your sources are added, browse everything continuously across desktop and mobile with your preferences kept in sync.',
        },
      ],
      tip: 'Press Alt + N again at any time to dismiss the overlay instantly and return full focus to your game.',
    },
  ],
  'pt-BR': [
    {
      id: 'windows-install-tray',
      filterGroup: 'desktop',
      category: 'Desktop',
      badge: 'Windows',
      title: 'Instalação, Verificação SLSA/SHA-256 e Bandeja',
      summary: 'Escolha o pacote ideal para o seu PC, confirme a integridade do arquivo e mantenha o ImageX pronto na bandeja para seus dispositivos móveis.',
      imageAsset: null,
      imageAlt: null,
      steps: [
        {
          title: 'Escolha o pacote certo',
          body: 'Para a maioria dos usuários, use o instalador IMAGEX-Setup-6.6.0.exe (instala sem pedir privilégios de administrador). Se preferir um executável avulso, baixe o IMAGEX.exe diretamente nos arquivos da release.',
        },
        {
          title: 'Confirme a integridade do arquivo',
          body: 'Antes de abrir o app pela primeira vez, compare o código SHA-256 do arquivo com o valor publicado na página oficial de lançamentos. As versões oficiais também contam com atestado de procedência SLSA para garantir autenticidade.',
        },
        {
          title: 'Mantenha ativo na bandeja do sistema',
          body: 'Ao fechar a janela principal, o ImageX continua em segundo plano junto ao relógio do Windows. Isso permite que seu celular Android ou iPhone continue se conectando à sua biblioteca pessoal pela rede local.',
        },
        {
          title: 'Reabra ou encerre com um clique',
          body: 'Clique duas vezes no ícone do ImageX na bandeja para reabrir a interface ou clique com o botão direito para acessar atalhos rápidos e encerrar o servidor quando não estiver usando.',
        },
      ],
      tip: 'Se o celular não encontrar o PC no Wi-Fi, confirme se o ícone do ImageX está visível na bandeja do sistema e se ambos os aparelhos estão na mesma rede.',
    },
    {
      id: 'android-apk-qr-ota',
      filterGroup: 'mobile',
      category: 'Celular',
      badge: 'Android APK',
      title: 'APK, Pareamento por QR Code e Atualizações OTA',
      summary: 'Instale o app nativo no Android, conecte-se ao servidor do seu PC escaneando o QR Code e receba atualizações automáticas sem reinstalar manualmente.',
      imageAsset: './assets/music-hub-mobile.webp',
      imageAlt: 'Interface do Music Hub do ImageX rodando no celular após o pareamento',
      steps: [
        {
          title: 'Instale o aplicativo Android',
          body: 'Transfira e abra o arquivo IMAGEX-Android-6.6.0.apk no seu celular. Se o Android solicitar permissão para instalar aplicativos deste local, confirme para concluir a instalação.',
        },
        {
          title: 'Escaneie o QR Code do seu PC',
          body: 'No Windows, abra Configurações → Acesso Remoto para exibir o QR Code do servidor. No app Android, aponte a câmera para o código usando a mesma rede Wi-Fi ou o endereço de acesso remoto configurado.',
        },
        {
          title: 'Sincronize sua biblioteca para uso offline',
          body: 'Depois de pareado, sincronize suas mídias e playlists pessoais favoritas para acessá-las mesmo sem sinal ou fora de casa.',
        },
        {
          title: 'Aproveite as atualizações OTA',
          body: 'Quando uma nova versão for lançada, o app verifica automaticamente (OTA) e avisa quando houver atualização disponível, mantendo seu Android sempre alinhado à versão do desktop.',
        },
      ],
      tip: 'Precisa conectar fora do Wi-Fi de casa? Configure um endereço em Configurações → Acesso Remoto antes de gerar um novo QR Code.',
    },
    {
      id: 'ios-pwa-offline',
      filterGroup: 'mobile',
      category: 'Celular',
      badge: 'iPhone (iOS)',
      title: 'Instalar na Tela de Início e Modo Offline Completo',
      summary: 'Adicione o ImageX como aplicativo no iPhone pelo Safari e prepare a interface para navegar offline com a mesma experiência do app.',
      imageAsset: './assets/timeline-mobile.webp',
      imageAlt: 'Visualização mobile do ImageX na Timeline em um smartphone',
      steps: [
        {
          title: 'Abra o endereço do PC no Safari',
          body: 'No Windows, acesse Configurações → Acesso Remoto para ver o link local ou remoto do seu servidor. Abra esse endereço diretamente no Safari do iPhone.',
        },
        {
          title: 'Use Adicionar à Tela de Início',
          body: 'Toque no ícone de Compartilhar na barra inferior do Safari e selecione Adicionar à Tela de Início. Confirme o nome ImageX para criar o ícone do app.',
        },
        {
          title: 'Aguarde o preparo da interface offline',
          body: 'Ao abrir o ImageX pela Tela de Início pela primeira vez, aguarde a barra de progresso do preparo offline concluir. Isso garante que toda a interface abra instantaneamente mesmo sem conexão.',
        },
        {
          title: 'Navegue offline com a mesma interface',
          body: 'Com o preparo concluído, você pode alternar entre suas seções e acessar sua biblioteca pessoal sincronizada normalmente, com a mesma aparência e fluidez.',
        },
      ],
      tip: 'Use sempre o Safari para adicionar à Tela de Início no iOS; outros navegadores do iPhone podem limitar o modo em tela cheia e o funcionamento offline.',
    },
    {
      id: 'music-hub-player-playlists',
      filterGroup: 'media',
      category: 'Mídia',
      badge: 'Music Hub',
      title: 'Descoberta Global, Player Híbrido e Playlists Offline',
      summary: 'Explore músicas por região, alterne entre áudio e vídeo no mesmo player, sincronize playlists pessoais e navegue com gestos suaves em 120Hz.',
      imageAsset: './assets/music-hub-desktop.webp',
      imageAlt: 'Tela do Music Hub do ImageX no desktop exibindo descoberta musical e controles',
      steps: [
        {
          title: 'Explore regiões e Today’s Hits',
          body: 'Abra o Music Hub para descobrir faixas em destaque em Today’s Hits e alternar entre diferentes regiões globais para renovar suas recomendações.',
        },
        {
          title: 'Alterne entre áudio e vídeo no player',
          body: 'Durante a reprodução, use o seletor do player híbrido para alternar entre o modo áudio (ideal para economizar tela e bateria) e o modo vídeo sem interromper a faixa.',
        },
        {
          title: 'Sincronize playlists pessoais offline',
          body: 'Organize suas faixas em playlists e ative a sincronização local para manter acesso offline à sua biblioteca musical em viagens ou conexões instáveis.',
        },
        {
          title: 'Use os gestos 120Hz no celular',
          body: 'No smartphone, deslize no mini-player para trocar de faixa rapidamente, arraste para expandir ou recolher a tela de reprodução e aproveite animações fluidas em telas de 120Hz.',
        },
      ],
      tip: 'No desktop, você também pode continuar controlando a faixa atual rapidamente sem sair do jogo ou de outros apps usando o overlay Alt + N.',
    },
    {
      id: 'offline-library-safe-mode',
      filterGroup: 'media',
      category: 'Biblioteca',
      badge: 'Offline & Segurança',
      title: 'Biblioteca Offline, Central de Atividades e Modo Seguro',
      summary: 'Encontre itens sincronizados com filtros unificados, gerencie vídeos locais em segundo plano e mantenha as preferências do Modo Seguro em qualquer conexão.',
      imageAsset: './assets/timeline-desktop.webp',
      imageAlt: 'Interface desktop do ImageX exibindo a organização da Timeline e filtros',
      steps: [
        {
          title: 'Filtre itens offline na Galeria e Vídeos',
          body: 'Use o filtro offline unificado na Galeria e na aba Vídeos para visualizar apenas os itens já disponíveis na sua biblioteca pessoal local, facilitando o uso sem internet.',
        },
        {
          title: 'Controle tarefas na Central de Atividades',
          body: 'Abra a Central de Atividades para acompanhar a sincronização local em andamento e pausar ou retomar vídeos locais em segundo plano a qualquer momento.',
        },
        {
          title: 'Ative e ajuste o Modo Seguro',
          body: 'Nas Configurações, defina suas preferências do Modo Seguro de acordo com o ambiente de uso (por exemplo, ao compartilhar a tela ou navegar em público).',
        },
        {
          title: 'Proteção consistente online e offline',
          body: 'As regras escolhidas no Modo Seguro continuam sendo aplicadas de forma consistente tanto durante a navegação online quanto no acesso offline à sua biblioteca.',
        },
      ],
      tip: 'Antes de sair de casa, confira a Central de Atividades para garantir que os itens da sua biblioteca pessoal terminaram de sincronizar localmente.',
    },
    {
      id: 'game-overlay-timeline',
      filterGroup: 'desktop',
      category: 'Produtividade',
      badge: 'Alt + N & Timeline',
      title: 'Overlay sobre Jogos (Alt + N) e Timeline Unificada',
      summary: 'Controle música e notificações sobre qualquer jogo no Windows com o atalho Alt + N e configure sua primeira fonte na Timeline unificada.',
      imageAsset: './assets/timeline-mobile-first-source.webp',
      imageAlt: 'Tela da Timeline no celular destacando a configuração da primeira fonte',
      steps: [
        {
          title: 'Abra o overlay rápido com Alt + N',
          body: 'Com o ImageX rodando no Windows (mesmo minimizado na bandeja), pressione Alt + N para abrir ou pré-visualizar o overlay rápido sobre a tela do jogo.',
        },
        {
          title: 'Controle música e notificações sem sair do jogo',
          body: 'Pelo overlay, pause, avance faixas, ajuste a reprodução do Music Hub e visualize notificações importantes sem precisar alternar janelas.',
        },
        {
          title: 'Adicione sua primeira fonte na Timeline',
          body: 'Abra a aba Timeline e toque no convite para adicionar sua primeira fonte. Escolha as coleções ou fontes que você quer acompanhar em um único feed organizado.',
        },
        {
          title: 'Alterne entre fontes de forma unificada',
          body: 'Depois de adicionar suas fontes, navegue por tudo em ordem contínua na Timeline tanto no desktop quanto no celular, mantendo suas preferências sincronizadas.',
        },
      ],
      tip: 'Pressione Alt + N novamente para recolher o overlay na mesma hora e voltar ao foco total no jogo.',
    },
  ],
};

export const COPY = {
  en: {
    pageTitle: 'IMAGEX v6.6.0 — Windows, Android, iPhone Offline & Private Media Suite',
    navFeatures: 'Features',
    navTutorials: 'Tutorials',
    navQuickStart: 'Install & Trust',
    navPrivacy: 'Privacy',
    navCommunity: 'Community',
    navDownload: 'Download v6.6.0',
    navRelease: 'What’s new in v6.6.0',
    navGuides: 'Step-by-step tutorials',
    heroEyebrow: '100% Free • Windows Desktop, Android APK & iPhone Offline PWA',
    heroTitle: 'Your personal library, music, and Timeline — online and offline on every device.',
    heroSubtitle:
      'Run locally on Windows with an in-game overlay (Alt + N), pair the standalone Android APK by QR code with OTA updates, or install on iPhone with full offline interface parity and 120Hz gestures.',
    ctaDownload: 'Download for Windows v6.6.0',
    ctaDownloadAndroid: 'Android APK v6.6.0',
    ctaDownloadMetaFallback: 'v6.6.0 • IMAGEX-Setup-6.6.0.exe • IMAGEX-Android-6.6.0.apk',
    ctaCommunity: 'Join Community',
    ctaDonate: 'Support Project',
    ctaSource: 'View Source on GitHub',
    previewLabel: 'Interactive product preview',
    tabTimeline: 'Unified Timeline',
    tabMusic: 'Music Hub',
    tabOffline: 'Offline Library',
    tabMobile: 'Android & iPhone',
    panelTimelineBadge: 'v6.6.0 • Local For You + Notification v2.0',
    panelTimelineTitle: 'Your sources and local collections in one alive feed',
    panelTimelineDesc:
      'Organize sources without browser clutter, train For You privately on your own PC, and switch seamlessly between desktop and mobile.',
    timelinePreviewJump: 'See the Timeline screenshot',
    panelMusicBadge: 'Global Discovery • Hybrid Audio/Video',
    panelMusicTitle: 'Explore regions, Today’s Hits, and listen offline',
    panelMusicDesc:
      'Switch between audio and video in the same player, sync your personal playlists for offline playback, and enjoy platform-tuned volume controls.',
    panelOfflineBadge: 'Offline Engine v5 • Unified Safe Mode',
    panelOfflineTitle: 'Access your synced library anywhere without internet',
    panelOfflineDesc:
      'Filter locally available photos, albums, and videos directly inside Gallery and Videos, with chunked 4 MiB downloads and background pause/resume in Activity Center.',
    panelMobileBadge: 'Android APK + iPhone PWA Parity',
    panelMobileTitle: 'Full offline app experience on Android and iPhone',
    panelMobileDesc:
      'Pair Android in seconds via QR code with automatic OTA updates, or add to your iPhone Home Screen for the exact same interface offline.',
    musicPreviewTitle: 'Music Hub in action',
    musicPreviewDescription: 'Global region discovery, per-track playback resilience, optional local session, FIFO offline download queue, and hybrid playback in v6.6.0.',
    musicPreviewLink: 'Open full-size Music Hub screenshot',
    timelinePreviewTitle: 'Timeline v6.6.0 in action',
    timelinePreviewDescription: 'Unified 1810px navigation rail, Notification Engine v2.0 with exact dates, offline Watch details & comments, and calibrated contrast across all 5 themes.',
    timelinePreviewLink: 'Open full-size Timeline screenshot',
    whyHeading: 'Built for privacy, speed, and zero clutter',
    whySubheading: 'Your library, playlists, and preferences stay on your own devices by default. No ImageX account or subscription required.',
    card1Title: 'Complete Music Hub',
    card1Desc: 'Explore global regions and Today’s Hits, enjoy per-track playback resilience with optional local session, FIFO download queues, and offline playlists.',
    card2Title: 'Standalone Android & iPhone Offline',
    card2Desc: 'Dedicated Android APK with QR pairing and OTA updates, plus full offline interface parity on iPhone Home Screen with 120Hz gestures.',
    card3Title: 'Unified Activity Center & Overlay',
    card3Desc: 'Monitor local sync with pause/resume in one place and control music or notifications over Windows games using Alt + N.',
    card4Title: 'Open-Auditable & Verified Builds',
    card4Desc: 'Official Windows installers and signed Android APKs built on GitHub Actions with SLSA Build Provenance and SHA-256 verification.',
    releaseKicker: 'Release v6.6.0',
    releaseHeading: 'What’s new in ImageX v6.6.0',
    releaseIntro:
      'Offline Engine v5 with chunked 4 MiB videos and full offline Watch comments, Notification Engine v2.0 with exact timezone-safe dates, resilient Music Hub playback with optional local session and FIFO queues, and hardened Safe Mode.',
    releaseCard1Title: 'Offline Engine v5 & Full Offline Watch',
    releaseCard1Body:
      'Chunked 4 MiB OPFS video downloads with Wake Lock, 2-phase remux integrity checks, quality selector, offline Watch details/avatars/comments, and per-item playlist offline saving.',
    releaseCard2Title: 'Resilient Incremental Photo Albums (IDB v2)',
    releaseCard2Body:
      'Saves photos one by one with zero-GPU validation, preserves saved items during network errors, skips 404/410 originals automatically, and displays live per-card offline status badges.',
    releaseCard3Title: 'Notification Engine v2.0 & Exact Dates',
    releaseCard3Body:
      '4-layer multi-source change detection across 10 source archetypes, main-grid isolation, cross-source target deduplication, UTC-3 safe exact dates, and AJAX/JSON catalog pagination.',
    releaseCard4Title: 'Music Hub Resilience & Unified Storage',
    releaseCard4Body:
      'Per-track cooldown isolation, embedded official web player fallback, optional local playback session in Music Preferences, FIFO download queues, and unified app data migration.',
    releaseLink: 'Read the full v6.6.0 release notes',
    tutorialsEyebrow: 'Practical Guides v6.6.0',
    guidesHeading: 'Step-by-step tutorials',
    guidesIntro: 'Quickly master the key ImageX workflows across Windows, Android, iPhone, Music Hub, and your offline library.',
    filterAll: 'All guides',
    filterDesktop: 'Desktop & Overlay',
    filterMobile: 'Android & iPhone',
    filterMedia: 'Music & Library',
    tutorialTipLabel: 'Tip:',
    tutorialOpenImage: 'Open full-size reference',
    installHeading: 'Install in 60 seconds & Verify Every Build',
    installSubheading: 'Verify GitHub SLSA cryptographic provenance, SHA-256 checksums, and public CI build logs for both Windows and Android before installing.',
    step1Title: '1. Download Windows or Android',
    step1Desc: 'Run IMAGEX-Setup-6.6.0.exe on Windows (no Admin prompt) or install the signed IMAGEX-Android-6.6.0.apk on Android and pair via QR code.',
    step2Title: '2. Verify Provenance & SHA-256',
    step2Desc: 'Every Windows installer and Android APK is compiled on GitHub servers with SLSA Build Provenance plus SHA256SUMS.txt for 1-click VirusTotal checks.',
    step2BuildLogs: 'View GitHub Actions & Attestations →',
    step3Title: '3. Or Run Auditable Python Source',
    step3Desc: 'Prefer building from source? Inspect the repository and run pip install -r requirements.txt && python -m src.main directly on your PC.',
    firstRunTipsTitle: 'First-launch tips',
    firstRunZipTitle: 'Windows Installer, Standalone EXE & Android APK',
    firstRunZipDescription: 'IMAGEX-Setup-6.6.0.exe installs per-user with System Tray and auto-updates, or grab the standalone IMAGEX.exe. On Android, install IMAGEX-Android-6.6.0.apk once and receive OTA updates automatically.',
    firstRunOfflineLink: 'See all v6.6.0 release assets',
    firstRunTimelineTitle: 'Where does my data live?',
    firstRunTimelineDescription: 'Your library, playlists, and settings stay safely in %LocalAppData%\\IMAGEX on Windows and in local device storage on Android and iPhone.',
    privacyEyebrow: 'Privacy & Transparency • v6.6.0',
    privacyHeading: 'Local-first privacy with clear, honest policies',
    privacyIntro: 'No accounts, no ads, and no central cloud storing your media. You stay in control of every preference.',
    privacyCard1Title: 'Your library stays on your devices',
    privacyCard1Body: 'Media, playlists, and settings live on your PC and in local offline storage on your phone — never uploaded to a central ImageX server.',
    privacyCard2Title: 'Anonymous platform counts (opt-out)',
    privacyCard2Body: 'To prioritize Windows, Android, and iPhone fixes, ImageX counts anonymous daily platform use with a random local UUID, IP stripping, and zero personal data. Disable anytime in Settings (sends one final opt-out signal and stops completely).',
    privacyCard3Title: 'Filtered error reports & optional feedback',
    privacyCard3Body: 'Automatic error reports strip links, local paths, and media before sending and can be turned off anytime in Settings. Feedback is strictly optional.',
    privacyCard4Title: 'Safe Mode everywhere',
    privacyCard4Body: 'Your Safe Mode viewing preferences apply consistently across Desktop, Android, and iPhone, both online and offline.',
    privacyReadFull: 'Read the full Privacy Policy (EN / PT-BR) →',
    communityHeading: 'Free forever. Sustained by the community.',
    communityDesc:
      'IMAGEX never locks features behind paywalls or ads. Join our English-first Discord (with a dedicated #pt-br-chat channel) to request features, share setup tips, or donate voluntarily to keep development moving.',
    communityPendingNotice:
      'Community and donation links are being finalized — check GitHub Releases for updates or add your URLs in website/config.js.',
    donateSecondaryLabel: 'Alternative Support',
    footerLicense: 'IMAGEX v6.6.0 • Proprietary Source-Available Desktop & Local Mobile Suite.',
    footerPrivacy: 'Privacy policy',
  },
  'pt-BR': {
    pageTitle: 'IMAGEX v6.6.0 — Windows, Android, iPhone Offline e Suíte Privada de Mídia',
    navFeatures: 'Recursos',
    navTutorials: 'Tutoriais',
    navQuickStart: 'Instalar & Segurança',
    navPrivacy: 'Privacidade',
    navCommunity: 'Comunidade',
    navDownload: 'Baixar v6.6.0',
    navRelease: 'Novidades v6.6.0',
    navGuides: 'Tutoriais passo a passo',
    heroEyebrow: '100% Gratuito • Windows Desktop, App Android e iPhone PWA Offline',
    heroTitle: 'Sua biblioteca pessoal, músicas e Timeline — online e offline em qualquer aparelho.',
    heroSubtitle:
      'Rode localmente no Windows com overlay sobre jogos (Alt + N), pareie o app Android (APK) por QR Code com atualizações OTA ou instale no iPhone com a mesma interface completa offline e gestos 120Hz.',
    ctaDownload: 'Baixar para Windows v6.6.0',
    ctaDownloadAndroid: 'App Android (APK) v6.6.0',
    ctaDownloadMetaFallback: 'v6.6.0 • IMAGEX-Setup-6.6.0.exe • IMAGEX-Android-6.6.0.apk',
    ctaCommunity: 'Entrar na Comunidade',
    ctaDonate: 'Apoiar o Projeto',
    ctaSource: 'Ver Código no GitHub',
    previewLabel: 'Prévia interativa do aplicativo',
    tabTimeline: 'Timeline Unificada',
    tabMusic: 'Music Hub',
    tabOffline: 'Biblioteca Offline',
    tabMobile: 'Android & iPhone',
    panelTimelineBadge: 'v6.6.0 • Para Você Local + Notificações v2.0',
    panelTimelineTitle: 'Suas fontes e coleções locais em um só feed vivo',
    panelTimelineDesc:
      'Organize fontes sem dezenas de abas abertas, treine seu Para Você de forma privada no próprio PC e alterne facilmente entre desktop e celular.',
    timelinePreviewJump: 'Ver a captura da Timeline',
    panelMusicBadge: 'Descoberta Global • Player Híbrido',
    panelMusicTitle: 'Explore regiões, Today’s Hits e ouça offline',
    panelMusicDesc:
      'Alterne entre áudio e vídeo no mesmo player, sincronize suas playlists pessoais para ouvir sem internet e aproveite controles de volume adaptados por plataforma.',
    panelOfflineBadge: 'Motor Offline v5 • Modo Seguro Consistente',
    panelOfflineTitle: 'Acesse sua biblioteca sincronizada sem internet',
    panelOfflineDesc:
      'Filtre fotos, álbuns e vídeos disponíveis localmente direto na Galeria e em Vídeos, com downloads em blocos de 4 MiB e pausa/retomada em segundo plano na Central de Atividades.',
    panelMobileBadge: 'Android APK + Paridade iPhone PWA',
    panelMobileTitle: 'Experiência completa offline no Android e no iPhone',
    panelMobileDesc:
      'Pareie o Android em segundos via QR Code com atualizações OTA automáticas, ou adicione à Tela de Início do iPhone com a mesma interface completa offline.',
    musicPreviewTitle: 'Music Hub em ação',
    musicPreviewDescription: 'Descoberta global por região, resiliência por faixa, sessão local opcional, fila FIFO de downloads offline e player híbrido na v6.6.0.',
    musicPreviewLink: 'Abrir captura do Music Hub em tamanho original',
    timelinePreviewTitle: 'Timeline v6.6.0 em ação',
    timelinePreviewDescription: 'Régua unificada de 1810px, Motor de Notificações v2.0 com datas exatas, detalhes e comentários no Watch offline e contraste calibrado nos 5 temas.',
    timelinePreviewLink: 'Abrir captura da Timeline em tamanho original',
    whyHeading: 'Feito para privacidade, velocidade e organização',
    whySubheading: 'Sua biblioteca, playlists e preferências ficam nos seus próprios aparelhos por padrão. Sem conta obrigatória nem assinatura.',
    card1Title: 'Music Hub Completo',
    card1Desc: 'Explore regiões globais e Today’s Hits, conte com resiliência por faixa, sessão local opcional, fila FIFO de downloads e playlists offline.',
    card2Title: 'Android Independente & iPhone Offline',
    card2Desc: 'App Android dedicado com pareamento por QR Code e atualizações OTA, além de paridade offline completa na Tela de Início do iPhone com gestos 120Hz.',
    card3Title: 'Central de Atividades & Overlay',
    card3Desc: 'Acompanhe sincronizações locais com pausa/retomada em um só lugar e controle música ou notificações sobre jogos no Windows com Alt + N.',
    card4Title: 'Builds Verificáveis e Auditáveis',
    card4Desc: 'Instaladores Windows e APKs Android oficiais compilados no GitHub Actions com prova criptográfica SLSA e verificação SHA-256.',
    releaseKicker: 'Versão v6.6.0',
    releaseHeading: 'O que há de novo no ImageX v6.6.0',
    releaseIntro:
      'Motor Offline v5 com vídeos em blocos de 4 MiB e comentários completos offline, Motor de Notificações v2.0 com datas exatas, Music Hub resiliente com sessão local opcional e fila FIFO, e Modo Seguro reforçado.',
    releaseCard1Title: 'Motor Offline v5 & Watch Offline Completo',
    releaseCard1Body:
      'Downloads de vídeo em blocos de 4 MiB via OPFS com Wake Lock, remux em 2 fases com verificação de integridade, seletor de qualidade, detalhes/avatares/comentários offline e salvamento por item em playlists.',
    releaseCard2Title: 'Álbuns de Fotos Incrementais e Resilientes (IDB v2)',
    releaseCard2Body:
      'Salva fotos uma a uma com validação sem GPU, preserva itens já salvos durante erros de rede, pula originais 404/410 automaticamente e exibe selos offline ao vivo por card.',
    releaseCard3Title: 'Motor de Notificações v2.0 & Datas Exatas',
    releaseCard3Body:
      'Detecção multi-fonte em 4 camadas para 10 arquétipos de fonte, isolamento da grade principal, deduplicação entre fontes, datas exatas seguras (UTC-3) e paginação AJAX/JSON de catálogos.',
    releaseCard4Title: 'Resiliência no Music Hub & Dados Unificados',
    releaseCard4Body:
      'Cooldown isolado por faixa, fallback automático para player web oficial, sessão local opcional nas Preferências de Música, fila FIFO de downloads e migração unificada de dados.',
    releaseLink: 'Ler as notas completas da v6.6.0',
    tutorialsEyebrow: 'Guias Práticos v6.6.0',
    guidesHeading: 'Tutoriais passo a passo',
    guidesIntro: 'Aprenda rapidamente os fluxos mais importantes do ImageX no Windows, Android, iPhone, Music Hub e na sua biblioteca offline.',
    filterAll: 'Todos os guias',
    filterDesktop: 'Desktop & Overlay',
    filterMobile: 'Android & iPhone',
    filterMedia: 'Música & Biblioteca',
    tutorialTipLabel: 'Dica:',
    tutorialOpenImage: 'Abrir imagem em tamanho original',
    installHeading: 'Instale em 60 segundos e Verifique Cada Build',
    installSubheading: 'Confira a prova criptográfica SLSA do GitHub, os hashes SHA-256 e os logs públicos de build tanto para Windows quanto para Android antes de instalar.',
    step1Title: '1. Baixe para Windows ou Android',
    step1Desc: 'Execute o IMAGEX-Setup-6.6.0.exe no Windows (sem pedir senha de Admin) ou instale o IMAGEX-Android-6.6.0.apk assinado no Android e pareie por QR Code.',
    step2Title: '2. Confira Proveniência & SHA-256',
    step2Desc: 'Cada instalador Windows e APK Android é compilado nos servidores do GitHub com SLSA Build Provenance e SHA256SUMS.txt para conferência em 1 clique no VirusTotal.',
    step2BuildLogs: 'Ver Logs e Attestations no GitHub →',
    step3Title: '3. Ou Rode Direto do Código-Fonte',
    step3Desc: 'Prefere compilar do código? Inspecione o repositório e execute pip install -r requirements.txt && python -m src.main direto no seu PC.',
    firstRunTipsTitle: 'Dicas para começar',
    firstRunZipTitle: 'Instalador Windows, EXE Avulso e App Android',
    firstRunZipDescription: 'O IMAGEX-Setup-6.6.0.exe instala por usuário com bandeja do sistema e atualizações automáticas, ou baixe o IMAGEX.exe avulso. No Android, instale o IMAGEX-Android-6.6.0.apk uma vez e receba atualizações OTA automaticamente.',
    firstRunOfflineLink: 'Ver todos os arquivos da v6.6.0',
    firstRunTimelineTitle: 'Onde ficam meus dados?',
    firstRunTimelineDescription: 'Sua biblioteca, playlists e configurações ficam seguras em %LocalAppData%\\IMAGEX no Windows e no armazenamento local do seu aparelho no Android e iPhone.',
    privacyEyebrow: 'Privacidade & Políticas • v6.6.0',
    privacyHeading: 'Privacidade local em primeiro lugar, com transparência total',
    privacyIntro: 'Sem contas obrigatórias, sem anúncios e sem nuvem central armazenando sua mídia. Você controla cada preferência.',
    privacyCard1Title: 'Sua biblioteca fica nos seus aparelhos',
    privacyCard1Body: 'Mídias, playlists e configurações ficam no seu PC e no armazenamento offline do seu celular — nunca enviadas para um servidor central nosso.',
    privacyCard2Title: 'Contagem anônima por plataforma (desativável)',
    privacyCard2Body: 'Para priorizar melhorias no Windows, Android e iPhone, o app conta uso diário anônimo por plataforma com UUID aleatório local, descarte de IP e zero dados pessoais. Desative quando quiser nas Configurações (envia apenas um sinal único de desativação e para totalmente).',
    privacyCard3Title: 'Relatórios filtrados e feedback opcional',
    privacyCard3Body: 'Relatórios automáticos de erro removem links, caminhos locais e mídias antes do envio e podem ser desligados nas Configurações. Enviar feedback é sempre opcional.',
    privacyCard4Title: 'Modo Seguro consistente em todo lugar',
    privacyCard4Body: 'Suas preferências do Modo Seguro são aplicadas de forma consistente no Desktop, Android e iPhone, tanto online quanto offline.',
    privacyReadFull: 'Ler a Política de Privacidade completa (PT-BR / EN) →',
    communityHeading: 'Gratuito para sempre. Mantido pela comunidade.',
    communityDesc:
      'O IMAGEX nunca trava funções atrás de assinatura ou anúncios. Entre no nosso Discord principal em inglês (com canal dedicado #pt-br-chat) para sugerir recursos, tirar dúvidas ou doar voluntariamente para manter o projeto ativo.',
    communityPendingNotice:
      'Os links da comunidade e de doação estão sendo finalizados — acompanhe as Releases do GitHub ou preencha website/config.js.',
    donateSecondaryLabel: 'Outra Forma de Apoio',
    footerLicense: 'IMAGEX v6.6.0 • Suíte Desktop e Mobile Local Source-Available.',
    footerPrivacy: 'Política de privacidade',
  },
};
