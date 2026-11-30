export const DEFAULT_GITHUB_REPO = 'profilehub-app/imagex';
export const DEFAULT_PROMO_SITE_URL = 'https://profilehub-app.github.io/imagex/';
export const DEFAULT_COMMUNITY_URL = 'https://discord.gg/mJdcBcpsd2';
export const DEFAULT_DONATE_URL = 'https://ko-fi.com/imagexapp';

const GITHUB_REPO_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?\/[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;

export interface CommunityConfig {
  githubRepo: string;
  releasesUrl: string;
  promoSiteUrl: string;
  communityUrl: string;
  donateUrl: string;
  donateSecondaryUrl: string;
  hasConfiguredChannels: boolean;
}

/** Normalize a GitHub owner/repo slug, falling back to DEFAULT_GITHUB_REPO on invalid input. */
export function normalizeGithubRepo(raw?: string | null): string {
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

/** Allow strictly valid public https:// URLs; return an empty string for anything else. */
export function validatePublicHttpsUrl(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

/** Resolve a public https:// URL from env, falling back to a default URL when unset or invalid. */
function resolvePublicHttpsUrl(raw?: string | null, fallback = ''): string {
  return validatePublicHttpsUrl(raw) || validatePublicHttpsUrl(fallback);
}

/** Build validated community and support configuration with public defaults and optional env overrides. */
export function getCommunityConfig(
  env?: Record<string, string | undefined>
): CommunityConfig {
  const source =
    env ??
    ((typeof import.meta !== 'undefined' &&
      (import.meta as unknown as { env?: Record<string, string | undefined> }).env) ||
      {});

  const githubRepo = normalizeGithubRepo(source.VITE_GITHUB_REPO);
  const promoSiteUrl = resolvePublicHttpsUrl(source.VITE_PROMO_SITE_URL, DEFAULT_PROMO_SITE_URL);
  const communityUrl = resolvePublicHttpsUrl(source.VITE_COMMUNITY_URL, DEFAULT_COMMUNITY_URL);
  const donateUrl = resolvePublicHttpsUrl(source.VITE_DONATE_URL, DEFAULT_DONATE_URL);
  const donateSecondaryUrl = validatePublicHttpsUrl(source.VITE_DONATE_SECONDARY_URL);

  return {
    githubRepo,
    releasesUrl: `https://github.com/${githubRepo}/releases`,
    promoSiteUrl,
    communityUrl,
    donateUrl,
    donateSecondaryUrl,
    hasConfiguredChannels: Boolean(communityUrl || donateUrl || donateSecondaryUrl),
  };
}
