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
      assetName: 'IMAGEX-Setup-6.0.1.exe',
      sizeBytes: 0,
      downloadUrl: fallbackUrl,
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
  const anyZip = preferredZip || assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.zip'));
  const anyExe = assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.exe'));
  const chosen = preferredSetup || anyZip || anyExe || null;
  const chosenUrl = chosen ? sanitizeExternalUrl(chosen.browser_download_url) : '';

  return {
    version,
    assetName: chosen?.name || 'IMAGEX-Setup-6.0.1.exe',
    sizeBytes: Number(chosen?.size || 0),
    downloadUrl: chosenUrl || releaseUrl,
    releaseUrl,
  };
}

export const COPY = {
  en: {
    pageTitle: 'IMAGEX v6.0.1 — Music Hub, Private Media Timeline & Native Windows Suite',
    navRelease: 'What’s new in v6.0.1',
    navGuides: 'Quick guides',
    releaseKicker: 'Release v6.0.1',
    releaseHeading: 'What’s new in ImageX v6.0.1',
    releaseIntro: 'A major milestone: the complete Music Hub (desktop & iPhone), a native Windows installer, iOS safe-area polish, and privacy-first anonymous usage counts.',
    releaseMobileTitle: 'Complete Music Hub & IMAGEX Connect',
    releaseMobileBody: 'Live YouTube Music & RSS Podcasts, Spotify (>100 tracks) import, Dual-Deck crossfade & EQ, synced lyrics, Jam sessions, and PC-to-phone LAN handoff.',
    releaseProbeTitle: 'Native Windows Installer (IMAGEX-Setup)',
    releaseProbeBody: 'One-click per-user installation without Admin prompts, fast startup, separated %LocalAppData% user library, System Tray mode, Windows media keys, and silent auto-updates.',
    releaseLink: 'Read the v6.0.1 release notes',
    guidesHeading: 'Quick guides',
    guidesIntro: 'Install in seconds on Windows, listen or browse from your phone over Wi-Fi, or build your Timeline.',
    guideWindowsTitle: 'Install on Windows',
    guideWindowsOne: 'Download IMAGEX-Setup-6.0.1.exe and run it — no Administrator prompt needed.',
    guideWindowsTwo: 'Updates preserve your library in %LocalAppData%\IMAGEX and can restart IMAGEX automatically.',
    guideWindowsLink: 'Installer & SmartScreen guide',
    guidePhoneTitle: 'Open on iPhone or Android',
    guidePhoneOne: 'Keep ImageX running on your PC and connect your phone to the same trusted Wi-Fi network.',
    guidePhoneTwo: 'Open your PC’s local ImageX address in Safari on iPhone or Chrome on Android (run ipconfig on Windows to find your IPv4 address; never use localhost on your phone).',
    guidePhoneExample: 'Example format (use your PC’s actual address):',
    guidePhoneShortcut: 'For faster access, use Add to Home Screen in Safari’s Share menu or Install app in Chrome on Android.',
    guideTrayTitle: 'Keep it running on Windows',
    guideTrayOne: 'When closing the window, choose Keep running in background so Music Connect and phone access stay active.',
    guideTrayTwo: 'Use the ImageX icon in the Windows notification area to reopen the window or quit cleanly.',
    guideTimelineTitle: 'Build your Timeline',
    guideTimelineOne: 'Open Timeline, then add a supported link from Sources or use Add first source by link if the feed is empty.',
    guideTimelineTwo: 'Use the source and media filters to narrow the feed. Start with one source so it’s easy to see what was added.',
    guideTimelineLink: 'See the real desktop Timeline',
    guideCaptureTitle: 'Your first source on mobile',
    guideCaptureBody: 'A close-up from the mobile Timeline on a fresh setup. Tap Add first source by link to start filling your feed.',
    guideCaptureLink: 'Open the mobile screenshot',
    navFeatures: 'Features',
    navQuickStart: 'Install & Trust',
    navCommunity: 'Community',
    navDownload: 'Download v6.0.1',
    heroEyebrow: '100% Free • Native Windows App & Mobile Wi-Fi',
    heroTitle: 'Your private Music Hub, creator timeline, and media suite on Windows and iPhone.',
    heroSubtitle:
      'Stream and organize music, podcasts, galleries, and videos locally without subscriptions. Install cleanly on Windows like a native desktop app and take your library to your phone over Wi-Fi.',
    ctaDownload: 'Download IMAGEX v6.0.1',
    ctaDownloadMetaFallback: 'v6.0.1 • IMAGEX-Setup-6.0.1.exe',
    ctaCommunity: 'Join Community',
    ctaDonate: 'Support Project',
    ctaSource: 'View Source on GitHub',
    previewLabel: 'Interactive product preview',
    tabTimeline: 'Unified Timeline',
    timelinePreviewJump: 'See the Timeline screenshot',
    musicPreviewTitle: 'Music Hub in action',
    musicPreviewDescription: 'Live YouTube Music & RSS Podcast discovery, Dual-Deck audio engine, synced lyrics, and IMAGEX Connect LAN playback in v6.0.1.',
    musicPreviewLink: 'Open full-size Music Hub screenshot',
    timelinePreviewTitle: 'Timeline in action',
    timelinePreviewDescription: 'The desktop Timeline with sample media, saved creators, and integrated sources.',
    timelinePreviewLink: 'Open full-size Timeline screenshot',
    tabShorts: 'Smart Shorts',
    tabStream: 'Web Stream (0 MB)',
    tabMobile: 'Mobile Wi-Fi',
    panelTimelineBadge: 'Profile Hub • Clean Start',
    panelTimelineTitle: 'Your creators and local batches in one feed',
    panelTimelineDesc:
      'Add creator links or local collections when you want. Filter by feed, inspect profiles without leaving the workspace, and pick exactly what to save.',
    panelShortsBadge: 'Gold / Silver / Bronze Climax Detection',
    panelShortsTitle: 'Skip the slow buildup automatically',
    panelShortsDesc:
      'Vertical 9:16 player with automatic highlight markers (15s, 30s, or 60s), persistent sound across swipes, and smart bandwidth preloading.',
    panelStreamBadge: 'Zero Disk Bloat',
    panelStreamTitle: 'Collect & watch without filling your SSD',
    panelStreamDesc:
      'Save direct video streams using 0 MB on disk, renew expired links automatically, or archive original-resolution albums locally whenever you want.',
    panelMobileBadge: 'PC Server -> Phone Browser',
    panelMobileTitle: 'Browse & listen from your phone on local Wi-Fi',
    panelMobileDesc: 'Run IMAGEX on your PC and open http://<YOUR_IP>:8100 on a phone on the same Wi-Fi.',
    whyHeading: 'Built for privacy, speed, and zero clutter',
    whySubheading: 'Your music, playlists, and media stay on your PC by default. No ImageX account or subscription is required.',
    card1Title: 'Complete Music Hub',
    card1Desc: 'Import Spotify (>100 tracks) & YouTube playlists, play gapless with Dual-Deck EQ, view synced lyrics, and sync offline to iPhone.',
    card2Title: 'Original Resolution & Dedupe',
    card2Desc: 'Capture full-resolution galleries and videos, then automatically detect duplicate albums or lower-resolution copies.',
    card3Title: 'Smart Highlights & Scrubber',
    card3Desc: 'Spot peak moments visually on the timeline scrubber or browse them effortlessly inside the vertical Shorts feed.',
    card4Title: 'Native Windows Installer',
    card4Desc: 'Installs cleanly per-user in %LocalAppData%, separates app binaries from your library, and updates silently in-app.',
    installHeading: 'Install in 60 seconds & Verify Every Build',
    installSubheading: 'Do not take our word for it — verify the GitHub SLSA cryptographic provenance, SHA-256 checksum, and public build logs before running.',
    step1Title: '1. Download IMAGEX-Setup',
    step1Desc: 'Grab IMAGEX-Setup-6.0.1.exe from GitHub Releases and run it — installs per-user in %LocalAppData% with no Admin prompt.',
    step2Title: '2. Verify Provenance & SHA-256',
    step2Desc: 'Every release binary is compiled on GitHub servers with SLSA Build Provenance (gh attestation verify IMAGEX-Setup-6.0.1.exe -R profilehub-app/imagex) plus SHA256SUMS.txt for VirusTotal checking before SmartScreen bypass.',
    step2BuildLogs: 'View GitHub Actions & Attestations ->',
    step3Title: '3. Or Run Auditable Python Source',
    step3Desc: 'Want zero prebuilt binaries? Inspect the repository and run pip install -r requirements.txt && python -m src.main directly from source.',
    firstRunTipsTitle: 'First-launch tips',
    firstRunZipTitle: 'Installer vs. Portable EXE',
    firstRunZipDescription: 'IMAGEX-Setup-6.0.1.exe installs permanently with shortcuts, System Tray, imagex:// links, and silent auto-updates.',
    firstRunOfflineLink: 'See all v6.0.1 release assets',
    firstRunTimelineTitle: 'Where does my data live?',
    firstRunTimelineDescription: 'Installed builds keep all libraries, playlists, and settings safely in %LocalAppData%\IMAGEX across every update.',
    communityHeading: 'Free forever. Sustained by the community.',
    communityDesc:
      'IMAGEX never locks features behind paywalls or ads. Join our English-first Discord (with a dedicated #pt-br-chat channel) to request features, share setup tips, or donate voluntarily to keep development moving.',
    communityPendingNotice:
      'Community and donation links are being finalized — check GitHub Releases for updates or add your URLs in website/config.js.',
    donateSecondaryLabel: 'Alternative Support',
    footerLicense: 'IMAGEX • Proprietary Source-Available Desktop & Local Web Suite.',
    footerPrivacy: 'Data and privacy',
  },
  'pt-BR': {
    pageTitle: 'IMAGEX v6.0.1 — Music Hub, Timeline Privada e App Nativo Windows',
    navRelease: 'Novidades v6.0.1',
    navGuides: 'Guias rápidos',
    releaseKicker: 'Versão v6.0.1',
    releaseHeading: 'O que há de novo no ImageX v6.0.1',
    releaseIntro: 'Um grande salto: Music Hub completo (PC e iPhone), instalador nativo para Windows, ajustes de iOS e contagem anônima respeitando sua privacidade.',
    releaseMobileTitle: 'Music Hub completo & IMAGEX Connect',
    releaseMobileBody: 'Descoberta ao vivo no YouTube Music e Podcasts RSS, importação do Spotify (>100 faixas), motor Dual-Deck com EQ, letras sincronizadas, Jam e handoff via Wi-Fi.',
    releaseProbeTitle: 'Instalador Nativo Windows (IMAGEX-Setup)',
    releaseProbeBody: 'Instalação em 1 clique sem pedir senha de Administrador, abertura rápida, dados preservados em %LocalAppData%, bandeja do sistema, teclas de mídia e auto-update silencioso.',
    releaseLink: 'Leia as notas da versão v6.0.1',
    guidesHeading: 'Guias rápidos',
    guidesIntro: 'Instale em segundos no Windows, ouça e navegue pelo celular no Wi-Fi ou monte sua Timeline.',
    guideWindowsTitle: 'Instale no Windows',
    guideWindowsOne: 'Baixe o IMAGEX-Setup-6.0.1.exe e execute — não precisa de permissão de Administrador.',
    guideWindowsTwo: 'Atualizações preservam sua biblioteca em %LocalAppData%\IMAGEX e reiniciam o app automaticamente.',
    guideWindowsLink: 'Guia do instalador e SmartScreen',
    guidePhoneTitle: 'Abra no iPhone ou Android',
    guidePhoneOne: 'Mantenha o ImageX rodando no PC e conecte o celular à mesma rede Wi-Fi de confiança.',
    guidePhoneTwo: 'Abra o endereço local do ImageX no Safari do iPhone ou Chrome do Android (rode ipconfig no Windows para ver seu IPv4; não use localhost no celular).',
    guidePhoneExample: 'Exemplo de formato (use o endereço real do seu PC):',
    guidePhoneShortcut: 'Para acessar como app, use Adicionar à Tela de Início no Safari ou Instalar app no Chrome do Android.',
    guideTrayTitle: 'Mantenha em segundo plano no Windows',
    guideTrayOne: 'Ao fechar a janela, escolha Manter em segundo plano para manter o Music Connect e o acesso pelo celular ativos.',
    guideTrayTwo: 'Use o ícone do ImageX na área de notificação do Windows para reabrir a janela ou encerrar.',
    guideTimelineTitle: 'Monte sua Timeline',
    guideTimelineOne: 'Abra a Timeline e adicione um link compatível em Fontes, ou use Adicionar primeira fonte por link se o feed estiver vazio.',
    guideTimelineTwo: 'Filtre por fonte ou tipo de mídia para ver o que interessa. Comece com uma fonte só para identificar o que foi adicionado.',
    guideTimelineLink: 'Veja a Timeline real no desktop',
    guideCaptureTitle: 'Sua primeira fonte no celular',
    guideCaptureBody: 'Detalhe da Timeline mobile em uma instalação nova. Adicione a primeira fonte por link para começar a preencher seu feed.',
    guideCaptureLink: 'Abra a captura de tela do celular',
    navFeatures: 'Recursos',
    navQuickStart: 'Instalar & Segurança',
    navCommunity: 'Comunidade',
    navDownload: 'Baixar v6.0.1',
    heroEyebrow: '100% Gratuito • App Nativo Windows & Wi-Fi no Celular',
    heroTitle: 'Seu Music Hub privado, timeline de criadores e suíte de mídia no Windows e iPhone.',
    heroSubtitle:
      'Ouça músicas, podcasts e organize galerias e vídeos localmente sem assinaturas. Instale no Windows como um app de desktop nativo e leve sua biblioteca para o celular pelo Wi-Fi.',
    ctaDownload: 'Baixar IMAGEX v6.0.1',
    ctaDownloadMetaFallback: 'v6.0.1 • IMAGEX-Setup-6.0.1.exe',
    ctaCommunity: 'Entrar na Comunidade',
    ctaDonate: 'Apoiar o Projeto',
    ctaSource: 'Ver Código no GitHub',
    previewLabel: 'Prévia interativa do aplicativo',
    tabTimeline: 'Timeline Unificada',
    timelinePreviewJump: 'Ver a captura da Timeline',
    musicPreviewTitle: 'Music Hub em ação',
    musicPreviewDescription: 'Descoberta ao vivo no YouTube Music e Podcasts RSS, motor de áudio Dual-Deck, letras sincronizadas e IMAGEX Connect na v6.0.1.',
    musicPreviewLink: 'Abrir captura do Music Hub em tamanho original',
    timelinePreviewTitle: 'Timeline em uso',
    timelinePreviewDescription: 'A Timeline no desktop com mídia de exemplo, criadores salvos e fontes integradas.',
    timelinePreviewLink: 'Abrir captura da Timeline em tamanho original',
    tabShorts: 'Smart Shorts',
    tabStream: 'Web Stream (0 MB)',
    tabMobile: 'Celular via Wi-Fi',
    panelTimelineBadge: 'Profile Hub • Início Limpo',
    panelTimelineTitle: 'Seus criadores e lotes locais em um só feed',
    panelTimelineDesc:
      'Adicione links de criadores ou lotes locais quando quiser. Filtre por fonte, explore perfis sem sair da tela e escolha exatamente o que salvar.',
    panelShortsBadge: 'Detecção de Clímax Ouro / Prata / Bronze',
    panelShortsTitle: 'Pule direto para os melhores momentos',
    panelShortsDesc:
      'Player vertical 9:16 com marcadores automáticos de destaque (15s, 30s ou 60s), áudio contínuo ao rolar e pré-carregamento inteligente.',
    panelStreamBadge: 'Sem Lotar o SSD',
    panelStreamTitle: 'Organize e assista ocupando 0 MB no disco',
    panelStreamDesc:
      'Salve vídeos como Web Stream com zero peso no HD, renove links expirados automaticamente ou baixe álbuns em resolução máxima original.',
    panelMobileBadge: 'Servidor no PC -> Navegador do Celular',
    panelMobileTitle: 'Ouça e navegue no celular pelo Wi-Fi local',
    panelMobileDesc: 'Rode o IMAGEX no PC e abra http://<SEU_IP>:8100 no celular conectado ao mesmo Wi-Fi.',
    whyHeading: 'Feito para privacidade, velocidade e organização',
    whySubheading: 'Suas músicas, playlists e mídias ficam no seu PC por padrão. Sem conta obrigatória nem assinatura.',
    card1Title: 'Music Hub Completo',
    card1Desc: 'Importe playlists do Spotify (>100 faixas) e YouTube, toque com Dual-Deck e EQ, veja letras sincronizadas e use offline no iPhone.',
    card2Title: 'Resolução Máxima & Anti-Duplicatas',
    card2Desc: 'Extraia álbuns e vídeos na qualidade original e limpe coleções repetidas ou cópias de baixa resolução automaticamente.',
    card3Title: 'Destaques Inteligentes na Barra',
    card3Desc: 'Veja os picos do vídeo na barra do player ou navegue direto pelos melhores trechos no feed vertical de Shorts.',
    card4Title: 'Instalador Nativo no Windows',
    card4Desc: 'Instala limpo em %LocalAppData% sem pedir Admin, separa programa dos seus dados e atualiza silenciosamente dentro do app.',
    installHeading: 'Instale em 60 segundos e Verifique Cada Build',
    installSubheading: 'Não acredite só na nossa palavra — confira a prova criptográfica SLSA do GitHub, o hash SHA-256 e os logs públicos antes de abrir.',
    step1Title: '1. Baixe o IMAGEX-Setup',
    step1Desc: 'Baixe o IMAGEX-Setup-6.0.1.exe nas Releases do GitHub — instala em %LocalAppData% sem pedir senha de Administrador.',
    step2Title: '2. Confira Proveniência & SHA-256',
    step2Desc: 'Cada release é compilada nos servidores do GitHub com SLSA Build Provenance (gh attestation verify IMAGEX-Setup-6.0.1.exe -R profilehub-app/imagex) e SHA256SUMS.txt para checar no VirusTotal.',
    step2BuildLogs: 'Ver Logs e Attestations no GitHub ->',
    step3Title: '3. Ou Rode Direto do Código-Fonte',
    step3Desc: 'Quer zero executáveis prontos? Inspecione o código e execute pip install -r requirements.txt && python -m src.main direto do repositório.',
    firstRunTipsTitle: 'Dicas pra começar',
    firstRunZipTitle: 'Instalador vs. Executável Portátil',
    firstRunZipDescription: 'O IMAGEX-Setup-6.0.1.exe instala com atalhos, bandeja, links imagex:// e atualização automática silenciosa.',
    firstRunOfflineLink: 'Ver todos os arquivos da v6.0.1',
    firstRunTimelineTitle: 'Onde ficam meus dados?',
    firstRunTimelineDescription: 'Nas versões instaladas, bibliotecas, playlists e configurações ficam seguras em %LocalAppData%\IMAGEX entre atualizações.',
    communityHeading: 'Gratuito para sempre. Mantido pela comunidade.',
    communityDesc:
      'O IMAGEX nunca trava funções atrás de assinatura ou anúncios. Entre no nosso Discord principal em inglês (com canal dedicado #pt-br-chat) para sugerir recursos, tirar dúvidas ou doar voluntariamente para manter o projeto ativo.',
    communityPendingNotice:
      'Os links da comunidade e de doação estão sendo finalizados — acompanhe as Releases do GitHub ou preencha website/config.js.',
    donateSecondaryLabel: 'Outra Forma de Apoio',
    footerLicense: 'IMAGEX • Suíte Desktop e Web Local Source-Available.',
    footerPrivacy: 'Dados e privacidade',
  },
};
