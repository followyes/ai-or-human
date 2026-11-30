import { resolveSupabasePublicConfig } from "./supabase-public-config.js";
import { SUPABASE_PUBLIC_CONFIG } from "./supabase-config.js";

export const GAME_IMAGES_BUCKET = "game-images";
export const CONTENT_REQUEST_TIMEOUT_MS = 20000;
export const INVENTORY_PAGE_SIZE = 250;
export const INVENTORY_MAX_PAGES = 1000;
const ADMIN_PREVIEW_URL_TTL_SECONDS = 3600;
const SIGNED_URL_BATCH_SIZE = 100;
const MAX_PLAYABLE_AVIF_BYTES = 16 * 1024 * 1024;

export class AdminContentError extends Error {
  constructor(code, message, { status = null, details = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "AdminContentError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function resolveConfig(config) {
  const resolved = resolveSupabasePublicConfig(config);
  if (!resolved.configured) {
    throw new AdminContentError(
      "CONTENT_CONFIG_MISSING",
      "Brak konfiguracji Supabase dla panelu contentu."
    );
  }
  return resolved;
}

function requireSession(session) {
  if (!session?.access_token) {
    throw new AdminContentError(
      "CONTENT_SESSION_MISSING",
      "Brak aktywnej sesji administratora.",
      { status: 401 }
    );
  }
}

function requireContentClass(contentClass) {
  if (contentClass !== "ai" && contentClass !== "human") {
    throw new AdminContentError(
      "CONTENT_CLASS_INVALID",
      "Wybierz kategorię AI albo HUMAN."
    );
  }
}

function authHeaders(publishableKey, accessToken, extra = {}) {
  return {
    Accept: "application/json",
    apikey: publishableKey,
    Authorization: `Bearer ${accessToken}`,
    ...extra
  };
}

async function request(url, {
  fetchImpl = globalThis.fetch,
  method = "GET",
  headers = {},
  body = undefined,
  expectJson = true,
  timeoutMs = CONTENT_REQUEST_TIMEOUT_MS
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new AdminContentError(
      "CONTENT_FETCH_UNAVAILABLE",
      "Przeglądarka nie udostępnia funkcji fetch()."
    );
  }

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;

  let response;
  try {
    response = await fetchImpl(url, {
      method,
      cache: "no-store",
      headers,
      body,
      ...(controller ? { signal: controller.signal } : {})
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new AdminContentError(
        "CONTENT_REQUEST_TIMEOUT",
        "Supabase nie odpowiedział w wymaganym czasie.",
        { cause: error }
      );
    }

    throw new AdminContentError(
      "CONTENT_NETWORK_FAILED",
      "Nie udało się połączyć z Supabase.",
      { cause: error }
    );
  } finally {
    if (timer) clearTimeout(timer);
  }

  let payload = null;
  if (expectJson) {
    try {
      payload = await response.json();
    } catch (error) {
      if (response.ok && response.status === 204) return null;
      throw new AdminContentError(
        "CONTENT_RESPONSE_INVALID",
        "Supabase zwrócił nieprawidłową odpowiedź.",
        { status: response.status, cause: error }
      );
    }
  }

  if (!response.ok) {
    const code =
      (typeof payload?.code === "string" && payload.code) ||
      (typeof payload?.error === "string" && payload.error) ||
      "CONTENT_HTTP_ERROR";

    const message =
      (typeof payload?.message === "string" && payload.message) ||
      (typeof payload?.error_description === "string" && payload.error_description) ||
      "Supabase odrzucił operację na contencie.";

    throw new AdminContentError(code, message, {
      status: response.status,
      details: payload
    });
  }

  return payload;
}

function buildRestUrl(projectUrl, table) {
  return new URL(`/rest/v1/${table}`, `${projectUrl}/`);
}


function normalizeStorageUsagePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new AdminContentError(
      "STORAGE_USAGE_RESPONSE_INVALID",
      "Supabase zwrócił nieprawidłowe dane wykorzystania Storage."
    );
  }

  const usedBytes = Number(payload.used_bytes);
  const quotaBytes = Number(payload.quota_bytes);
  const remainingBytes = Number(payload.remaining_bytes);
  const usagePercent = Number(payload.usage_percent);

  if (
    !Number.isFinite(usedBytes) ||
    !Number.isFinite(quotaBytes) ||
    !Number.isFinite(remainingBytes) ||
    !Number.isFinite(usagePercent) ||
    usedBytes < 0 ||
    quotaBytes <= 0 ||
    remainingBytes < 0 ||
    usagePercent < 0
  ) {
    throw new AdminContentError(
      "STORAGE_USAGE_RESPONSE_INVALID",
      "Supabase zwrócił nieprawidłowe dane wykorzystania Storage."
    );
  }

  return Object.freeze({
    usedBytes: Math.round(usedBytes),
    quotaBytes: Math.round(quotaBytes),
    remainingBytes: Math.round(remainingBytes),
    usagePercent
  });
}

function encodeStoragePath(path) {
  return path
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function requireImageId(id) {
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
  ) {
    throw new AdminContentError("IMAGE_ID_INVALID", "Nieprawidłowy identyfikator obrazu.");
  }
}

function duplicateMessage(existing, requestedClass, kind) {
  const existingClass = existing?.content_class?.toUpperCase?.() || "INNEJ KATEGORII";
  const requested = requestedClass?.toUpperCase?.() || "WYBRANEJ KATEGORII";
  const filename = existing?.original_filename ? ` (${existing.original_filename})` : "";

  if (existing?.content_class === requestedClass) {
    return kind === "avif"
      ? `Taki sam wynik AVIF już istnieje w kategorii ${existingClass}${filename}.`
      : `Ten obraz już istnieje w kategorii ${existingClass}${filename}.`;
  }

  return `Ten sam obraz jest już przypisany do ${existingClass}${filename}. Usuń go z ${existingClass}, jeśli chcesz dodać go jako ${requested}.`;
}

function normalizeInventoryRow(row, signedUrls) {
  if (
    !row ||
    typeof row.id !== "string" ||
    (row.content_class !== "ai" && row.content_class !== "human") ||
    typeof row.storage_bucket !== "string" ||
    typeof row.storage_path !== "string"
  ) {
    throw new AdminContentError(
      "INVENTORY_ROW_INVALID",
      "Supabase zwrócił nieprawidłowy rekord biblioteki."
    );
  }

  const thumbnailPath = typeof row.thumbnail_path === "string" && row.thumbnail_path.trim()
    ? row.thumbnail_path
    : null;

  return Object.freeze({
    ...row,
    thumbnail_path: thumbnailPath,
    signed_url: signedUrls.get(row.storage_path) || null,
    thumbnail_signed_url: thumbnailPath
      ? signedUrls.get(thumbnailPath) || null
      : null
  });
}

async function signAdminInventoryPaths(rows,{session,resolved,fetchImpl}) {
  const requiredPaths=new Set(rows.map(row=>row.storage_path));
  const paths=[...new Set(rows.flatMap(row=>[row.storage_path,row.thumbnail_path]
    .filter(path=>typeof path==='string' && path.length>0)))];
  const signedUrls=new Map();
  for(let offset=0;offset<paths.length;offset+=SIGNED_URL_BATCH_SIZE) {
    const batch=paths.slice(offset,offset+SIGNED_URL_BATCH_SIZE);
    const url=new URL(`/storage/v1/object/sign/${GAME_IMAGES_BUCKET}`,`${resolved.projectUrl}/`);
    const response=await request(url,{
      fetchImpl,method:'POST',
      headers:authHeaders(resolved.publishableKey,session.access_token,{'Content-Type':'application/json'}),
      body:JSON.stringify({paths:batch,expiresIn:ADMIN_PREVIEW_URL_TTL_SECONDS})
    });
    if(!Array.isArray(response) || response.length!==batch.length) {
      throw new AdminContentError('PRIVATE_URL_RESPONSE_INVALID',
        'Nie udało się potwierdzić prywatnych miniatur biblioteki.');
    }
    for(let i=0;i<batch.length;i++) {
      const item=response[i];
      const path=typeof item?.path==='string'?item.path:batch[i];
      const signed=typeof item?.signedURL==='string'?item.signedURL:item?.signedUrl;
      if(!batch.includes(path)) {
        throw new AdminContentError('PRIVATE_URL_MISSING',
          'Supabase nie udostępnił prywatnej miniatury dla administratora.');
      }
      // The thumbnail is optional; a missing/old preview falls back to the
      // original signed AVIF without hiding the whole Admin inventory.
      if(typeof signed!=='string' || !signed) {
        if(!requiredPaths.has(path)) continue;
        throw new AdminContentError('PRIVATE_URL_MISSING',
          'Supabase nie udostępnił oryginalnego obrazu administratorowi.');
      }
      const full=signed.startsWith('https://')?signed:
        `/storage/v1${signed.startsWith('/storage/v1/')
          ? signed.slice('/storage/v1'.length)
          : signed.startsWith('/')?signed:`/${signed}`}`;
      const target=new URL(full,`${resolved.projectUrl}/`);
      if(target.origin!==new URL(resolved.projectUrl).origin ||
         !target.pathname.startsWith(`/storage/v1/object/sign/${GAME_IMAGES_BUCKET}/`) ||
         !target.searchParams.has('token')) {
        throw new AdminContentError('PRIVATE_URL_INVALID',
          'Supabase zwrócił nieprawidłowy prywatny adres obrazu.');
      }
      signedUrls.set(path,target.href);
    }
  }
  return signedUrls;
}

export function createStoragePath(contentClass, {
  uuid = globalThis.crypto?.randomUUID?.()
} = {}) {
  requireContentClass(contentClass);

  if (!uuid || typeof uuid !== "string") {
    throw new AdminContentError(
      "UUID_UNAVAILABLE",
      "Przeglądarka nie potrafi utworzyć bezpiecznej nazwy pliku."
    );
  }

  return `${contentClass}/${uuid}.avif`;
}

export function createThumbnailStoragePath(storagePath) {
  if (typeof storagePath !== "string") {
    throw new AdminContentError(
      "THUMBNAIL_PATH_SOURCE_INVALID",
      "Nieprawidłowa ścieżka obrazu źródłowego."
    );
  }

  const match = storagePath.match(/^(ai|human)\/(.+\.avif)$/i);
  if (!match || match[2].startsWith("_previews/")) {
    throw new AdminContentError(
      "THUMBNAIL_PATH_SOURCE_INVALID",
      "Nieprawidłowa ścieżka obrazu źródłowego."
    );
  }

  return `${match[1].toLowerCase()}/_previews/v1/${match[2]}`;
}

export async function findImageByHash({
  session,
  field,
  hash,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);

  if (field !== "source_sha256" && field !== "avif_sha256") {
    throw new AdminContentError("HASH_FIELD_INVALID", "Nieprawidłowe pole hash.");
  }

  if (!/^[0-9a-f]{64}$/.test(hash || "")) {
    throw new AdminContentError("HASH_INVALID", "Nieprawidłowy SHA-256.");
  }

  const resolved = resolveConfig(config);
  const url = buildRestUrl(resolved.projectUrl, "game_images");
  url.searchParams.set(
    "select",
    "id,content_class,original_filename,source_sha256,avif_sha256,storage_path,is_active"
  );
  url.searchParams.set(field, `eq.${hash}`);
  url.searchParams.set("limit", "1");

  const rows = await request(url, {
    fetchImpl,
    headers: authHeaders(resolved.publishableKey, session.access_token)
  });

  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

export async function assertImageHashAvailable({
  session,
  field,
  hash,
  requestedClass,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireContentClass(requestedClass);

  const existing = await findImageByHash({
    session,
    field,
    hash,
    config,
    fetchImpl
  });

  if (!existing) return true;

  const kind = field === "avif_sha256" ? "avif" : "source";
  throw new AdminContentError(
    kind === "avif" ? "AVIF_DUPLICATE" : "SOURCE_DUPLICATE",
    duplicateMessage(existing, requestedClass, kind),
    { details: existing }
  );
}

export async function getAdminStorageUsage({
  session,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);

  const resolved = resolveConfig(config);
  const url = buildRestUrl(resolved.projectUrl, "rpc/get_admin_storage_usage");

  const payload = await request(url, {
    fetchImpl,
    method: "POST",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      "Content-Type": "application/json"
    }),
    body: "{}"
  });

  return normalizeStorageUsagePayload(payload);
}

export async function listGameImages({
  session,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch,
  pageSize = INVENTORY_PAGE_SIZE,
  maxPages = INVENTORY_MAX_PAGES
} = {}) {
  requireSession(session);

  const resolved = resolveConfig(config);
  const normalizedPageSize = Math.max(1, Math.floor(Number(pageSize) || INVENTORY_PAGE_SIZE));
  const normalizedMaxPages = Math.max(1, Math.floor(Number(maxPages) || INVENTORY_MAX_PAGES));
  const rows = [];
  let offset = 0;

  for (let page = 0; page < normalizedMaxPages; page += 1) {
    const url = buildRestUrl(resolved.projectUrl, "game_images");
    url.searchParams.set(
      "select",
      "id,content_class,storage_bucket,storage_path,thumbnail_path,original_filename,source_sha256,avif_sha256,width,height,file_size_bytes,is_active,created_at,updated_at"
    );
    url.searchParams.set("order", "created_at.desc,id.desc");
    url.searchParams.set("limit", String(normalizedPageSize));
    url.searchParams.set("offset", String(offset));

    const batch = await request(url, {
      fetchImpl,
      headers: authHeaders(resolved.publishableKey, session.access_token)
    });

    if (!Array.isArray(batch)) {
      throw new AdminContentError(
        "INVENTORY_RESPONSE_INVALID",
        "Supabase zwrócił nieprawidłową listę contentu."
      );
    }

    if (!batch.length) {
      const signedUrls=await signAdminInventoryPaths(rows,{session,resolved,fetchImpl});
      return Object.freeze(rows.map((row) => normalizeInventoryRow(row,signedUrls)));
    }

    rows.push(...batch);
    offset += batch.length;
  }

  throw new AdminContentError(
    "INVENTORY_PAGE_LIMIT",
    "Biblioteka przekroczyła bezpieczny limit paginacji panelu."
  );
}

async function updateGameImageActivity({
  session,
  imageId,
  isActive,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);
  requireImageId(imageId);

  const resolved = resolveConfig(config);
  const url = buildRestUrl(resolved.projectUrl, "game_images");
  url.searchParams.set("id", `eq.${imageId}`);

  const rows = await request(url, {
    fetchImpl,
    method: "PATCH",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      "Content-Type": "application/json",
      Prefer: "return=representation"
    }),
    body: JSON.stringify({ is_active: Boolean(isActive) })
  });

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new AdminContentError(
      "ACTIVITY_UPDATE_NOT_CONFIRMED",
      "Supabase nie potwierdził zmiany statusu obrazu."
    );
  }

  return rows[0];
}

async function deleteGameImageMetadata({
  session,
  imageId,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);
  requireImageId(imageId);

  const resolved = resolveConfig(config);
  const url = buildRestUrl(resolved.projectUrl, "game_images");
  url.searchParams.set("id", `eq.${imageId}`);

  const rows = await request(url, {
    fetchImpl,
    method: "DELETE",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      Prefer: "return=representation"
    })
  });

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new AdminContentError(
      "METADATA_DELETE_NOT_CONFIRMED",
      "Supabase nie potwierdził usunięcia rekordu metadata."
    );
  }

  return rows[0];
}

export async function deleteGameImage({
  session,
  image,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);

  if (!image || typeof image.id !== "string" || typeof image.storage_path !== "string" || !image.storage_path) {
    throw new AdminContentError(
      "DELETE_IMAGE_INVALID",
      "Brak kompletnego rekordu obrazu do usunięcia."
    );
  }

  requireImageId(image.id);

  const thumbnailPath = typeof image.thumbnail_path === "string" && image.thumbnail_path.trim()
    ? image.thumbnail_path
    : null;
  const wasActive = image.is_active === true;
  let deactivated = false;

  if (wasActive) {
    await updateGameImageActivity({
      session,
      imageId: image.id,
      isActive: false,
      config,
      fetchImpl
    });
    deactivated = true;
  }

  const restoreActivityAfterStorageFailure = async (storageError, stage) => {
    if (deactivated) {
      try {
        await updateGameImageActivity({
          session,
          imageId: image.id,
          isActive: true,
          config,
          fetchImpl
        });
      } catch (restoreError) {
        throw new AdminContentError(
          "DELETE_STORAGE_FAILED_RESTORE_FAILED",
          "Nie udało się usunąć pliku ze Storage ani przywrócić jego aktywnego statusu.",
          {
            details: { storageError, restoreError, imageId: image.id, stage },
            cause: storageError
          }
        );
      }
    }

    throw storageError;
  };

  if (thumbnailPath) {
    try {
      await removeStorageObject({
        session,
        storagePath: thumbnailPath,
        config,
        fetchImpl
      });
    } catch (storageError) {
      return restoreActivityAfterStorageFailure(storageError, "thumbnail");
    }
  }

  try {
    await removeStorageObject({
      session,
      storagePath: image.storage_path,
      config,
      fetchImpl
    });
  } catch (storageError) {
    return restoreActivityAfterStorageFailure(storageError, "original");
  }

  try {
    const deleted = await deleteGameImageMetadata({
      session,
      imageId: image.id,
      config,
      fetchImpl
    });

    return Object.freeze({
      id: image.id,
      storagePath: image.storage_path,
      thumbnailPath,
      deleted
    });
  } catch (metadataError) {
    throw new AdminContentError(
      "DELETE_METADATA_FAILED_AFTER_STORAGE",
      "Pliki zostały usunięte ze Storage, ale rekord metadata pozostał nieaktywny. Odśwież bibliotekę i spróbuj usunąć rekord ponownie.",
      {
        details: {
          imageId: image.id,
          storagePath: image.storage_path,
          thumbnailPath,
          metadataError
        },
        cause: metadataError
      }
    );
  }
}

export async function uploadAvifObject({
  session,
  storagePath,
  avifBlob,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);

  if (!(avifBlob instanceof Blob) || avifBlob.type !== "image/avif" || avifBlob.size <= 0) {
    throw new AdminContentError(
      "AVIF_BLOB_INVALID",
      "Do Storage można wysłać wyłącznie prawidłowy AVIF."
    );
  }

  const resolved = resolveConfig(config);
  const encodedPath = encodeStoragePath(storagePath);
  const url = new URL(
    `/storage/v1/object/${GAME_IMAGES_BUCKET}/${encodedPath}`,
    `${resolved.projectUrl}/`
  );

  return request(url, {
    fetchImpl,
    method: "POST",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      "Content-Type": "image/avif",
      "Cache-Control": "max-age=31536000"
    }),
    body: avifBlob
  });
}

export async function insertGameImageMetadata({
  session,
  contentClass,
  storagePath,
  thumbnailPath,
  originalFilename,
  sourceSha256,
  avifSha256,
  width,
  height,
  fileSizeBytes,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);
  requireContentClass(contentClass);

  const resolved = resolveConfig(config);
  const url = buildRestUrl(resolved.projectUrl, "game_images");

  const payload = {
    content_class: contentClass,
    storage_bucket: GAME_IMAGES_BUCKET,
    storage_path: storagePath,
    thumbnail_path: thumbnailPath,
    original_filename: originalFilename,
    source_sha256: sourceSha256,
    avif_sha256: avifSha256,
    width,
    height,
    file_size_bytes: fileSizeBytes
  };

  const rows = await request(url, {
    fetchImpl,
    method: "POST",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      "Content-Type": "application/json",
      Prefer: "return=representation"
    }),
    body: JSON.stringify(payload)
  });

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new AdminContentError(
      "METADATA_INSERT_INVALID",
      "Supabase nie potwierdził zapisu metadata obrazu."
    );
  }

  return rows[0];
}

export async function copyStorageObject({
  session,
  sourcePath,
  destinationPath,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);

  if (typeof sourcePath !== "string" || !sourcePath || typeof destinationPath !== "string" || !destinationPath) {
    throw new AdminContentError("STORAGE_COPY_PATH_INVALID", "Nieprawidłowa ścieżka kopiowania Storage.");
  }
  if (sourcePath === destinationPath) {
    throw new AdminContentError("STORAGE_COPY_SAME_PATH", "Źródło i cel kopiowania Storage są identyczne.");
  }

  const resolved = resolveConfig(config);
  const url = new URL("/storage/v1/object/copy", `${resolved.projectUrl}/`);

  return request(url, {
    fetchImpl,
    method: "POST",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      "Content-Type": "application/json"
    }),
    body: JSON.stringify({
      bucketId: GAME_IMAGES_BUCKET,
      sourceKey: sourcePath,
      destinationKey: destinationPath,
      copyMetadata: true
    })
  });
}

export async function updateGameImageMoveMetadata({
  session,
  image,
  targetClass,
  targetStoragePath,
  targetThumbnailPath,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);
  requireContentClass(targetClass);

  if (!image || typeof image.id !== "string") {
    throw new AdminContentError("MOVE_METADATA_IMAGE_INVALID", "Brak rekordu obrazu do aktualizacji.");
  }
  requireImageId(image.id);

  if (typeof image.content_class !== "string" || typeof image.storage_path !== "string") {
    throw new AdminContentError("MOVE_METADATA_SOURCE_INVALID", "Brak aktualnej kategorii lub ścieżki obrazu.");
  }
  if (typeof targetStoragePath !== "string" || !targetStoragePath) {
    throw new AdminContentError("MOVE_METADATA_TARGET_INVALID", "Brak docelowej ścieżki obrazu.");
  }

  const resolved = resolveConfig(config);
  const url = buildRestUrl(resolved.projectUrl, "game_images");
  url.searchParams.set("id", `eq.${image.id}`);
  url.searchParams.set("content_class", `eq.${image.content_class}`);
  url.searchParams.set("storage_path", `eq.${image.storage_path}`);

  const sourceThumbnail = typeof image.thumbnail_path === "string" && image.thumbnail_path.trim()
    ? image.thumbnail_path
    : null;
  url.searchParams.set("thumbnail_path", sourceThumbnail ? `eq.${sourceThumbnail}` : "is.null");

  const rows = await request(url, {
    fetchImpl,
    method: "PATCH",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      "Content-Type": "application/json",
      Prefer: "return=representation"
    }),
    body: JSON.stringify({
      content_class: targetClass,
      storage_path: targetStoragePath,
      thumbnail_path: targetThumbnailPath
    })
  });

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new AdminContentError(
      "MOVE_METADATA_STALE",
      "Rekord obrazu zmienił się w innym miejscu. Odśwież bibliotekę i spróbuj ponownie."
    );
  }

  return rows[0];
}

export async function removeStorageObject({
  session,
  storagePath,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch
} = {}) {
  requireSession(session);

  const resolved = resolveConfig(config);
  const url = new URL(
    `/storage/v1/object/${GAME_IMAGES_BUCKET}`,
    `${resolved.projectUrl}/`
  );

  return request(url, {
    fetchImpl,
    method: "DELETE",
    headers: authHeaders(resolved.publishableKey, session.access_token, {
      "Content-Type": "application/json"
    }),
    body: JSON.stringify({ prefixes: [storagePath] })
  });
}

export async function registerPreparedImage({
  session,
  contentClass,
  prepared,
  inventoryPreview,
  sourceHashPreflightDone = false,
  config = SUPABASE_PUBLIC_CONFIG,
  fetchImpl = globalThis.fetch,
  storagePathFactory = createStoragePath
} = {}) {
  requireSession(session);
  requireContentClass(contentClass);

  if (!prepared?.source?.sha256 || !prepared?.output?.sha256 || !prepared?.output?.blob) {
    throw new AdminContentError(
      "PREPARED_IMAGE_INVALID",
      "Brak kompletnego wyniku konwersji AVIF."
    );
  }

  if(prepared.output.blob.size>MAX_PLAYABLE_AVIF_BYTES) {
    throw new AdminContentError('AVIF_TOO_LARGE_FOR_GAME',
      'Obraz AVIF jest za duży do bezpiecznego wyświetlenia w grze (maks. 16 MiB).');
  }

  if (!(inventoryPreview?.blob instanceof Blob) || inventoryPreview.blob.type !== "image/avif" || inventoryPreview.blob.size <= 0) {
    throw new AdminContentError(
      "PREPARED_PREVIEW_INVALID",
      "Brak prawidłowego obrazu do wyświetlenia w bibliotece."
    );
  }

  if (!sourceHashPreflightDone) {
    await assertImageHashAvailable({
      session,
      field: "source_sha256",
      hash: prepared.source.sha256,
      requestedClass: contentClass,
      config,
      fetchImpl
    });
  }

  await assertImageHashAvailable({
    session,
    field: "avif_sha256",
    hash: prepared.output.sha256,
    requestedClass: contentClass,
    config,
    fetchImpl
  });

  const storagePath = storagePathFactory(contentClass);
  const thumbnailPath = createThumbnailStoragePath(storagePath);
  let originalUploaded = false;
  let thumbnailUploaded = false;

  try {
    await uploadAvifObject({
      session,
      storagePath,
      avifBlob: prepared.output.blob,
      config,
      fetchImpl
    });
    originalUploaded = true;

    await uploadAvifObject({
      session,
      storagePath: thumbnailPath,
      avifBlob: inventoryPreview.blob,
      config,
      fetchImpl
    });
    thumbnailUploaded = true;

    const row = await insertGameImageMetadata({
      session,
      contentClass,
      storagePath,
      thumbnailPath,
      originalFilename: prepared.source.filename,
      sourceSha256: prepared.source.sha256,
      avifSha256: prepared.output.sha256,
      width: prepared.output.width,
      height: prepared.output.height,
      fileSizeBytes: prepared.output.size,
      config,
      fetchImpl
    });

    return Object.freeze({ storagePath, thumbnailPath, row });
  } catch (error) {
    const cleanupFailures = [];
    const cleanupPaths = [
      ...(thumbnailUploaded ? [thumbnailPath] : []),
      ...(originalUploaded ? [storagePath] : [])
    ];

    for (const cleanupPath of cleanupPaths) {
      try {
        await removeStorageObject({
          session,
          storagePath: cleanupPath,
          config,
          fetchImpl
        });
      } catch (cleanupError) {
        cleanupFailures.push({ storagePath: cleanupPath, error: cleanupError });
      }
    }

    if (cleanupFailures.length) {
      throw new AdminContentError(
        "UPLOAD_FAILED_CLEANUP_FAILED",
        "Upload nie został ukończony, a automatyczne sprzątanie Storage nie powiodło się w całości.",
        {
          status: error instanceof AdminContentError ? error.status : null,
          details: { storagePath, thumbnailPath, originalError: error, cleanupFailures },
          cause: error
        }
      );
    }

    throw error;
  }
}
