/**
 * NutriTrack – Unified Persistent Cloud Storage Adapter for Background Web Push
 *
 * Prioritas 1 (All-in-One): Supabase PostgreSQL (nutritrack_push_subscriptions + nutritrack_meta)
 * Prioritas 2 (Fallback)  : Upstash Redis / Vercel KV REST API
 *
 * Zero external npm packages — menggunakan native fetch() & node:crypto.
 */
import crypto from 'node:crypto';
import { getSupabaseConfig, supabaseRest } from './supabaseClient.js';

const SUBS_HASH_KEY = 'nutritrack:push:subs';
const LAST_CRON_KEY = 'nutritrack:push:last_cron';

export function getPushStoreConfig() {
  const sb = getSupabaseConfig();
  if (sb.hasDb) {
    return { configured: true, provider: 'supabase', url: sb.url, token: sb.serviceKey };
  }

  const upstashUrl = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  const upstashToken = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (upstashUrl && upstashToken) {
    return { configured: true, provider: 'upstash-redis', url: upstashUrl, token: upstashToken };
  }

  const kvUrl = String(process.env.KV_REST_API_URL || '').trim().replace(/\/+$/, '');
  const kvToken = String(process.env.KV_REST_API_TOKEN || '').trim();
  if (kvUrl && kvToken) {
    return { configured: true, provider: 'vercel-kv', url: kvUrl, token: kvToken };
  }

  return { configured: false, provider: 'none', url: '', token: '' };
}

export function getDeviceIdFromEndpoint(endpoint) {
  const clean = String(endpoint || '').trim();
  if (!clean) return '';
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 24);
}

// ─── Redis REST Helper (Fallback jika hanya memakai Upstash Redis) ──────────
async function redisCommand(args) {
  const cfg = getPushStoreConfig();
  if (!cfg.configured || cfg.provider === 'supabase') {
    throw new Error('REDIS_NOT_CONFIGURED');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.error) {
      throw new Error(data.error || `Redis HTTP ${resp.status}`);
    }
    return data.result;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

// ─── Mapping Record <-> Row Supabase ────────────────────────────────────────
function rowToRecord(row) {
  if (!row) return null;
  return {
    deviceId: row.device_id,
    userId: row.user_id || null,
    subscription: row.subscription_json || { endpoint: row.endpoint },
    schedule: row.schedule_json || {},
    timezone: row.timezone || 'Asia/Jakarta',
    tzOffsetMin: Number.isFinite(Number(row.tz_offset_min)) ? Number(row.tz_offset_min) : 420,
    todayStatus: row.today_status_json || {},
    sentLog: row.sent_log_json || {},
    userName: row.user_name || '',
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
    lastPushedAt: row.last_pushed_at || null,
  };
}

function recordToRow(deviceId, record) {
  return {
    device_id: String(deviceId),
    user_id: record.userId || null,
    endpoint: String(record.subscription?.endpoint || ''),
    subscription_json: record.subscription || {},
    schedule_json: record.schedule || {},
    timezone: String(record.timezone || 'Asia/Jakarta'),
    tz_offset_min: Number.isFinite(Number(record.tzOffsetMin)) ? Number(record.tzOffsetMin) : 420,
    today_status_json: record.todayStatus || {},
    sent_log_json: record.sentLog || {},
    user_name: String(record.userName || '').slice(0, 60),
    updated_at: record.updatedAt || new Date().toISOString(),
    last_pushed_at: record.lastPushedAt || null,
  };
}

export async function getSubscriptionRecord(deviceId) {
  if (!deviceId) return null;
  const cfg = getPushStoreConfig();
  if (!cfg.configured) return null;

  if (cfg.provider === 'supabase') {
    const rows = await supabaseRest(
      `nutritrack_push_subscriptions?device_id=eq.${encodeURIComponent(String(deviceId))}&select=*&limit=1`
    );
    return Array.isArray(rows) && rows[0] ? rowToRecord(rows[0]) : null;
  }

  const raw = await redisCommand(['HGET', SUBS_HASH_KEY, String(deviceId)]);
  if (!raw) return null;
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (_) {
    return null;
  }
}

export async function saveSubscriptionRecord(deviceId, record) {
  if (!deviceId || !record) throw new Error('Invalid subscription record');
  const cfg = getPushStoreConfig();
  if (!cfg.configured) throw new Error('STORE_NOT_CONFIGURED');

  if (cfg.provider === 'supabase') {
    const row = recordToRow(deviceId, record);
    await supabaseRest('nutritrack_push_subscriptions?on_conflict=device_id', {
      method: 'POST',
      body: row,
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
    return record;
  }

  await redisCommand(['HSET', SUBS_HASH_KEY, String(deviceId), JSON.stringify(record)]);
  return record;
}

export async function deleteSubscriptionRecord(deviceId) {
  if (!deviceId) return 0;
  const cfg = getPushStoreConfig();
  if (!cfg.configured) return 0;

  if (cfg.provider === 'supabase') {
    await supabaseRest(
      `nutritrack_push_subscriptions?device_id=eq.${encodeURIComponent(String(deviceId))}`,
      { method: 'DELETE', prefer: 'return=minimal' }
    );
    return 1;
  }

  return await redisCommand(['HDEL', SUBS_HASH_KEY, String(deviceId)]);
}

export async function getAllSubscriptionRecords() {
  const cfg = getPushStoreConfig();
  if (!cfg.configured) return [];

  if (cfg.provider === 'supabase') {
    const rows = await supabaseRest('nutritrack_push_subscriptions?select=*&limit=500');
    if (!Array.isArray(rows)) return [];
    return rows.map(row => ({
      deviceId: row.device_id,
      record: rowToRecord(row),
    }));
  }

  const raw = await redisCommand(['HGETALL', SUBS_HASH_KEY]);
  const records = [];
  if (!raw) return records;

  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length - 1; i += 2) {
      const deviceId = String(raw[i] || '');
      const val = raw[i + 1];
      if (!deviceId || !val) continue;
      try {
        const parsed = typeof val === 'string' ? JSON.parse(val) : val;
        records.push({ deviceId, record: parsed });
      } catch (_) {}
    }
  } else if (typeof raw === 'object') {
    for (const [deviceId, val] of Object.entries(raw)) {
      if (!val) continue;
      try {
        const parsed = typeof val === 'string' ? JSON.parse(val) : val;
        records.push({ deviceId, record: parsed });
      } catch (_) {}
    }
  }
  return records;
}

export async function getSubscriptionCount() {
  const cfg = getPushStoreConfig();
  if (!cfg.configured) return 0;

  if (cfg.provider === 'supabase') {
    const rows = await supabaseRest('nutritrack_push_subscriptions?select=device_id&limit=1000');
    return Array.isArray(rows) ? rows.length : 0;
  }

  const n = await redisCommand(['HLEN', SUBS_HASH_KEY]);
  return Number(n) || 0;
}

export async function setLastCronRun(isoTimestamp) {
  const ts = String(isoTimestamp || new Date().toISOString());
  const cfg = getPushStoreConfig();
  if (!cfg.configured) return;

  if (cfg.provider === 'supabase') {
    await supabaseRest('nutritrack_meta?on_conflict=key', {
      method: 'POST',
      body: { key: 'last_cron_run', value: ts, updated_at: ts },
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
    return;
  }

  await redisCommand(['SET', LAST_CRON_KEY, ts]);
}

export async function getLastCronRun() {
  const cfg = getPushStoreConfig();
  if (!cfg.configured) return null;

  if (cfg.provider === 'supabase') {
    const rows = await supabaseRest('nutritrack_meta?key=eq.last_cron_run&select=value&limit=1');
    return (Array.isArray(rows) && rows[0]?.value) ? String(rows[0].value) : null;
  }

  const val = await redisCommand(['GET', LAST_CRON_KEY]);
  return val ? String(val) : null;
}

/**
 * Khusus Supabase All-in-One:
 * Membaca status catatan makan & air hari ini secara langsung dari cloud state akun pengguna,
 * sehingga jika pengguna mencatat sarapan di Laptop, iPhone otomatis tahu dan tidak mengirim notif ganda.
 */
export async function getLiveUserCloudStateMap(userIds = []) {
  const map = new Map();
  const cfg = getPushStoreConfig();
  if (!cfg.configured || cfg.provider !== 'supabase') return map;

  const uniqueIds = [...new Set(userIds.filter(Boolean).map(String))];
  if (uniqueIds.length === 0) return map;

  try {
    const inList = uniqueIds.map(id => id.replace(/[^a-zA-Z0-9-]/g, '')).filter(Boolean).join(',');
    if (!inList) return map;
    const rows = await supabaseRest(
      `nutritrack_user_state?user_id=in.(${encodeURIComponent(inList)})&select=user_id,state_json,updated_at`
    );
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (r?.user_id && r?.state_json) {
          map.set(String(r.user_id), {
            state: r.state_json,
            updatedAt: r.updated_at || null,
          });
        }
      }
    }
  } catch (err) {
    console.warn('[PushStore] Live cloud state lookup notice:', err.message);
  }
  return map;
}
