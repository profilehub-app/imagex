export interface PinterestSessionStatus {
  authenticated: boolean;
  username: string | null;
  cookie_count: number;
  updated_at: string | null;
  has_sess_cookie: boolean;
  has_csrf_cookie: boolean;
}

const PINTEREST_URL_RE = /(?:^|https?:\/\/)(?:[a-z0-9-]+\.)*(?:pinterest\.[a-z]{2,}(?:\.[a-z]{2})?|pinimg\.com|pin\.it)(?:\/|$|\?)/i;

export function isPinterestUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return PINTEREST_URL_RE.test(url.trim());
}

export function isPinterestAuthError(message: string | null | undefined): boolean {
  if (!message) return false;
  const low = message.toLowerCase();
  return (
    low.includes('pinterest_auth_required') ||
    low.includes('pinterest_login_required') ||
    (low.includes('pinterest') && (low.includes('login') || low.includes('autentic') || low.includes('conecte sua conta')))
  );
}

export async function getPinterestSession(): Promise<PinterestSessionStatus> {
  const res = await fetch('/api/pinterest/session');
  if (!res.ok) {
    throw new Error(`Falha ao consultar sessão Pinterest (${res.status})`);
  }
  return res.json();
}

export async function startPinterestLogin(timeoutSeconds = 180): Promise<PinterestSessionStatus> {
  const res = await fetch('/api/pinterest/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeout_seconds: timeoutSeconds }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.detail || `Falha no login do Pinterest (${res.status})`);
  }
  return data.session as PinterestSessionStatus;
}

export async function importPinterestCookies(
  cookies: string,
  username = ''
): Promise<PinterestSessionStatus> {
  const res = await fetch('/api/pinterest/import-cookies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies, username }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.detail || `Falha ao importar cookies do Pinterest (${res.status})`);
  }
  return data.session as PinterestSessionStatus;
}

export async function logoutPinterest(): Promise<PinterestSessionStatus> {
  const res = await fetch('/api/pinterest/logout', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.detail || `Falha ao desconectar Pinterest (${res.status})`);
  }
  return data.session as PinterestSessionStatus;
}
