/**
 * NutriTrack – Lightweight Zero-Dependency Supabase REST Client (Server-Side)
 *
 * Mendukung env var standar Supabase maupun Vercel Marketplace Supabase Integration:
 *   - SUPABASE_URL (atau NEXT_PUBLIC_SUPABASE_URL)
 *   - SUPABASE_ANON_KEY (atau NEXT_PUBLIC_SUPABASE_ANON_KEY / SUPABASE_PUBLISHABLE_KEY)
 *   - SUPABASE_SERVICE_ROLE_KEY (atau SUPABASE_SECRET_KEY)
 */

export const STORAGE_BUCKET = 'nutritrack-images';

export function getSupabaseConfig() {
  const url = String(
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  ).trim().replace(/\/+$/, '');

  const anonKey = String(
    process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    ''
  ).trim();

  const serviceKey = String(
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();

  return {
    url,
    anonKey,
    serviceKey,
    hasDb: Boolean(url && serviceKey),
    hasAuth: Boolean(url && (anonKey || serviceKey)),
    configured: Boolean(url && serviceKey && (anonKey || serviceKey)),
  };
}

export async function supabaseFetch(path, {
  method = 'GET',
  body = undefined,
  headers = {},
  useServiceRole = true,
  bearerToken = '',
  timeoutMs = 10000,
  rawBody = false,
} = {}) {
  const cfg = getSupabaseConfig();
  if (!cfg.url) {
    throw new Error('SUPABASE_NOT_CONFIGURED');
  }

  const apiKey = useServiceRole
    ? (cfg.serviceKey || cfg.anonKey)
    : (cfg.anonKey || cfg.serviceKey);

  if (!apiKey) {
    throw new Error('SUPABASE_KEY_MISSING');
  }

  const isOpaqueSbKey = apiKey.startsWith('sb_secret_') || apiKey.startsWith('sb_publishable_');
  const finalHeaders = {
    apikey: apiKey,
    ...headers,
  };
  // Untuk user JWT selalu kirim Authorization: Bearer <user-jwt>.
  // Untuk legacy JWT key (eyJ...) kirim Authorization: Bearer <key>.
  // Untuk key baru non-JWT (sb_secret_ / sb_publishable_) JANGAN taruh di Authorization: Bearer agar tidak ditolak PostgREST/Auth!
  if (bearerToken) {
    finalHeaders.Authorization = `Bearer ${bearerToken}`;
  } else if (!isOpaqueSbKey) {
    finalHeaders.Authorization = `Bearer ${apiKey}`;
  }

  let payload;
  if (body !== undefined) {
    if (rawBody) {
      payload = body;
    } else {
      finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
      payload = JSON.stringify(body);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${cfg.url}${path}`, {
      method,
      headers: finalHeaders,
      body: payload,
      signal: controller.signal,
    });
    clearTimeout(timer);
    return resp;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

export async function supabaseRest(tableAndQuery, {
  method = 'GET',
  body = undefined,
  prefer = '',
  headers = {},
  timeoutMs = 10000,
} = {}) {
  const extraHeaders = { ...headers };
  if (prefer) extraHeaders['Prefer'] = prefer;

  const resp = await supabaseFetch(`/rest/v1/${tableAndQuery}`, {
    method,
    body,
    headers: extraHeaders,
    useServiceRole: true,
    timeoutMs,
  });

  const text = await resp.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (_) { data = text; }
  }

  if (!resp.ok) {
    const msg = (data && (data.message || data.error_description || data.error || data.hint))
      ? String(data.message || data.error_description || data.error || data.hint)
      : `Supabase REST HTTP ${resp.status}`;
    const err = new Error(msg);
    err.statusCode = resp.status;
    err.details = data;
    throw err;
  }

  return data;
}

/**
 * Verifikasi Bearer Access Token milik pengguna ke Supabase Auth (/auth/v1/user)
 * agar endpoint serverless hanya mengakses data milik user_id yang sah.
 */
export async function verifySupabaseUserFromRequest(req) {
  const authHeader = String(req.headers?.authorization || '').trim();
  const token = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  if (!token) return null;

  const cfg = getSupabaseConfig();
  if (!cfg.url || !(cfg.anonKey || cfg.serviceKey)) return null;

  try {
    const resp = await supabaseFetch('/auth/v1/user', {
      method: 'GET',
      useServiceRole: false,
      bearerToken: token,
      timeoutMs: 8000,
    });
    if (!resp.ok) return null;
    const user = await resp.json();
    if (!user || !user.id) return null;
    return {
      id: String(user.id),
      email: String(user.email || '').toLowerCase(),
      name: String(user.user_metadata?.name || user.email?.split('@')[0] || 'Pengguna'),
      accessToken: token,
    };
  } catch (_) {
    return null;
  }
}

/**
 * Pastikan bucket storage publik 'nutritrack-images' sudah ada sebelum upload foto.
 */
let _bucketChecked = false;
export async function ensureImageBucketExists() {
  if (_bucketChecked) return true;
  try {
    const check = await supabaseFetch(`/storage/v1/bucket/${STORAGE_BUCKET}`, {
      method: 'GET',
      useServiceRole: true,
      timeoutMs: 6000,
    });
    if (check.ok) {
      _bucketChecked = true;
      return true;
    }
    const create = await supabaseFetch('/storage/v1/bucket', {
      method: 'POST',
      useServiceRole: true,
      body: {
        id: STORAGE_BUCKET,
        name: STORAGE_BUCKET,
        public: true,
        file_size_limit: 5242880,
        allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
      },
      timeoutMs: 6000,
    });
    if (create.ok || create.status === 409) {
      _bucketChecked = true;
      return true;
    }
  } catch (_) {}
  return false;
}
