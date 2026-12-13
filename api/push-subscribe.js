/**
 * NutriTrack – Background Web Push Subscription & Schedule Sync Endpoint
 * Endpoint: GET / POST / DELETE /api/push-subscribe
 *
 * Menyimpan PushSubscription perangkat (Apple APNs / Google FCM) beserta jadwal
 * pengingat harian pengguna (Sarapan, Makan Siang, Makan Malam, Minum Air,
 * Ringkasan Mingguan, Zona Waktu, & status log hari ini) ke Upstash Redis
 * sehingga server cron (/api/push-cron) dapat mengirim notifikasi ke Layar Kunci
 * HP meskipun aplikasi ditutup atau layar HP mati/terkunci.
 */
import {
  getPushStoreConfig,
  getDeviceIdFromEndpoint,
  getSubscriptionRecord,
  saveSubscriptionRecord,
  deleteSubscriptionRecord,
  getSubscriptionCount,
  getLastCronRun,
} from '../lib/pushStore.js';
import { verifySupabaseUserFromRequest } from '../lib/supabaseClient.js';

function sanitizeTime(val, fallback) {
  const s = String(val || '').trim();
  return /^\d{2}:\d{2}$/.test(s) ? s : fallback;
}

function sanitizeSchedule(raw = {}) {
  return {
    nB: raw.nB === undefined ? 1 : (raw.nB ? 1 : 0),
    nL: raw.nL === undefined ? 1 : (raw.nL ? 1 : 0),
    nD: raw.nD === undefined ? 1 : (raw.nD ? 1 : 0),
    nW: raw.nW === undefined ? 1 : (raw.nW ? 1 : 0),
    nWk: raw.nWk === undefined ? 1 : (raw.nWk ? 1 : 0),
    tB: sanitizeTime(raw.tB, '07:30'),
    tL: sanitizeTime(raw.tL, '12:30'),
    tD: sanitizeTime(raw.tD, '18:30'),
    tW: Math.min(6, Math.max(1, parseInt(raw.tW, 10) || 2)),
  };
}

function sanitizeTodayStatus(raw = {}) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(raw?.date || '')) ? String(raw.date) : '';
  const meals = Array.isArray(raw?.loggedMeals)
    ? raw.loggedMeals.filter(m => ['b', 'l', 'd', 's'].includes(String(m)))
    : [];
  return {
    date,
    loggedMeals: [...new Set(meals)],
    waterMl: Math.max(0, Math.round(Number(raw?.waterMl) || 0)),
    waterTarget: Math.max(0, Math.round(Number(raw?.waterTarget) || 0)),
  };
}

function isCronRecentlyActive(lastCronIso) {
  if (!lastCronIso) return false;
  const ts = Date.parse(lastCronIso);
  if (!Number.isFinite(ts)) return false;
  // Dianggap aktif jika cron berjalan dalam 45 menit terakhir
  return (Date.now() - ts) <= 45 * 60 * 1000;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const cfg = getPushStoreConfig();

  // ── GET: Cek status kesiapan server Cloud Push & cron ────────────────────
  if (req.method === 'GET') {
    if (!cfg.configured) {
      return res.status(200).json({
        configured: false,
        provider: 'none',
        deviceRegistered: false,
        lastSyncAt: null,
        lastCronRunAt: null,
        cronActive: false,
        totalDevices: 0,
      });
    }

    try {
      const endpointParam = String(req.query?.endpoint || '').trim();
      const deviceIdParam = String(req.query?.deviceId || '').trim() ||
        (endpointParam ? getDeviceIdFromEndpoint(endpointParam) : '');

      const [totalDevices, lastCronRunAt, existing] = await Promise.all([
        getSubscriptionCount(),
        getLastCronRun(),
        deviceIdParam ? getSubscriptionRecord(deviceIdParam) : Promise.resolve(null),
      ]);

      return res.status(200).json({
        configured: true,
        provider: cfg.provider,
        deviceRegistered: Boolean(existing && existing.subscription?.endpoint),
        lastSyncAt: existing?.updatedAt || null,
        lastCronRunAt,
        cronActive: isCronRecentlyActive(lastCronRunAt),
        totalDevices,
      });
    } catch (err) {
      console.error('[PushSubscribe GET Error]:', err);
      return res.status(500).json({
        configured: true,
        error: 'Gagal membaca status Cloud Push: ' + (err.message || String(err)),
      });
    }
  }

  // ── POST: Simpan / perbarui langganan & jadwal pengingat perangkat ───────
  if (req.method === 'POST') {
    if (!cfg.configured) {
      return res.status(200).json({
        success: false,
        configured: false,
        reason: 'CLOUD_STORE_NOT_CONFIGURED',
        message: 'Database Cloud (Supabase) belum dihubungkan di Environment Variables Vercel.',
      });
    }

    try {
      const { subscription, schedule, timezone, tzOffsetMin, todayStatus, userName } = req.body || {};
      if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
        return res.status(400).json({
          success: false,
          error: 'Objek PushSubscription tidak lengkap (endpoint & keys wajib ada).',
        });
      }

      const authUser = await verifySupabaseUserFromRequest(req).catch(() => null);
      const deviceId = getDeviceIdFromEndpoint(subscription.endpoint);
      const existing = await getSubscriptionRecord(deviceId);
      const nowIso = new Date().toISOString();

      const cleanTz = typeof timezone === 'string' && timezone.trim().length > 0 && timezone.trim().length <= 64
        ? timezone.trim()
        : 'Asia/Jakarta';
      const cleanOffset = Number.isFinite(Number(tzOffsetMin)) ? Number(tzOffsetMin) : 420;

      const record = {
        deviceId,
        userId: authUser?.id || existing?.userId || null,
        subscription: {
          endpoint: String(subscription.endpoint),
          expirationTime: subscription.expirationTime ?? null,
          keys: {
            p256dh: String(subscription.keys.p256dh),
            auth: String(subscription.keys.auth),
          },
        },
        schedule: sanitizeSchedule(schedule || existing?.schedule || {}),
        timezone: cleanTz,
        tzOffsetMin: cleanOffset,
        todayStatus: sanitizeTodayStatus(todayStatus || existing?.todayStatus || {}),
        userName: String(userName || authUser?.name || existing?.userName || '').trim().slice(0, 60),
        sentLog: (existing && typeof existing.sentLog === 'object') ? existing.sentLog : {},
        createdAt: existing?.createdAt || nowIso,
        updatedAt: nowIso,
      };

      await saveSubscriptionRecord(deviceId, record);
      const lastCronRunAt = await getLastCronRun().catch(() => null);

      return res.status(200).json({
        success: true,
        configured: true,
        provider: cfg.provider,
        deviceId,
        syncedAt: nowIso,
        lastCronRunAt,
        cronActive: isCronRecentlyActive(lastCronRunAt),
      });
    } catch (err) {
      console.error('[PushSubscribe POST Error]:', err);
      return res.status(500).json({
        success: false,
        error: 'Gagal menyimpan jadwal push ke server: ' + (err.message || String(err)),
      });
    }
  }

  // ── DELETE: Hapus langganan perangkat ────────────────────────────────────
  if (req.method === 'DELETE') {
    if (!cfg.configured) {
      return res.status(200).json({ success: true, configured: false });
    }
    try {
      const endpoint = req.body?.endpoint || req.query?.endpoint || '';
      const deviceId = req.body?.deviceId || req.query?.deviceId || '';
      const id = String(deviceId || '').trim() || getDeviceIdFromEndpoint(endpoint);
      if (!id) {
        return res.status(400).json({ error: 'Missing endpoint or deviceId.' });
      }
      await deleteSubscriptionRecord(id);
      return res.status(200).json({ success: true, removed: id });
    } catch (err) {
      console.error('[PushSubscribe DELETE Error]:', err);
      return res.status(500).json({ error: err.message || String(err) });
    }
  }

  return res.status(405).json({ error: 'Method not allowed.' });
}
