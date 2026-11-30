/**
 * AUTH-04 — Supabase Auth for players.
 * Only a publishable key reaches this browser module. No signup endpoint is used:
 * an account is created exclusively by the existing AUTH-02 code-redemption Edge Function.
 */
import { SUPABASE_PUBLIC_CONFIG } from './supabase-config.js';
import { resolveSupabasePublicConfig } from './supabase-public-config.js';

export const PLAYER_AUTH_STORAGE_KEY = 'ai-or-human:player-auth:v1';
export const REGISTRATION_RETRY_STORAGE_KEY = 'ai-or-human:registration-attempt:v1';
const CODE_ALPHABET = '[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]';
const CODE_FORMAT = new RegExp('^AOH(?:-' + CODE_ALPHABET + '{8}){4}$');
const UUID_FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const AUTH_MESSAGES = Object.freeze({
  INVALID_CODE: 'Sprawdź kod aktywacyjny.',
  CODE_NOT_AVAILABLE: 'Kod jest nieważny, wykorzystany albo wygasł.',
  PLAYER_NAME_TAKEN: 'Ta nazwa gracza jest już zajęta.',
  INVALID_PLAYER_NAME: 'Nazwa: 1–20 znaków, tylko litery A–Z, cyfry, _ lub -.',
  INVALID_EMAIL: 'Podaj prawidłowy adres e-mail.',
  PASSWORD_REQUIREMENTS: 'Hasło musi mieć co najmniej 12 znaków.',
  INVALID_REQUEST_KEY: 'Odśwież formularz i spróbuj ponownie.',
  TOO_MANY_REQUESTS: 'Za dużo prób. Odczekaj chwilę.',
  REGISTRATION_REVIEW_REQUIRED: 'Rejestracja wymaga sprawdzenia. Nie używaj nowego kodu — skontaktuj się z administratorem.',
  invalid_credentials: 'Nieprawidłowy e-mail lub hasło.',
  over_request_rate_limit: 'Za dużo prób. Odczekaj chwilę.',
  same_password: 'Nowe hasło musi być inne niż dotychczasowe.'
});

export function accountPlayability(profile, nowMs = Date.now()) {
  if (!profile) return 'unregistered';
  if (profile.status !== 'active') return 'blocked';
  if (profile.license_kind === 'lifetime' && profile.license_expires_at === null) return 'active';
  if (profile.license_kind !== 'limited') return 'expired';
  const expires = Date.parse(profile.license_expires_at);
  return Number.isFinite(expires) && expires > nowMs ? 'active' : 'expired';
}

export class PlayerAuthError extends Error {
  constructor(code, message = null, status = null) {
    super(message || AUTH_MESSAGES[code] || 'Nie udało się wykonać operacji. Spróbuj ponownie.');
    this.name = 'PlayerAuthError'; this.code = code; this.status = status;
  }
}

export function normalizeActivationCode(value) {
  if (typeof value !== 'string') throw new PlayerAuthError('INVALID_CODE');
  const compact = value.trim().toUpperCase().replaceAll('-', '');
  if (!/^AOH[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{32}$/.test(compact)) throw new PlayerAuthError('INVALID_CODE');
  const normalized = 'AOH-' + compact.slice(3).match(/.{8}/g).join('-');
  if (!CODE_FORMAT.test(normalized)) throw new PlayerAuthError('INVALID_CODE');
  return normalized;
}

export function validatePlayerEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length < 3 || email.length > 254 || !EMAIL_FORMAT.test(email)) throw new PlayerAuthError('INVALID_EMAIL');
  return email;
}

export function validatePlayerName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,20}$/.test(value)) throw new PlayerAuthError('INVALID_PLAYER_NAME');
  return value;
}

export function validatePlayerPassword(value) {
  if (typeof value !== 'string' || value.length < 12 || value.length > 256) throw new PlayerAuthError('PASSWORD_REQUIREMENTS');
  return value;
}

export function parsePlayerAuthHash(value) {
  const hash = typeof value === 'string' ? value.replace(/^#/, '') : '';
  const params = new URLSearchParams(hash);
  if (params.has('register')) return {kind: 'register', code: params.get('register') || ''};
  if (params.has('error') || params.has('error_code')) return {kind: 'error'};
  if (params.has('access_token') || params.has('refresh_token')) return {kind: 'unsupported'};
  // This release has no email link flow and never accepts Auth bearer tokens
  // from a URL fragment. Legacy recovery/confirmation tokens are invalid here.
  return {kind: 'none'};
}

function normalizeAuthSession(value) {
  if (!value || typeof value.access_token !== 'string' || !value.access_token ||
      typeof value.refresh_token !== 'string' || !value.refresh_token ||
      !value.user || !UUID_FORMAT.test(String(value.user.id || ''))) {
    throw new PlayerAuthError('INVALID_SESSION', 'Nie udało się potwierdzić sesji.');
  }
  const expiresAt = Number(value.expires_at) || (Math.floor(Date.now() / 1000) + Number(value.expires_in || 3600));
  if (!Number.isFinite(expiresAt)) throw new PlayerAuthError('INVALID_SESSION');
  return {
    access_token: value.access_token, refresh_token: value.refresh_token,
    expires_at: expiresAt,
    user: {id: value.user.id, email: typeof value.user.email === 'string' ? value.user.email : ''}
  };
}

async function digestRegistrationIdentity(code, email, name, webCrypto) {
  const bytes = new TextEncoder().encode(`auth04:${code}:${email}:${name}`);
  const digest = await webCrypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export class PlayerAuthService {
  constructor({
    // Window.fetch needs its Window receiver. An extracted function invoked as
    // this.fetchImpl(...) otherwise throws "Illegal invocation" before any HTTP.
    // Keep explicitly injected fetch mocks unchanged for isolated testing.
    config = SUPABASE_PUBLIC_CONFIG, fetchImpl = (...args) => globalThis.fetch(...args),
    storage = globalThis.localStorage, retryStorage = globalThis.sessionStorage,
    webCrypto = globalThis.crypto, now = () => Date.now()
  } = {}) {
    const resolved = resolveSupabasePublicConfig(config);
    if (!resolved.configured) throw new PlayerAuthError('CONFIG', 'Brak konfiguracji połączenia.');
    this.url = resolved.projectUrl;
    this.key = resolved.publishableKey;
    this.fetchImpl = fetchImpl;
    this.storage = storage;
    this.retryStorage = retryStorage;
    this.webCrypto = webCrypto;
    this.now = now;
    this.session = null;
    this.refreshPromise = null;
    try {
      const raw = storage?.getItem(PLAYER_AUTH_STORAGE_KEY);
      if (raw) this.session = normalizeAuthSession(JSON.parse(raw));
    } catch {
      this.session = null;
      try { storage?.removeItem(PLAYER_AUTH_STORAGE_KEY); } catch {}
    }
  }

  headers(accessToken) {
    return {
      apikey: this.key, Accept: 'application/json',
      ...(accessToken ? {Authorization: `Bearer ${accessToken}`} : {})
    };
  }

  // Safe browser-side diagnostics for AUTH05C.4: GET is deliberately rejected
  // by auth02-register before redemption. The first probe is a simple CORS
  // request, the second sends registration's apikey + JSON Content-Type headers
  // so the browser itself must perform the OPTIONS preflight. No POST, body,
  // activation code, email, password, bearer or retry-key is ever involved.
  async diagnoseRegistrationTransport() {
    const endpoint = new URL('/functions/v1/auth02-register', this.url).toString();
    const probe = async (headers) => {
      const controller = new AbortController();
      const started = this.now();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await this.fetchImpl(endpoint, {
          method: 'GET', mode: 'cors', credentials: 'omit', redirect: 'error',
          headers, signal: controller.signal
        });
        return {
          kind: response.status === 405 ? 'OK' : 'HTTP_STATUS',
          status: response.status,
          durationMs: Math.max(0, Math.round(this.now() - started))
        };
      } catch (error) {
        return {
          kind: error?.name === 'AbortError' ? 'TIMEOUT' : 'FETCH_FAILED',
          status: null,
          durationMs: Math.max(0, Math.round(this.now() - started))
        };
      } finally {
        clearTimeout(timer);
      }
    };
    const simple = await probe({Accept: 'application/json'});
    if (simple.kind !== 'OK') return {simple, preflight: null, verdict: 'SIMPLE_FAILED'};
    const preflight = await probe({...this.headers(), 'Content-Type': 'application/json'});
    return {
      simple, preflight,
      verdict: preflight.kind === 'OK' ? 'GET_AND_PREFLIGHT_OK' : 'PREFLIGHT_FAILED'
    };
  }

  async request(path, {method = 'GET', body, accessToken, timeoutMs = 16000} = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(new URL(path, this.url).toString(), {
        method, cache: 'no-store', signal: controller.signal,
        headers: {
          ...this.headers(accessToken),
          ...(body !== undefined ? {'Content-Type': 'application/json'} : {})
        },
        ...(body === undefined ? {} : {body: JSON.stringify(body)})
      });
    } catch (error) {
      throw new PlayerAuthError(error?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK',
        error?.name === 'AbortError'
          ? (path.startsWith('/functions/v1/auth02-register')
            ? 'Serwer nie odpowiedział. Ponów rejestrację z tym samym kodem.'
            : 'Serwer nie odpowiedział. Spróbuj ponownie.')
          : (path.startsWith('/functions/v1/auth02-register')
            ? 'Nie udało się połączyć z rejestracją. Ponów próbę z tym samym kodem.'
            : 'Brak połączenia z serwerem.'));
    } finally {
      clearTimeout(timer);
    }
    const raw = await response.text().catch(() => '');
    let data = {};
    if (raw) {
      try { data = JSON.parse(raw); }
      catch { throw new PlayerAuthError('RESPONSE', 'Serwer zwrócił nieprawidłową odpowiedź.', response.status); }
    }
    if (!response.ok) {
      const code = typeof data?.error_code === 'string' ? data.error_code
        : typeof data?.error === 'string' ? data.error
        : typeof data?.code === 'string' ? data.code : 'REQUEST_FAILED';
      throw new PlayerAuthError(code, null, response.status);
    }
    return data;
  }

  persist(session) {
    const normalized = normalizeAuthSession(session);
    try { this.storage?.setItem(PLAYER_AUTH_STORAGE_KEY, JSON.stringify(normalized)); }
    catch { throw new PlayerAuthError('STORAGE', 'Nie można zapisać sesji w przeglądarce.'); }
    this.session = normalized;
    return normalized;
  }

  clear() {
    this.session = null;
    try { this.storage?.removeItem(PLAYER_AUTH_STORAGE_KEY); } catch {}
  }

  async register({code, email, playerName, password}) {
    const validated = {
      code: normalizeActivationCode(code), email: validatePlayerEmail(email),
      player_name: validatePlayerName(playerName), password: validatePlayerPassword(password)
    };
    if (typeof this.webCrypto?.randomUUID !== 'function' || !this.webCrypto?.subtle) {
      throw new PlayerAuthError('CRYPTO', 'Przeglądarka nie obsługuje bezpiecznej rejestracji.');
    }
    const digest = await digestRegistrationIdentity(validated.code, validated.email, validated.player_name, this.webCrypto);
    let requestKey = null;
    try {
      const pending = JSON.parse(this.retryStorage?.getItem(REGISTRATION_RETRY_STORAGE_KEY) || 'null');
      if (pending?.digest === digest && UUID_FORMAT.test(String(pending?.request_key))) requestKey = pending.request_key;
    } catch {}
    if (!requestKey) requestKey = this.webCrypto.randomUUID();
    // Only a non-redeemable digest and idempotency UUID are stored; no code,
    // e-mail, password or player name goes into browser storage.
    try { this.retryStorage?.setItem(REGISTRATION_RETRY_STORAGE_KEY, JSON.stringify({digest, request_key:requestKey})); }
    catch { throw new PlayerAuthError('STORAGE', 'Nie można bezpiecznie wznowić rejestracji w tej przeglądarce.'); }
    const result = await this.request('/functions/v1/auth02-register', {
      method: 'POST', timeoutMs: 30000,
      body: {...validated, request_key: requestKey}
    });
    if (!['registered_active', 'already_completed'].includes(result?.status)) {
      throw new PlayerAuthError('RESPONSE', 'Rejestracja wymaga sprawdzenia. Skontaktuj się z administratorem.');
    }
    try { this.retryStorage?.removeItem(REGISTRATION_RETRY_STORAGE_KEY); } catch {}
    return result;
  }

  async signIn({email, password}) {
    const payload = await this.request('/auth/v1/token?grant_type=password', {
      method: 'POST', body: {email: validatePlayerEmail(email), password}
    });
    const session = normalizeAuthSession(payload);
    const user = await this.getUser(session);
    if (user.id !== session.user.id) throw new PlayerAuthError('INVALID_SESSION');
    return this.persist({...session, user});
  }

  async getUser(session) {
    const user = await this.request('/auth/v1/user', {accessToken: session.access_token});
    if (!user || !UUID_FORMAT.test(String(user.id || ''))) throw new PlayerAuthError('INVALID_SESSION');
    return {id: user.id, email: typeof user.email === 'string' ? user.email : ''};
  }

  async refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    if (!this.session?.refresh_token) throw new PlayerAuthError('SESSION_MISSING');
    const oldSession = this.session;
    this.refreshPromise = (async () => {
      try {
        const result = await this.request('/auth/v1/token?grant_type=refresh_token', {
          method: 'POST', body: {refresh_token: oldSession.refresh_token}
        });
        return this.persist(normalizeAuthSession(result));
      } catch (error) {
        if (error?.status === 400 || error?.status === 401 || error?.status === 403) this.clear();
        throw error;
      }
    })().finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  async accessToken() {
    if (!this.session) throw new PlayerAuthError('LOGIN_REQUIRED', 'Zaloguj się, aby zagrać.', 401);
    if (this.session.expires_at <= Math.floor(this.now() / 1000) + 120) await this.refresh();
    return this.session.access_token;
  }

  async game(action, payload = {}) {
    return this.request('/functions/v1/auth05-game', {
      method:'POST', accessToken:await this.accessToken(),
      body:{action,...payload}, timeoutMs:30000
    });
  }

  async currentAccount() {
    if (!this.session) return null;
    let session = this.session;
    if (session.expires_at <= Math.floor(this.now() / 1000) + 120) session = await this.refresh();
    let user;
    try { user = await this.getUser(session); }
    catch (error) {
      if (error.status !== 401) throw error;
      session = await this.refresh();
      user = await this.getUser(session);
    }
    if (user.id !== session.user.id) { this.clear(); throw new PlayerAuthError('INVALID_SESSION'); }
    const rows = await this.request(`/rest/v1/player_accounts?select=player_name,status,license_kind,license_days,license_activated_at,license_expires_at&user_id=eq.${encodeURIComponent(user.id)}&limit=1`, {
      accessToken: session.access_token
    });
    if (!Array.isArray(rows)) throw new PlayerAuthError('RESPONSE');
    return {user, profile: rows[0] || null};
  }

  async signOut() {
    const old = this.session;
    this.clear();
    if (!old) return;
    try { await this.request('/auth/v1/logout?scope=local', {method:'POST', accessToken: old.access_token}); }
    catch { /* The browser has signed out locally even if the network was lost. */ }
  }

}
