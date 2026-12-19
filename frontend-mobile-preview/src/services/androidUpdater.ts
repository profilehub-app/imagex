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
  digest?: string;
}

function normalizeSha256(raw?: string): string | undefined {
  const cleaned = String(raw || '').trim().replace(/^sha256:/i, '').toLowerCase();
  return /^[a-f0-9]{64}$/.test(cleaned) ? cleaned : undefined;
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

export function compareVersionSkew(
  targetVersion: string,
  referenceVersion: string | undefined,
): 'none' | 'minor_ahead' | 'major_ahead' {
  if (!referenceVersion || !isNewerVersion(targetVersion, referenceVersion)) return 'none';
  const targetParts = parseVersionParts(targetVersion);
  const refParts = parseVersionParts(referenceVersion);
  if ((targetParts[0] ?? 0) > (refParts[0] ?? 0)) return 'major_ahead';
  return 'minor_ahead';
}

function pickGithubAsset(assets: GithubAsset[] | undefined): {
  mode: 'zip' | 'apk';
  url: string;
  source: 'github_zip' | 'github_apk';
  sha256?: string;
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
    return {
      mode: 'zip',
      url: zipAsset.browser_download_url,
      source: 'github_zip',
      sha256: normalizeSha256(zipAsset.digest),
    };
  }

  const apkAsset = assets.find((a) => {
    const name = String(a.name || '').toLowerCase();
    return name.endsWith('.apk') && Boolean(a.browser_download_url);
  });
  if (apkAsset?.browser_download_url) {
    return {
      mode: 'apk',
      url: apkAsset.browser_download_url,
      source: 'github_apk',
      sha256: normalizeSha256(apkAsset.digest),
    };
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

  // SAFETY FIRST: When connected to an updated PC server, ALWAYS prefer matching the PC server's
  // exact compiled frontend bundle so Android and PC never suffer API version skew.
  if (pcVersion && baseUrl && isNewerVersion(pcVersion, currentVersion)) {
    const matchesGithub =
      releaseData?.tag_name && releaseData.tag_name.trim().replace(/^v/i, '') === pcVersion;
    return {
      update_available: true,
      current_version: currentVersion,
      latest_version: pcVersion,
      release_name: (matchesGithub && releaseData?.name) || `IMAGEX ${pcVersion}`,
      release_notes: (matchesGithub && releaseData?.body) || '',
      published_at: (matchesGithub && releaseData?.published_at) || new Date().toISOString(),
      html_url: releaseData?.html_url || `https://github.com/${DEFAULT_GITHUB_REPO}/releases`,
      is_git_repo: false,
      is_frozen: false,
      repository: DEFAULT_GITHUB_REPO,
      checked_at: checkedAt,
      android_update_mode: 'zip',
      android_download_url: `${baseUrl}/api/android/web-bundle.zip`,
      android_update_source: 'pc_server',
      android_server_version: pcVersion,
      android_version_skew: 'none',
    };
  }

  if (releaseData?.tag_name) {
    const latestVersion = releaseData.tag_name.trim().replace(/^v/i, '');
    const ghAsset = pickGithubAsset(releaseData.assets);
    const hasNewerGithub = isNewerVersion(latestVersion, currentVersion);

    if (hasNewerGithub && ghAsset) {
      // Detect potential API version skew against connected PC (or major jump when offline).
      const skew = pcVersion
        ? compareVersionSkew(latestVersion, pcVersion)
        : compareVersionSkew(latestVersion, currentVersion) === 'major_ahead'
          ? 'major_ahead'
          : 'none';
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
        android_server_version: pcVersion,
        android_version_skew: skew,
        android_expected_sha256: ghAsset.sha256,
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
      android_server_version: pcVersion,
      android_version_skew: 'none',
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
    android_server_version: pcVersion,
    android_version_skew: 'none',
    error: githubError,
  };
}
