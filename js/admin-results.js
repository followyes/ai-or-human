/** AUTH05D: Admin result access through verified Auth/Edge, never legacy REST. */
import { resolveSupabasePublicConfig } from "./supabase-public-config.js";
import { SUPABASE_PUBLIC_CONFIG } from "./supabase-config.js";

export const RESULTS_PAGE_SIZE = 25;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MODES = new Set(["", "classic", "speed-run"]);
const DIFFICULTIES = new Set(["", "easy", "medium", "hard"]);
const SORTS = new Set(["newest", "oldest", "best", "most"]);

export class AdminResultsError extends Error {
  constructor(code, message, status = null) {
    super(message);
    this.name = "AdminResultsError";
    this.code = code;
    this.status = status;
  }
}

export function dateInputRange(start, end) {
  const parseLocal = (dateText, nextDay = false) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText || "")) return null;
    const [y, m, d] = dateText.split("-").map(Number);
    const date = new Date(y, m - 1, d);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
    if (nextDay) date.setDate(date.getDate() + 1);
    return date.toISOString();
  };
  return { fromInstant: parseLocal(start), untilInstant: parseLocal(end, true) };
}

export function normalizeResultFilters(filters = {}) {
  const search = String(filters.search ?? "").trim();
  const mode = filters.mode || "";
  const difficulty = filters.difficulty || "";
  const sort = filters.sort || "newest";
  if (search.length > 80 || !MODES.has(mode) || !DIFFICULTIES.has(difficulty) ||
      !SORTS.has(sort) || (difficulty && mode !== "speed-run")) {
    throw new AdminResultsError("VALIDATION", "Nieprawidłowe filtry wyników.");
  }
  const from = filters.fromInstant || null;
  const until = filters.untilInstant || null;
  if ((from && !Number.isFinite(Date.parse(from))) ||
      (until && !Number.isFinite(Date.parse(until))) ||
      (from && until && Date.parse(from) >= Date.parse(until))) {
    throw new AdminResultsError("VALIDATION", "Nieprawidłowy zakres dat.");
  }
  return { search, mode, difficulty, from, until, sort };
}

function assertUuid(value) {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new AdminResultsError("ID", "Nieprawidłowy identyfikator rozgrywki.");
  }
  return value;
}

async function requestGameAdmin(action, payload, {
  session, config = SUPABASE_PUBLIC_CONFIG, fetchImpl
} = {}) {
  if (!session?.access_token) throw new AdminResultsError("SESSION", "Zaloguj się ponownie.", 401);
  const resolved = resolveSupabasePublicConfig(config);
  if (!resolved.configured) throw new AdminResultsError("CONFIG", "Brak konfiguracji Supabase.");
  // The native Window.fetch needs the Window receiver; do not capture it
  // unbound as an instance method (AUTH05C.5 regression).
  const transport = fetchImpl ?? ((...args) => globalThis.fetch(...args));
  if (typeof transport !== "function") throw new AdminResultsError("NETWORK", "Brak dostępu do sieci.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let response;
  try {
    response = await transport(`${resolved.projectUrl}/functions/v1/auth05-game`, {
      method: "POST",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        apikey: resolved.publishableKey,
        Authorization: `Bearer ${session.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ action, ...payload })
    });
  } catch (error) {
    const timeoutError = error?.name === "AbortError";
    throw new AdminResultsError(timeoutError ? "TIMEOUT" : "NETWORK",
      timeoutError ? "Serwer wyników nie odpowiedział na czas." : "Nie udało się połączyć z serwerem wyników.");
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    const authFailure = response.status === 401 || response.status === 403;
    throw new AdminResultsError(authFailure ? "SESSION" : "SERVER",
      authFailure ? "Sesja wygasła lub brak dostępu do wyników."
        : `Operacja na wynikach nie powiodła się (HTTP ${response.status}).`, response.status);
  }
  try { return await response.json(); }
  catch { throw new AdminResultsError("RESPONSE", "Nieprawidłowa odpowiedź serwera wyników."); }
}

export async function listAdminResults({ session, filters = {}, page = 0, ...options } = {}) {
  const p = Math.floor(Number(page));
  if (!Number.isInteger(p) || p < 0 || p * RESULTS_PAGE_SIZE > 100000) {
    throw new AdminResultsError("VALIDATION", "Nieprawidłowa strona wyników.");
  }
  const result = await requestGameAdmin("admin_results", {
    limit: RESULTS_PAGE_SIZE, offset: p * RESULTS_PAGE_SIZE,
    filters: normalizeResultFilters(filters)
  }, { session, ...options });
  if (!result || !Array.isArray(result.items) ||
      !Number.isSafeInteger(Number(result.total)) || Number(result.total) < 0 ||
      result.items.length > RESULTS_PAGE_SIZE ||
      !result.items.every(row => UUID.test(row?.game_id || "") &&
        UUID.test(row?.user_id || "") && typeof row?.player_name === "string")) {
    throw new AdminResultsError("RESPONSE", "Serwer nie potwierdził listy wyników kont.");
  }
  const total = Number(result.total);
  return { rows: result.items, page: p, total, hasNext: p * RESULTS_PAGE_SIZE + result.items.length < total };
}

export async function deleteAdminResult(gameId, { session, ...options } = {}) {
  const result = await requestGameAdmin("admin_delete_result", {
    game_id: assertUuid(gameId)
  }, { session, ...options });
  if (!Number.isSafeInteger(result?.deleted) || result.deleted !== 1) {
    throw new AdminResultsError("RESPONSE", "Serwer nie potwierdził usunięcia wyniku.");
  }
  return result.deleted;
}

export async function clearAdminResults({ session, ...options } = {}) {
  const result = await requestGameAdmin("admin_clear_results", {}, { session, ...options });
  if (!Number.isSafeInteger(result?.deleted) || result.deleted < 0) {
    throw new AdminResultsError("RESPONSE", "Serwer nie potwierdził wyczyszczenia historii.");
  }
  return result.deleted;
}
