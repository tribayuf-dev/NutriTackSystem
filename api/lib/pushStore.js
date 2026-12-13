/**
 * NutriTrack – Persistent Cloud Storage Adapter for Background Web Push
 *
 * Uses Upstash Redis / Vercel KV REST API via native fetch() (zero extra npm deps).
 * Automatically detects either:
 *   - UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (Vercel Storage Marketplace)
 *   - KV_REST_API_URL + KV_REST_API_TOKEN (Vercel KV / compatible REST Redis)
 */
import crypto from 'node:crypto';

const SUBS_HASH_KEY = 'nutritrack:push:subs';
const LAST_CRON_KEY = 'nutritrack:push:last_cron';

export function getPushStoreConfig() {
  const upstashUrl = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  const upstashToken = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (upstashUrl && upstashToken) {
    return { configured: true, url: upstashUrl, token: upstashToken, provider: 'upstash-redis' };
  }

  const kvUrl = String(process.env.KV_REST_API_URL || '').trim().replace(/\/+$/, '');
  const kvToken = String(process.env.KV_REST_API_TOKEN || '').trim();
  if (kvUrl && kvToken) {
    return { configured: true, url: kvUrl, token: kvToken, provider: 'vercel-kv' };
  }

  return { configured: false, url: '', token: '', provider: 'none' };
}

export function getDeviceIdFromEndpoint(endpoint) {
  const clean = String(endpoint || '').trim();
  if (!clean) return '';
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 24);
}

async function redisCommand(args) {
  const cfg = getPushStoreConfig();
  if (!cfg.configured) {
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

export async function getSubscriptionRecord(deviceId) {
  if (!deviceId) return null;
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
  await redisCommand(['HSET', SUBS_HASH_KEY, String(deviceId), JSON.stringify(record)]);
  return record;
}

export async function deleteSubscriptionRecord(deviceId) {
  if (!deviceId) return 0;
  return await redisCommand(['HDEL', SUBS_HASH_KEY, String(deviceId)]);
}

export async function getAllSubscriptionRecords() {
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
  const n = await redisCommand(['HLEN', SUBS_HASH_KEY]);
  return Number(n) || 0;
}

export async function setLastCronRun(isoTimestamp) {
  await redisCommand(['SET', LAST_CRON_KEY, String(isoTimestamp || new Date().toISOString())]);
}

export async function getLastCronRun() {
  const val = await redisCommand(['GET', LAST_CRON_KEY]);
  return val ? String(val) : null;
}
