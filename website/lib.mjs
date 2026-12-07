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
      assetName: 'IMAGEX-Setup-6.1.0.exe',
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
    assetName: chosen?.name || 'IMAGEX-Setup-6.1.0.exe',
    sizeBytes: Number(chosen?.size || 0),
    downloadUrl: chosenUrl || releaseUrl,
    releaseUrl,
  };
}

export const COPY = {
  en: {
    pageTitle: 'IMAGEX v6.1.0 — Timeline, Music Hub & Private Media Suite',
    navRelease: 'What’s new in v6.1.0',
    navGuides: 'Quick guides',
    releaseKicker: 'Release v6.1.0',
    releaseHeading: 'What’s new in ImageX v6.1.0',
    releaseIntro: 'A huge leap for everyday browsing: the completely rebuilt Timeline Hub with private local For You ranking, instant cross-view Safe Mode, and tactile Híbrida Viva motion alongside the complete Music Hub.',
    releaseMobileTitle: 'Rebuilt Timeline, Local For You & BM25 Search',
    releaseMobileBody: 'MusicHub-style Navigation Rail, unified top bar, Fresh-First skeleton loading with pinned scroll, SQLite For You personalization, instant multi-source search, and native mobile swipes.',
    releaseProbeTitle: 'Híbrida Viva Motion & Cross-View Safe Mode',
    releaseProbeBody: 'Stationary-hitbox 3D controls with dual-layer SVG cross-morphs and Harpa Doce audio cues, plus zero-delay RAM Safe Mode across all views with instant live restore.',
    releaseLink: 'Read the v6.1.0 release notes',
    guidesHeading: 'Quick guides',
    guidesIntro: 'Install in seconds on Windows, listen or browse from your phone over Wi-Fi, or build your Timeline.',
    guideWindowsTitle: 'Install on Windows',
    guideWindowsOne: 'Download IMAGEX-Setup-6.1.0.exe and run it — no Administrator prompt needed.',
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
    guideCaptureBody: 'A close-up from the mobile Timeline v6.1.0 on a fresh setup with bottom navigation. Tap Add first source by link to start filling your feed.',
    guideCaptureLink: 'Open the mobile screenshot',
    navFeatures: 'Features',
    navQuickStart: 'Install & Trust',
    navCommunity: 'Community',
    navDownload: 'Download v6.1.0',
    heroEyebrow: '100% Free • Native Windows App & Mobile Wi-Fi',
    heroTitle: 'Your creators, music, and galleries in one alive, private desktop app.',
    heroSubtitle:
      'Ditch scattered browser tabs and algorithmic tracking. Enjoy a freshly overhauled Timeline with local For You ranking, 0 MB web streams, Dual-Deck Hi-Fi Music Hub, Smart Shorts, and silky Wi-Fi access on iPhone and Android.',
    ctaDownload: 'Download IMAGEX v6.1.0',
    ctaDownloadMetaFallback: 'v6.1.0 • IMAGEX-Setup-6.1.0.exe',
    ctaCommunity: 'Join Community',
    ctaDonate: 'Support Project',
    ctaSource: 'View Source on GitHub',
    previewLabel: 'Interactive product preview',
    tabTimeline: 'Unified Timeline',
    timelinePreviewJump: 'See the Timeline screenshot',
    musicPreviewTitle: 'Music Hub in action',
    musicPreviewDescription: 'Live YouTube Music & RSS Podcast discovery, Dual-Deck audio engine, synced lyrics, and IMAGEX Connect LAN playback in v6.1.0.',
    musicPreviewLink: 'Open full-size Music Hub screenshot',
    timelinePreviewTitle: 'Timeline v6.1.0 in action',
    timelinePreviewDescription: 'The all-new MusicHub-style Timeline with navigation rail, unified search top bar, private For You cards, and tactile Híbrida Viva motion.',
    timelinePreviewLink: 'Open full-size Timeline screenshot',
    tabShorts: 'Smart Shorts',
    tabStream: 'Web Stream (0 MB)',
    tabMobile: 'Mobile Wi-Fi',
    panelTimelineBadge: 'v6.1.0 • Local For You + BM25 Search',
    panelTimelineTitle: 'Your creators and local batches in one alive feed',
    panelTimelineDesc:
      'Add creator links or local collections when you want. Filter sources without clutter, rank For You privately on-device, and pick exactly what to keep.',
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
    panelMobileDesc: 'Run IMAGEX on your PC and open http://<YOUR_IP>:8100 on a phone on the same Wi-Fi with full swipe navigation.',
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
    step1Desc: 'Grab IMAGEX-Setup-6.1.0.exe from GitHub Releases and run it — installs per-user in %LocalAppData% with no Admin prompt.',
    step2Title: '2. Verify Provenance & SHA-256',
    step2Desc: 'Every release binary is compiled on GitHub servers with SLSA Build Provenance (gh attestation verify IMAGEX-Setup-6.1.0.exe -R profilehub-app/imagex) plus SHA256SUMS.txt for VirusTotal checking before SmartScreen bypass.',
    step2BuildLogs: 'View GitHub Actions & Attestations ->',
    step3Title: '3. Or Run Auditable Python Source',
    step3Desc: 'Want zero prebuilt binaries? Inspect the repository and run pip install -r requirements.txt && python -m src.main directly from source.',
    firstRunTipsTitle: 'First-launch tips',
    firstRunZipTitle: 'Installer vs. Portable EXE',
    firstRunZipDescription: 'IMAGEX-Setup-6.1.0.exe installs permanently with shortcuts, System Tray, imagex:// links, and silent auto-updates.',
    firstRunOfflineLink: 'See all v6.1.0 release assets',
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
    pageTitle: 'IMAGEX v6.1.0 — Timeline, Music Hub e Suíte Privada de Mídia',
    navRelease: 'Novidades v6.1.0',
    navGuides: 'Guias rápidos',
    releaseKicker: 'Versão v6.1.0',
    releaseHeading: 'O que há de novo no ImageX v6.1.0',
    releaseIntro: 'Um salto gigantesco no uso diário: Timeline totalmente reconstruída com feed Para Você 100% local, Safe Mode instantâneo entre telas e física tátil Híbrida Viva junto do Music Hub completo.',
    releaseMobileTitle: 'Timeline Reconstruída, Para Você Local & Busca BM25',
    releaseMobileBody: 'Menu lateral estilo Music Hub, barra superior unificada, carregamento Fresh-First com scroll preso no topo, ranking SQLite privado, busca multi-fonte e gestos mobile naturais.',
    releaseProbeTitle: 'Movimento Híbrida Viva & Safe Mode Sem Vazamento',
    releaseProbeBody: 'Botões 3D com hitbox estacionária, morph em dupla camada e som Harpa Doce auto-silenciado, além de Safe Mode instantâneo em RAM com restauração ao vivo sem reiniciar.',
    releaseLink: 'Leia as notas da versão v6.1.0',
    guidesHeading: 'Guias rápidos',
    guidesIntro: 'Instale em segundos no Windows, ouça e navegue pelo celular no Wi-Fi ou monte sua Timeline.',
    guideWindowsTitle: 'Instale no Windows',
    guideWindowsOne: 'Baixe o IMAGEX-Setup-6.1.0.exe e execute — não precisa de permissão de Administrador.',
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
    guideCaptureBody: 'Detalhe da Timeline v6.1.0 mobile em uma instalação limpa com barra inferior. Adicione a primeira fonte por link para começar a preencher seu feed.',
    guideCaptureLink: 'Abra a captura de tela do celular',
    navFeatures: 'Recursos',
    navQuickStart: 'Instalar & Segurança',
    navCommunity: 'Comunidade',
    navDownload: 'Baixar v6.1.0',
    heroEyebrow: '100% Gratuito • App Nativo Windows & Wi-Fi no Celular',
    heroTitle: 'Seus criadores, músicas e galerias em um só app vivo, rápido e privado.',
    heroSubtitle:
      'Abandone dezenas de abas abertas e rastreamento na nuvem. Aproveite a nova Timeline com Para Você local, streams com 0 MB em disco, Music Hub Dual-Deck, Smart Shorts e gestos suaves no iPhone e Android via Wi-Fi.',
    ctaDownload: 'Baixar IMAGEX v6.1.0',
    ctaDownloadMetaFallback: 'v6.1.0 • IMAGEX-Setup-6.1.0.exe',
    ctaCommunity: 'Entrar na Comunidade',
    ctaDonate: 'Apoiar o Projeto',
    ctaSource: 'Ver Código no GitHub',
    previewLabel: 'Prévia interativa do aplicativo',
    tabTimeline: 'Timeline Unificada',
    timelinePreviewJump: 'Ver a captura da Timeline',
    musicPreviewTitle: 'Music Hub em ação',
    musicPreviewDescription: 'Descoberta ao vivo no YouTube Music e Podcasts RSS, motor de áudio Dual-Deck, letras sincronizadas e IMAGEX Connect na v6.1.0.',
    musicPreviewLink: 'Abrir captura do Music Hub em tamanho original',
    timelinePreviewTitle: 'Timeline v6.1.0 em ação',
    timelinePreviewDescription: 'A nova Timeline estilo Music Hub com menu lateral retrátil, busca unificada, feed Para Você privado e animações táteis Híbrida Viva.',
    timelinePreviewLink: 'Abrir captura da Timeline em tamanho original',
    tabShorts: 'Smart Shorts',
    tabStream: 'Web Stream (0 MB)',
    tabMobile: 'Celular via Wi-Fi',
    panelTimelineBadge: 'v6.1.0 • Para Você Local + Busca BM25',
    panelTimelineTitle: 'Seus criadores e lotes locais em um feed vivo',
    panelTimelineDesc:
      'Adicione links de criadores ou lotes locais quando quiser. Filtre fontes sem bagunça, treine seu Para Você no próprio PC e escolha exatamente o que salvar.',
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
    panelMobileDesc: 'Rode o IMAGEX no PC e abra http://<SEU_IP>:8100 no celular conectado ao mesmo Wi-Fi com gestos de deslize completos.',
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
    step1Desc: 'Baixe o IMAGEX-Setup-6.1.0.exe nas Releases do GitHub — instala em %LocalAppData% sem pedir senha de Administrador.',
    step2Title: '2. Confira Proveniência & SHA-256',
    step2Desc: 'Cada release é compilada nos servidores do GitHub com SLSA Build Provenance (gh attestation verify IMAGEX-Setup-6.1.0.exe -R profilehub-app/imagex) e SHA256SUMS.txt para checar no VirusTotal.',
    step2BuildLogs: 'Ver Logs e Attestations no GitHub ->',
    step3Title: '3. Ou Rode Direto do Código-Fonte',
    step3Desc: 'Quer zero executáveis prontos? Inspecione o código e execute pip install -r requirements.txt && python -m src.main direto do repositório.',
    firstRunTipsTitle: 'Dicas pra começar',
    firstRunZipTitle: 'Instalador vs. Executável Portátil',
    firstRunZipDescription: 'O IMAGEX-Setup-6.1.0.exe instala com atalhos, bandeja, links imagex:// e atualização automática silenciosa.',
    firstRunOfflineLink: 'Ver todos os arquivos da v6.1.0',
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
