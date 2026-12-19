import { version as appVersion } from '../../package.json';
import {
  getApiBaseUrl,
  getInstalledAndroidWebVersion,
  getNativeFetch,
  testServerConnection,
} from './apiBase';
import type { UpdateCheckResponse } from './realApi';

const DEFAULT_GITHUB_REPO = 'profilehub-app/imagex';

interface GithubAsset {
  name?: string;
  browser_download_url?: string;
}

interface GithubReleaseResponse {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
  assets?: GithubAsset[];
}

function parseVersionParts(raw: string): number[] {
  const clean = String(raw || '').trim().replace(/^v/i, '');
  const core = clean.split('-')[0].split('+')[0];
  return core.split('.').map((p) => {
    const match = p.match(/^\d+/);
    return match ? Number(match[0]) : 0;
  });
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseVersionParts(candidate);
  const b = parseVersionParts(current);
  if (a.length === 0) return false;
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return false;
}

function pickGithubAsset(assets: GithubAsset[] | undefined): {
  mode: 'zip' | 'apk';
  url: string;
  source: 'github_zip' | 'github_apk';
} | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;

  const zipAsset = assets.find((a) => {
    const name = String(a.name || '').toLowerCase();
    return (
      name.endsWith('.zip') &&
      (name.includes('web-bundle') || name.includes('frontend') || name.includes('imagex-web')) &&
      Boolean(a.browser_download_url)
    );
  });
  if (zipAsset?.browser_download_url) {
    return { mode: 'zip', url: zipAsset.browser_download_url, source: 'github_zip' };
  }

  const apkAsset = assets.find((a) => {
    const name = String(a.name || '').toLowerCase();
    return name.endsWith('.apk') && Boolean(a.browser_download_url);
  });
  if (apkAsset?.browser_download_url) {
    return { mode: 'apk', url: apkAsset.browser_download_url, source: 'github_apk' };
  }

  return null;
}

export async function checkAndroidUpdates(_force = false): Promise<UpdateCheckResponse> {
  const currentVersion = getInstalledAndroidWebVersion(appVersion);
  const checkedAt = Date.now();
  const baseUrl = getApiBaseUrl();

  let pcVersion: string | undefined;
  if (baseUrl) {
    const health = await testServerConnection(baseUrl, 3500);
    if (health.ok && health.version) {
      pcVersion = health.version.replace(/^v/i, '');
    }
  }

  let releaseData: GithubReleaseResponse | null = null;
  let githubError: string | null = null;
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 7000);
    try {
      const res = await getNativeFetch()(
        `https://api.github.com/repos/${DEFAULT_GITHUB_REPO}/releases/latest`,
        {
          method: 'GET',
          headers: { Accept: 'application/vnd.github.v3+json' },
          cache: 'no-store',
          signal: controller.signal,
        },
      );
      if (res.ok) {
        releaseData = (await res.json()) as GithubReleaseResponse;
      } else {
        githubError = `GitHub HTTP ${res.status}`;
      }
    } finally {
      window.clearTimeout(timer);
    }
  } catch (err) {
    githubError = err instanceof Error ? err.message : 'GitHub unreachable';
  }

  if (releaseData?.tag_name) {
    const latestVersion = releaseData.tag_name.trim().replace(/^v/i, '');
    const ghAsset = pickGithubAsset(releaseData.assets);
    const hasNewerGithub = isNewerVersion(latestVersion, currentVersion);

    if (hasNewerGithub && ghAsset) {
      return {
        update_available: true,
        current_version: currentVersion,
        latest_version: latestVersion,
        release_name: releaseData.name || `IMAGEX ${latestVersion}`,
        release_notes: releaseData.body || '',
        published_at: releaseData.published_at || '',
        html_url: releaseData.html_url || `https://github.com/${DEFAULT_GITHUB_REPO}/releases`,
        is_git_repo: false,
        is_frozen: false,
        repository: DEFAULT_GITHUB_REPO,
        checked_at: checkedAt,
        android_update_mode: ghAsset.mode,
        android_download_url: ghAsset.url,
        android_update_source: ghAsset.source,
      };
    }

    // If GitHub release is newer and connected PC server matches or is newer, pull OTA zip directly from PC.
    if (pcVersion && baseUrl && isNewerVersion(pcVersion, currentVersion)) {
      return {
        update_available: true,
        current_version: currentVersion,
        latest_version: pcVersion,
        release_name: releaseData.name || `IMAGEX ${pcVersion}`,
        release_notes: releaseData.body || '',
        published_at: releaseData.published_at || '',
        html_url: releaseData.html_url || `https://github.com/${DEFAULT_GITHUB_REPO}/releases`,
        is_git_repo: false,
        is_frozen: false,
        repository: DEFAULT_GITHUB_REPO,
        checked_at: checkedAt,
        android_update_mode: 'zip',
        android_download_url: `${baseUrl}/api/android/web-bundle.zip`,
        android_update_source: 'pc_server',
      };
    }

    return {
      update_available: hasNewerGithub,
      current_version: currentVersion,
      latest_version: latestVersion,
      release_name: releaseData.name || `IMAGEX ${latestVersion}`,
      release_notes: releaseData.body || '',
      published_at: releaseData.published_at || '',
      html_url: releaseData.html_url || `https://github.com/${DEFAULT_GITHUB_REPO}/releases`,
      is_git_repo: false,
      is_frozen: false,
      repository: DEFAULT_GITHUB_REPO,
      checked_at: checkedAt,
    };
  }

  // Offline from GitHub but connected to an updated PC server -> still offer direct OTA zip!
  if (pcVersion && baseUrl && isNewerVersion(pcVersion, currentVersion)) {
    return {
      update_available: true,
      current_version: currentVersion,
      latest_version: pcVersion,
      release_name: `IMAGEX ${pcVersion}`,
      release_notes: '',
      published_at: new Date().toISOString(),
      html_url: `https://github.com/${DEFAULT_GITHUB_REPO}/releases`,
      is_git_repo: false,
      is_frozen: false,
      repository: DEFAULT_GITHUB_REPO,
      checked_at: checkedAt,
      android_update_mode: 'zip',
      android_download_url: `${baseUrl}/api/android/web-bundle.zip`,
      android_update_source: 'pc_server',
    };
  }

  return {
    update_available: false,
    current_version: currentVersion,
    latest_version: currentVersion,
    release_name: `IMAGEX ${currentVersion}`,
    release_notes: '',
    published_at: '',
    html_url: `https://github.com/${DEFAULT_GITHUB_REPO}/releases`,
    is_git_repo: false,
    is_frozen: false,
    repository: DEFAULT_GITHUB_REPO,
    checked_at: checkedAt,
    error: githubError,
  };
}
