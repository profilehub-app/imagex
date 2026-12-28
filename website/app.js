import {
  COPY,
  TUTORIALS,
  formatBytes,
  normalizeGithubRepo,
  resolveLanguage,
  sanitizeExternalUrl,
  selectReleaseAsset,
} from './lib.mjs?v=v650-1';

const rawConfig = (typeof window !== 'undefined' && window.IMAGEX_SITE_CONFIG) || {};
const githubRepo = normalizeGithubRepo(rawConfig.githubRepo);
const communityUrl = sanitizeExternalUrl(rawConfig.communityUrl);
const donatePrimaryUrl = sanitizeExternalUrl(rawConfig.donatePrimaryUrl);
const donateSecondaryUrl = sanitizeExternalUrl(rawConfig.donateSecondaryUrl);
const repoUrl = `https://github.com/${githubRepo}`;
const defaultReleasesUrl = `${repoUrl}/releases/latest`;

let currentLang = 'en';
let currentTutorialFilter = 'all';
let latestReleaseInfo = selectReleaseAsset(null, githubRepo);

function safeGetStoredLang() {
  try {
    return localStorage.getItem('imagex_site_lang') || '';
  } catch {
    return '';
  }
}

function safeStoreLang(lang) {
  try {
    localStorage.setItem('imagex_site_lang', lang);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function setHrefOrHide(el, url) {
  if (!el) return;
  if (url) {
    el.href = url;
    el.hidden = false;
  } else {
    el.removeAttribute('href');
    el.hidden = true;
  }
}

function renderTutorials() {
  const container = document.getElementById('tutorials-grid');
  if (!container) return;
  const dict = COPY[currentLang];
  const items = TUTORIALS[currentLang] || TUTORIALS.en;
  const filtered =
    currentTutorialFilter === 'all'
      ? items
      : items.filter((item) => item.filterGroup === currentTutorialFilter);

  container.textContent = '';

  for (const item of filtered) {
    const article = document.createElement('article');
    article.className = 'card tutorial-card';
    article.id = `tutorial-${item.id}`;

    const head = document.createElement('div');
    head.className = 'tutorial-card-head';

    const badge = document.createElement('span');
    badge.className = 'tutorial-badge';
    badge.textContent = item.badge;

    const category = document.createElement('span');
    category.className = 'tutorial-category';
    category.textContent = item.category;

    head.append(badge, category);

    const title = document.createElement('h3');
    title.textContent = item.title;

    const summary = document.createElement('p');
    summary.textContent = item.summary;

    const stepsList = document.createElement('ol');
    stepsList.className = 'tutorial-steps';

    for (const step of item.steps) {
      const li = document.createElement('li');
      const wrap = document.createElement('div');
      const stepTitle = document.createElement('span');
      stepTitle.className = 'tutorial-step-title';
      stepTitle.textContent = step.title;
      const stepBody = document.createElement('span');
      stepBody.textContent = step.body;
      wrap.append(stepTitle, stepBody);
      li.appendChild(wrap);
      stepsList.appendChild(li);
    }

    article.append(head, title, summary, stepsList);

    if (item.tip) {
      const tip = document.createElement('p');
      tip.className = 'tutorial-tip';
      const tipStrong = document.createElement('strong');
      tipStrong.textContent = `${dict.tutorialTipLabel} `;
      tip.append(tipStrong, document.createTextNode(item.tip));
      article.appendChild(tip);
    }

    if (item.imageAsset) {
      const link = document.createElement('a');
      link.className = 'tutorial-thumb-link';
      link.href = item.imageAsset;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';

      const img = document.createElement('img');
      img.className = 'tutorial-thumb';
      img.src = item.imageAsset;
      img.alt = item.imageAlt || item.title;
      img.loading = 'lazy';
      img.decoding = 'async';

      const caption = document.createElement('span');
      caption.className = 'inline-link';
      caption.textContent = dict.tutorialOpenImage;

      link.append(img, caption);
      article.appendChild(link);
    }

    container.appendChild(article);
  }
}

function applyTranslations(lang) {
  currentLang = lang === 'pt-BR' ? 'pt-BR' : 'en';
  const dict = COPY[currentLang];
  document.documentElement.lang = currentLang === 'pt-BR' ? 'pt-BR' : 'en';
  document.title = dict.pageTitle;

  const privacyTarget = currentLang === 'pt-BR' ? './privacy.html#pt' : './privacy.html#en';
  for (const id of ['footer-privacy-link', 'home-privacy-cta']) {
    const el = document.getElementById(id);
    if (el) el.href = privacyTarget;
  }

  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute('data-i18n');
    if (key && Object.hasOwn(dict, key)) {
      node.textContent = dict[key];
    }
  }

  for (const btn of document.querySelectorAll('[data-lang-btn]')) {
    const active = btn.getAttribute('data-lang-btn') === currentLang;
    btn.setAttribute('aria-pressed', String(active));
  }

  renderTutorials();
  renderReleaseMetadata();
}

function renderReleaseMetadata() {
  const dict = COPY[currentLang];
  const versionBadge = document.getElementById('release-version-pill');
  const metaText = document.getElementById('download-meta-text');
  const primaryDownload = document.getElementById('hero-download-btn');
  const androidDownload = document.getElementById('hero-android-btn');
  const headerDownload = document.getElementById('header-download-btn');

  if (primaryDownload) primaryDownload.href = latestReleaseInfo.downloadUrl || defaultReleasesUrl;
  if (androidDownload) androidDownload.href = latestReleaseInfo.androidDownloadUrl || defaultReleasesUrl;
  if (headerDownload) headerDownload.href = latestReleaseInfo.downloadUrl || defaultReleasesUrl;

  if (versionBadge) {
    versionBadge.textContent = latestReleaseInfo.version || 'v6.6.2';
  }

  if (metaText) {
    if (latestReleaseInfo.version) {
      const sizeStr = formatBytes(latestReleaseInfo.sizeBytes);
      const sizePart = sizeStr ? ` (${sizeStr})` : '';
      const apkPart = latestReleaseInfo.androidAssetName ? ` • ${latestReleaseInfo.androidAssetName}` : '';
      metaText.textContent = `${latestReleaseInfo.version} • ${latestReleaseInfo.assetName}${sizePart}${apkPart}`;
    } else {
      metaText.textContent = dict.ctaDownloadMetaFallback;
    }
  }
}

function wireExternalLinks() {
  const sourceBtn = document.getElementById('hero-source-btn');
  const footerRepo = document.getElementById('footer-repo-link');
  const ciBuildLink = document.getElementById('ci-build-link');
  if (sourceBtn) sourceBtn.href = repoUrl;
  if (footerRepo) footerRepo.href = repoUrl;
  if (ciBuildLink) ciBuildLink.href = `${repoUrl}/actions`;

  setHrefOrHide(document.getElementById('hero-community-btn'), communityUrl);
  setHrefOrHide(document.getElementById('section-community-btn'), communityUrl);
  setHrefOrHide(document.getElementById('hero-donate-btn'), donatePrimaryUrl);
  setHrefOrHide(document.getElementById('section-donate-btn'), donatePrimaryUrl);
  setHrefOrHide(document.getElementById('section-donate-secondary-btn'), donateSecondaryUrl);

  const pendingNote = document.getElementById('community-pending-note');
  if (pendingNote) {
    pendingNote.hidden = Boolean(communityUrl || donatePrimaryUrl || donateSecondaryUrl);
  }
}

function wireTabs() {
  const tablist = document.querySelector('[role="tablist"]');
  if (!tablist) return;
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  const panels = Array.from(document.querySelectorAll('[role="tabpanel"]'));

  const selectTab = (targetTab, moveFocus = false) => {
    for (const tab of tabs) {
      const selected = tab === targetTab;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      tab.toggleAttribute('focusgroupstart', selected);
    }
    for (const panel of panels) {
      const owns = panel.getAttribute('aria-labelledby') === targetTab.id;
      if (owns) {
        panel.removeAttribute('hidden');
      } else {
        panel.setAttribute('hidden', 'until-found');
      }
    }
    targetTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (moveFocus) targetTab.focus();
  };

  for (const tab of tabs) {
    tab.addEventListener('click', () => selectTab(tab));
  }

  tablist.addEventListener('keydown', (event) => {
    const idx = tabs.indexOf(document.activeElement);
    if (idx === -1) return;
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      selectTab(tabs[(idx + 1) % tabs.length], true);
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      selectTab(tabs[(idx - 1 + tabs.length) % tabs.length], true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab(tabs[0], true);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab(tabs[tabs.length - 1], true);
    }
  });

  for (const panel of panels) {
    panel.addEventListener('beforematch', () => {
      const tabId = panel.getAttribute('aria-labelledby');
      const ownerTab = tabs.find((t) => t.id === tabId);
      if (ownerTab) selectTab(ownerTab);
    });
  }
}

function wireTutorialFilters() {
  const buttons = Array.from(document.querySelectorAll('[data-tutorial-filter]'));
  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-tutorial-filter') || 'all';
      currentTutorialFilter = next;
      for (const b of buttons) {
        b.setAttribute('aria-pressed', String(b === btn));
      }
      renderTutorials();
    });
  }
}

async function fetchLatestRelease() {
  try {
    const res = await fetch(`https://api.github.com/repos/${githubRepo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return;
    const data = await res.json();
    latestReleaseInfo = selectReleaseAsset(data, githubRepo);
    renderReleaseMetadata();
  } catch {
    // Keep graceful GitHub releases/latest fallback when offline or rate-limited.
  }
}

function init() {
  wireExternalLinks();
  wireTabs();
  wireTutorialFilters();

  for (const btn of document.querySelectorAll('[data-lang-btn]')) {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-lang-btn') || 'en';
      safeStoreLang(next);
      applyTranslations(next);
    });
  }

  const initialLang = resolveLanguage({
    search: window.location.search,
    stored: safeGetStoredLang(),
  });
  applyTranslations(initialLang);
  void fetchLatestRelease();
}

init();
