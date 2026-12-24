// fos-client: a small client of the FounderOS API for scripts (the org
// importer, the brain sync). It talks to one server only and does what the
// web app does: the session cookie, the CSRF token, X-Workspace-ID on
// FounderOS routes, Idempotency-Key on creates, the paging shape, and the
// API's error body turned into a plain message.
//
// Sign-in, two ways:
//   local     on this machine, POST /api/v1/auth/local, which a FounderOS
//             without FOS_SIGN_IN answers for a request from loopback with a
//             loopback Host and no proxy headers (security/no_sign_in.go).
//   password  any address: FOS_EMAIL and FOS_PASSWORD from the environment
//             (never from arguments), and FOS_MFA_CODE when the account uses
//             two-step sign-in. None of them is ever printed or logged.
//
// Plain http is refused for anything but loopback (127.0.0.0/8, localhost,
// ::1): a session cookie and a password must not cross a network in clear.
// Redirects are not followed, so a cookie never goes to another host.
//
// No dependencies; Node 22 or newer (fetch, Headers.getSetCookie).

export const DEFAULT_URL = 'http://127.0.0.1:8801';
export const SESSION_COOKIE = 'better-auth.session_token';

/** A problem with what the person asked for (an address, a flag, a missing setting). */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/** A request that got no answer (the connection failed or timed out). */
export class NetworkError extends Error {
  constructor(method, path, cause) {
    super(`${method} ${path} got no answer: ${cause?.cause?.code || cause?.code || cause?.message || 'unknown error'}`);
    this.name = 'NetworkError';
    this.method = method;
    this.path = path;
  }
}

/**
 * An answer of 400 or more. FounderOS routes answer
 * {"error": {"code", "message", "detail"?, "setup"?, "ref"}}; upstream routes
 * (auth, workspaces) answer {"error": "...", "code"?}.
 */
export class ApiError extends Error {
  constructor({ method, path, status, code = '', message = '', ref = '', detail, setup = '', retryAfterMs }) {
    const what = message || `HTTP ${status}`;
    super(`${method} ${path} answered ${status}${code ? ` ${code}` : ''}: ${what}${setup ? ` (set up: ${setup})` : ''}${ref ? ` (ref ${ref})` : ''}`);
    this.name = 'ApiError';
    Object.assign(this, { method, path, status, code, apiMessage: what, ref, detail, setup, retryAfterMs });
  }
}

/** The code, message, ref, detail and setup of an error body. */
export function readErrorBody(status, json, text) {
  const e = json && typeof json === 'object' ? json.error : undefined;
  if (e && typeof e === 'object') {
    return { code: String(e.code || ''), message: String(e.message || ''), ref: String(e.ref || ''), detail: e.detail, setup: String(e.setup || '') };
  }
  // Upstream's rate limiter answers {"error": "rate_limit_exceeded", "message": "..."}.
  if (typeof e === 'string' && typeof json.message === 'string') return { code: String(json.code || e), message: json.message, ref: '', detail: undefined, setup: '' };
  if (typeof e === 'string') return { code: String(json.code || ''), message: e, ref: '', detail: undefined, setup: '' };
  const plain = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return { code: '', message: plain || `HTTP ${status}`, ref: '', detail: undefined, setup: '' };
}

/** Whether a host name is this machine: 127.0.0.0/8, localhost or ::1. */
export function isLoopbackHost(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return !!m && m.slice(1).every((n) => Number(n) <= 255);
}

/** The server's origin from an address, or a UsageError. Plain http only to loopback. */
export function checkBaseUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new UsageError(`${raw} isn't a web address. Give one like http://127.0.0.1:8801 or https://fos.example.com.`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UsageError(`${u.protocol} isn't supported: use https://, or http:// to this machine.`);
  if (u.username || u.password) throw new UsageError('Put no user name or password in the address; set FOS_EMAIL and FOS_PASSWORD in the environment instead.');
  if (u.pathname !== '/' || u.search || u.hash) throw new UsageError(`Give the server's address only (like ${u.origin}), with no path.`);
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
    throw new UsageError(`Plain http is allowed only to this machine (127.0.0.1, localhost or ::1). Use https://${u.host} for another address.`);
  }
  return u.origin;
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Milliseconds a Retry-After header asks for (seconds or an HTTP date). */
export function retryAfterMs(value, fallback = 1000, now = Date.now()) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const t = Date.parse(value);
  return Number.isNaN(t) ? fallback : Math.max(0, t - now);
}

export class FosClient {
  /**
   * @param {object} o
   * @param {string} [o.baseUrl] the server, default http://127.0.0.1:8801
   * @param {Function} [o.fetch] a fetch (tests pass a fake)
   * @param {Function} [o.sleep] waits (tests pass one that records)
   * @param {number} [o.timeoutMs] per request
   * @param {number} [o.maxWaitMs] the longest Retry-After it waits; longer is an error
   * @param {number} [o.minIntervalMs] the least time between two requests. The
   *   server allows 20 a second per address with a burst of 40
   *   (middleware/rate_limiter.go), shared with the web app on the same machine.
   */
  constructor({ baseUrl = DEFAULT_URL, fetch: f = globalThis.fetch, sleep = defaultSleep, timeoutMs = 90_000, maxWaitMs = 60_000, max429 = 5, maxNetworkRetries = 2, minIntervalMs = 0 } = {}) {
    this.base = checkBaseUrl(baseUrl);
    this.loopback = isLoopbackHost(new URL(this.base).hostname);
    this.fetch = f;
    this.sleep = sleep;
    this.timeoutMs = timeoutMs;
    this.maxWaitMs = maxWaitMs;
    this.max429 = max429;
    this.maxNetworkRetries = maxNetworkRetries;
    this.minIntervalMs = minIntervalMs;
    this.lastAt = 0;
    this.jar = new Map();
    this.csrf = '';
    this.workspace = null;
    this.stats = { requests: 0, retries: 0, waitedMs: 0 };
  }

  keepCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const m = /^\s*([^=;\s]+)=([^;]*)/.exec(c);
      if (!m) continue;
      const attrs = c.toLowerCase();
      const maxAge = /;\s*max-age=(-?\d+)/.exec(attrs);
      const expires = /;\s*expires=([^;]+)/.exec(attrs);
      const gone = m[2] === '' || (maxAge && Number(maxAge[1]) <= 0) || (!maxAge && expires && Date.parse(expires[1]) < Date.now());
      if (gone) this.jar.delete(m[1]);
      else this.jar.set(m[1], m[2]);
    }
  }

  hasSession() {
    return this.jar.has(SESSION_COOKIE) || [...this.jar.keys()].some((k) => /session/i.test(k));
  }

  /**
   * One request. FounderOS routes (/api/v1/fos/...) carry X-Workspace-ID once
   * a workspace is chosen; unsafe methods carry X-CSRF-Token. A 429 waits for
   * its Retry-After (up to maxWaitMs) and sends the same request again, with
   * the same Idempotency-Key. A request with no answer is sent again only
   * when that is safe: a GET, or a create with an Idempotency-Key (the
   * server replays the first result).
   * @returns {Promise<{status:number, json:any, headers:Headers, replayed:boolean}>}
   */
  async request(method, path, { body, query, idempotencyKey, headers: extra = {}, workspace } = {}) {
    method = method.toUpperCase();
    let url = this.base + path;
    if (query) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
      const s = q.toString();
      if (s) url += (url.includes('?') ? '&' : '?') + s;
    }
    const scoped = workspace ?? (path.startsWith('/api/v1/fos/') && !path.startsWith('/api/v1/fos/auth/'));
    const headers = { Accept: 'application/json', ...extra };
    if (UNSAFE.has(method)) {
      if (!this.csrf) throw new Error(`no CSRF token yet; sign in before ${method} ${path}`);
      headers['X-CSRF-Token'] = this.csrf;
    }
    if (scoped) {
      if (!this.workspace) throw new Error(`no workspace chosen yet; choose one before ${method} ${path}`);
      headers['X-Workspace-ID'] = this.workspace;
    }
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const retrySafe = method === 'GET' || !!idempotencyKey;
    let rateLimited = 0;
    let netFails = 0;
    for (;;) {
      if (this.jar.size) headers.Cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
      let res;
      const gap = this.lastAt + this.minIntervalMs - Date.now();
      if (gap > 0) await this.sleep(gap);
      this.lastAt = Date.now();
      this.stats.requests++;
      try {
        res = await this.fetch(url, { method, headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (e) {
        if (retrySafe && netFails < this.maxNetworkRetries) {
          netFails++;
          this.stats.retries++;
          await this.sleep(500 * 3 ** (netFails - 1));
          continue;
        }
        throw new NetworkError(method, path, e);
      }
      this.keepCookies(res);
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      if (res.status === 429) {
        const wait = retryAfterMs(res.headers.get('retry-after'));
        if (rateLimited < this.max429 && wait <= this.maxWaitMs) {
          rateLimited++;
          this.stats.retries++;
          this.stats.waitedMs += wait;
          await this.sleep(wait);
          continue;
        }
        const e = readErrorBody(res.status, json, text);
        const why = wait > this.maxWaitMs ? `the server asks to wait ${Math.ceil(wait / 1000)} s` : `still busy after ${rateLimited} waits`;
        throw new ApiError({ method, path, status: 429, code: e.code || 'rate_limited', message: `${e.message} (${why}; run again later)`, ref: e.ref, retryAfterMs: wait });
      }
      if (res.status >= 300 && res.status < 400) {
        throw new ApiError({ method, path, status: res.status, code: 'redirect', message: `the server sent a redirect to ${res.headers.get('location') || 'another address'}; give that address instead` });
      }
      if (res.status >= 400) throw new ApiError({ method, path, status: res.status, ...readErrorBody(res.status, json, text) });
      return { status: res.status, json, headers: res.headers, replayed: res.headers.get('idempotent-replayed') === 'true' };
    }
  }

  get(path, opts) {
    return this.request('GET', path, opts);
  }
  post(path, body, opts = {}) {
    return this.request('POST', path, { ...opts, body });
  }
  patch(path, body, opts = {}) {
    return this.request('PATCH', path, { ...opts, body });
  }
  put(path, body, opts = {}) {
    return this.request('PUT', path, { ...opts, body });
  }

  /** Every item of a paged list ({items, next_cursor}), following the cursor. */
  async listAll(path, query = {}, { limit = 200, maxPages = 1000 } = {}) {
    const out = [];
    const seen = new Set();
    let cursor;
    for (let page = 0; page < maxPages; page++) {
      const r = await this.get(path, { query: { ...query, limit, cursor } });
      const items = Array.isArray(r.json?.items) ? r.json.items : [];
      out.push(...items);
      const next = r.json?.next_cursor;
      if (!next) return out;
      if (seen.has(next)) throw new Error(`${path} gave the same next_cursor twice; stopping`);
      seen.add(next);
      cursor = next;
    }
    throw new Error(`${path} has more than ${maxPages} pages; stopping`);
  }

  async fetchCsrf() {
    const r = await this.get('/api/v1/auth/csrf', { workspace: false });
    this.csrf = r.json?.csrf_token || this.jar.get('csrf_token') || '';
    if (!this.csrf) throw new Error('GET /api/v1/auth/csrf gave no CSRF token');
    return this.csrf;
  }

  /**
   * Signs in. method: auto (local when this install skips sign-in for this
   * machine and FOS_EMAIL is unset, else password), local or password.
   * @returns {Promise<{method:string, user:{id:string,email:string,name?:string}}>}
   */
  async signIn({ method = 'auto', env = process.env } = {}) {
    if (!['auto', 'local', 'password'].includes(method)) throw new UsageError(`--sign-in takes auto, local or password, not ${method}`);
    await this.fetchCsrf();
    let local = method === 'local';
    if (method === 'auto') {
      if (env.FOS_EMAIL || env.FOS_PASSWORD) {
        local = false;
      } else {
        const cfg = await this.get('/api/v1/auth/config', { workspace: false });
        local = cfg.json?.sign_in === false;
        if (!local) {
          throw new UsageError(`${this.base} asks for sign-in. Set FOS_EMAIL and FOS_PASSWORD in the environment (and FOS_MFA_CODE if the account uses two-step sign-in).`);
        }
      }
    }
    let user;
    if (local) {
      if (!this.loopback) throw new UsageError('Signing in without a password works only against this machine (127.0.0.1, localhost or ::1).');
      try {
        const r = await this.post('/api/v1/auth/local', undefined, { workspace: false });
        user = r.json?.user;
      } catch (e) {
        if (e instanceof ApiError && e.status === 403) {
          throw new UsageError('This FounderOS asks for sign-in (FOS_SIGN_IN=1, or the request did not look like it came from this machine). Set FOS_EMAIL and FOS_PASSWORD instead.');
        }
        throw e;
      }
    } else {
      const email = env.FOS_EMAIL;
      const password = env.FOS_PASSWORD;
      if (!email || !password) throw new UsageError('Set both FOS_EMAIL and FOS_PASSWORD in the environment to sign in with a password.');
      let r;
      try {
        r = await this.post('/api/v1/auth/sign-in/email', { email, password }, { workspace: false });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) throw new UsageError('Sign-in was refused: the email or password is wrong.');
        throw e;
      }
      if (r.json?.mfa_required) {
        const code = env.FOS_MFA_CODE;
        if (!code) throw new UsageError('This account uses two-step sign-in. Set FOS_MFA_CODE to a current 6-digit code (or a recovery code) and run again.');
        try {
          await this.post('/api/v1/fos/auth/mfa/verify', { challenge: r.json.challenge, code }, { workspace: false });
        } catch (e) {
          if (e instanceof ApiError && (e.status === 400 || e.status === 404)) throw new UsageError(`The two-step code was refused (${e.code || e.status}). Use a fresh code and run again.`);
          throw e;
        }
        user = { email };
      } else {
        user = r.json?.user;
      }
    }
    if (!this.hasSession()) throw new Error('signed in, but no session cookie came back');
    await this.fetchCsrf();
    return { method: local ? 'local' : 'password', user: user || {} };
  }

  /** Chooses the workspace: by id, slug or name, or the only one. */
  async useWorkspace(want) {
    const r = await this.get('/api/v1/workspaces', { workspace: false });
    const list = Array.isArray(r.json?.workspaces) ? r.json.workspaces : [];
    const show = list.map((w) => `${w.name} (slug ${w.slug}, id ${w.id})`).join('; ');
    let ws;
    if (want) {
      const w = String(want).toLowerCase();
      ws = list.find((x) => x.id === want) || list.find((x) => String(x.slug).toLowerCase() === w) || list.find((x) => String(x.name).toLowerCase() === w);
      if (!ws) throw new UsageError(`No workspace matches ${want}. This account has: ${show || 'none'}.`);
    } else if (list.length === 1) {
      ws = list[0];
    } else if (list.length === 0) {
      throw new UsageError('This account has no workspace yet. Open FounderOS once to make one.');
    } else {
      throw new UsageError(`This account has ${list.length} workspaces; pick one with --workspace <id, slug or name>: ${show}.`);
    }
    this.workspace = ws.id;
    return ws;
  }
}
