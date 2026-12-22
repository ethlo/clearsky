// Who may use Clearsky from outside this machine. On the machine itself (127.0.0.1, localhost)
// nothing changes. A host name in CLEARSKY_ALLOWED_HOSTS (a Cloudflare Tunnel's, say) is answered
// only for requests that Cloudflare Access let through: each carries a signed token
// (Cf-Access-Jwt-Assertion), checked here against the team's public keys, the application's
// AUD tag and the allowed emails. Without those settings such a host gets nothing, so a tunnel
// that is set up without Access fails closed. See docs/remote-access.md.
//
//   CLEARSKY_ALLOWED_HOSTS     clearsky.example.com (comma-separated; a port if it isn't 443)
//   CLEARSKY_CF_ACCESS_TEAM    the Cloudflare One team name (or its whole <team>.cloudflareaccess.com)
//   CLEARSKY_CF_ACCESS_AUD     the Access application's AUD tag
//   CLEARSKY_CF_ACCESS_EMAIL   who may come in (comma-separated); empty: whoever the Access policy lets in
//
// Paths under /hooks/ are let through without the token: they are for webhooks, which prove
// themselves with a secret of their own.

import { createPublicKey, verify } from 'node:crypto';

const list = (s) => String(s || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

export function accessConfig(env = process.env) {
  const hosts = list(env.CLEARSKY_ALLOWED_HOSTS);
  const team = String(env.CLEARSKY_CF_ACCESS_TEAM || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\.cloudflareaccess\.com\/?$/, '');
  const aud = String(env.CLEARSKY_CF_ACCESS_AUD || '').trim();
  return {
    hosts,
    access: team && aud ? { team, aud, issuer: `https://${team}.cloudflareaccess.com`, emails: list(env.CLEARSKY_CF_ACCESS_EMAIL) } : null,
  };
}

// Paths that check a secret of their own and so need no Access token or page token.
export const ownSecretPath = (pathname) => pathname.startsWith('/hooks/');

const b64url = (s) => Buffer.from(String(s), 'base64url');

// Checks one Access token. `key(kid)` gives the public key (a KeyObject) for a key id, or null.
// Returns { ok: true, email } or { ok: false, why }.
export async function checkToken(token, { aud, issuer, emails = [] }, key, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { ok: false, why: 'no Access token' };
  let head, claims;
  try { head = JSON.parse(b64url(parts[0])); claims = JSON.parse(b64url(parts[1])); } catch { return { ok: false, why: 'unreadable token' }; }
  if (head.alg !== 'RS256') return { ok: false, why: `unexpected algorithm ${head.alg}` };
  const k = await key(head.kid);
  if (!k) return { ok: false, why: 'unknown signing key' };
  if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), k, b64url(parts[2]))) return { ok: false, why: 'bad signature' };
  if (claims.iss !== issuer) return { ok: false, why: 'another team\'s token' };
  if (!(Array.isArray(claims.aud) ? claims.aud : [claims.aud]).includes(aud)) return { ok: false, why: 'another application\'s token' };
  const t = now / 1000, skew = 60;
  if (typeof claims.exp !== 'number' || claims.exp < t - skew) return { ok: false, why: 'expired token' };
  if (typeof claims.nbf === 'number' && claims.nbf > t + skew) return { ok: false, why: 'token not valid yet' };
  const email = String(claims.email || '').toLowerCase();
  if (emails.length && !emails.includes(email)) return { ok: false, why: `${email || 'that login'} isn't allowed` };
  return { ok: true, email };
}

// The team's public keys, fetched when needed and again (at most once a minute) when a token
// names a key not seen yet: Access rotates its keys every few weeks.
export function teamKeys(issuer, { fetch: get = fetch, now = Date.now } = {}) {
  let keys = new Map(), at = 0, loading = null;
  const load = async () => {
    const res = await get(`${issuer}/cdn-cgi/access/certs`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    keys = new Map((body.keys || []).filter((k) => k.kid && k.kty === 'RSA').map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
    at = now();
  };
  return async (kid) => {
    if (!keys.has(kid) && now() - at > 60_000) {
      loading ||= load().catch((e) => { at = now(); console.error(`clearsky: couldn't fetch Cloudflare Access keys: ${e.message}`); }).finally(() => { loading = null; });
      await loading;
    }
    return keys.get(kid) || null;
  };
}

// The check for one request. Returns null when it may go on, else { code, error }.
// `loopback`: the request named this machine (127.0.0.1 or localhost), which needs no token.
export function accessGate(cfg, { key = cfg.access ? teamKeys(cfg.access.issuer) : null } = {}) {
  return async (req, pathname, { loopback }) => {
    if (loopback || ownSecretPath(pathname)) return null;
    if (!cfg.access) return { code: 403, error: 'Clearsky answers this host name only behind Cloudflare Access: set CLEARSKY_CF_ACCESS_TEAM and CLEARSKY_CF_ACCESS_AUD' };
    const r = await checkToken(req.headers['cf-access-jwt-assertion'], cfg.access, key);
    return r.ok ? null : { code: 403, error: `not let in: ${r.why}` };
  };
}
