// lib/sources/safety.mjs
//
// Vetting a URL the model chose.
//
// Until discovery, every URL came from catalog.mjs and was trusted. Once a
// model may name one, the server will fetch whatever it is told to -- which is
// server-side request forgery, and the interesting targets are all reachable
// only from inside: 169.254.169.254 hands out cloud credentials, 127.0.0.1
// reaches admin ports that never expected a caller, 10.x is the rest of the
// network.
//
// So the rule is deny-by-default on the address, and check again after every
// redirect: a public host that 302s to 10.0.0.5 defeats a check performed only
// once, and that is the ordinary shape of this attack rather than an exotic one.

import '../env.mjs';
import { promises as dns } from 'node:dns';

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

/** Names that always mean "this machine" or "this network". */
const BLOCKED_NAMES = [
  /^localhost$/i, /\.localhost$/i, /\.local$/i, /\.internal$/i,
  /^metadata\.google\.internal$/i,
];

/**
 * Address ranges that are not on the public internet.
 * Written out from the ranges themselves rather than pulled from a library, so
 * the list is auditable in place.
 */
function isPrivateV4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p;
  if (a === 0) return true;                       /* this network */
  if (a === 10) return true;                      /* RFC1918 */
  if (a === 127) return true;                     /* loopback */
  if (a === 169 && b === 254) return true;        /* link-local, incl. metadata */
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;  /* CGNAT */
  if (a >= 224) return true;                      /* multicast and reserved */
  return false;
}

function isPrivateV6(ip) {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (s === '::1' || s === '::') return true;
  if (/^f[cd]/.test(s)) return true;              /* unique local */
  if (/^fe80/.test(s)) return true;               /* link-local */
  /* An IPv4-mapped address hides a v4 target inside a v6 literal. */
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) return isPrivateV4(m[1]);
  return false;
}

const isIpV4 = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h);

/**
 * Scheme, credentials and literal-address checks. Synchronous, so it can run
 * before anything is resolved or fetched.
 */
export function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw)); }
  catch { return { ok: false, reason: 'not a URL' }; }

  if (!ALLOWED_SCHEMES.has(u.protocol))
    return { ok: false, reason: `scheme "${u.protocol}" is not allowed; only http and https` };

  if (u.username || u.password)
    return { ok: false, reason: 'credentials in the URL are not allowed' };

  const host = u.hostname;
  if (BLOCKED_NAMES.some((re) => re.test(host)))
    return { ok: false, reason: `"${host}" names a local or internal host` };

  if (isIpV4(host) && isPrivateV4(host))
    return { ok: false, reason: `${host} is not a public address` };
  /* new URL() strips the brackets from an IPv6 hostname, so test the bare form. */
  if (host.includes(':') && isPrivateV6(host))
    return { ok: false, reason: `${host} is not a public address` };

  return { ok: true, url: u };
}

/**
 * checkUrl, plus DNS: a public-looking name may resolve to a private address,
 * which is the whole point of a rebinding attack.
 */
export async function assertSafeUrl(raw, { resolve = dns.lookup } = {}) {
  const first = checkUrl(raw);
  if (!first.ok) throw new Error(`refused ${raw}: ${first.reason}`);

  const host = first.url.hostname;
  if (isIpV4(host) || host.includes(':')) return first.url;   /* already literal */

  let addrs;
  try { addrs = await resolve(host, { all: true }); }
  catch { throw new Error(`refused ${raw}: "${host}" does not resolve`); }

  for (const a of addrs) {
    const bad = a.family === 6 ? isPrivateV6(a.address) : isPrivateV4(a.address);
    if (bad) throw new Error(`refused ${raw}: "${host}" resolves to ${a.address}, which is not public`);
  }
  return first.url;
}

/**
 * Fetch with the safety rules applied at every hop.
 *
 * Redirects are followed by hand rather than by the runtime, because the
 * runtime will happily follow a 302 into a private network and the check that
 * ran on the original URL says nothing about where it ended up.
 */
export async function safeFetch(raw, opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    maxRedirects = 5,
    timeoutMs = Number(process.env.HYDROINQUIRE_PROBE_TIMEOUT_MS) || 4000,
    resolve,
    ...init
  } = opts;

  let url = String(raw);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (resolve) await assertSafeUrl(url, { resolve });
    else {
      const c = checkUrl(url);
      if (!c.ok) throw new Error(`refused ${url}: ${c.reason}`);
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url, { ...init, redirect: 'manual', signal: ac.signal });
    } finally { clearTimeout(timer); }

    const loc = res.headers && res.headers.get ? res.headers.get('location') : null;
    if (res.status >= 300 && res.status < 400 && loc) {
      url = new URL(loc, url).toString();
      continue;
    }
    return res;
  }
  throw new Error(`too many redirects from ${raw}`);
}
