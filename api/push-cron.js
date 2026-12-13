/**
 * NutriTrack – 24/7 Background Scheduled Push Dispatcher (Cron Endpoint)
 * Endpoint: GET / POST /api/push-cron
 *
 * Dipanggil berkala setiap 5–15 menit oleh scheduler cloud (cron-job.org / GitHub Actions / Vercel Cron)
 * untuk mengirim pengingat makan, hidrasi, dan ringkasan mingguan langsung ke Apple APNs (iOS)
 * dan Google FCM (Android) agar muncul di Layar Kunci HP meskipun layar terkunci atau aplikasi ditutup.
 *
 * Jika HP mati total / tanpa internet, APNs & FCM menyimpan pesan dalam antrean (TTL 24 jam)
 * dan otomatis mengirimkannya begitu HP menyala kembali & tersambung ke internet.
 */
import webpush from 'web-push';
import {
  getPushStoreConfig,
  getAllSubscriptionRecords,
  saveSubscriptionRecord,
  deleteSubscriptionRecord,
  setLastCronRun,
  getLiveUserCloudStateMap,
} from '../lib/pushStore.js';

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BGFr_JXbzCgEXF6dkdwVRFy4XPvlU5RZ32ClDWWcnz1wfAwMgGLwuBQn5NvPAtG20SFRRP3kmo4IjGqbAiw4VzM';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || 'vPz2YCINuuXl_WGlGM8bIHUjuxXUSjtUdN_9GOASDMo';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:support@nutritrack.app';

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

/**
 * Mengonversi waktu UTC saat ini ke waktu lokal perangkat (menggunakan IANA timezone
 * seperti 'Asia/Jakarta', atau fallback ke tzOffsetMin dalam menit mis. +420 untuk WIB).
 */
export function getLocalTimeParts(nowDate, timezone = 'Asia/Jakarta', tzOffsetMin = 420) {
  try {
    if (timezone) {
      const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        weekday: 'short',
        hour12: false,
      });
      const parts = Object.fromEntries(fmt.formatToParts(nowDate).map(p => [p.type, p.value]));
      const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
      const hour = Number(parts.hour) % 24;
      const minute = Number(parts.minute) || 0;
      const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
      const dayOfWeek = dayMap[parts.weekday] ?? 0;
      return { dateStr, hour, minute, curMins: hour * 60 + minute, dayOfWeek };
    }
  } catch (_) {
    // Fallback ke fixed offset
  }

  const offsetMs = (Number.isFinite(Number(tzOffsetMin)) ? Number(tzOffsetMin) : 420) * 60 * 1000;
  const shifted = new Date(nowDate.getTime() + offsetMs);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  return {
    dateStr: `${year}-${month}-${day}`,
    hour,
    minute,
    curMins: hour * 60 + minute,
    dayOfWeek: shifted.getUTCDay(),
  };
}

function parseTimeToMins(tStr, defH, defM) {
  if (!tStr || typeof tStr !== 'string' || !tStr.includes(':')) return defH * 60 + defM;
  const [h, m] = tStr.split(':').map(Number);
  return (Number.isFinite(h) && Number.isFinite(m)) ? (h * 60 + m) : (defH * 60 + defM);
}

/**
 * Mengevaluasi notifikasi mana yang jatuh tempo untuk satu perangkat pada waktu lokal sekarang.
 */
export function evaluateDueNotifications(record, nowDate = new Date()) {
  const s = record?.schedule || {};
  const sentLog = record?.sentLog || {};
  const today = record?.todayStatus || {};
  const local = getLocalTimeParts(nowDate, record?.timezone || 'Asia/Jakarta', record?.tzOffsetMin);
  const { dateStr, hour, minute, curMins, dayOfWeek } = local;

  const isSameDay = today.date === dateStr;
  const loggedMeals = isSameDay && Array.isArray(today.loggedMeals) ? today.loggedMeals : [];
  const waterMl = isSameDay ? (Number(today.waterMl) || 0) : 0;
  const waterTarget = Number(today.waterTarget) || 0;

  const due = [];
  const skipReasons = [];

  // 1. Sarapan (window 45 menit sejak jam target agar tahan keterlambatan cron)
  const nB = s.nB !== undefined ? Boolean(s.nB) : true;
  const tB = String(s.tB || '07:30');
  const bMins = parseTimeToMins(tB, 7, 30);
  if (nB && curMins >= bMins && curMins < bMins + 45) {
    const key = `b_${dateStr}_${tB}`;
    if (loggedMeals.includes('b')) {
      skipReasons.push('sarapan_sudah_dicatat');
    } else if (sentLog[key]) {
      skipReasons.push('sarapan_sudah_terkirim');
    } else {
      due.push({
        key,
        title: 'Waktunya Sarapan Pagi 🌅',
        body: 'Awali harimu dengan sarapan bergizi agar fokus dan energi tetap stabil. Jangan lupa catat di NutriTrack!',
        url: '/#/journal',
        tag: `nt_b_${dateStr}`,
      });
    }
  }

  // 2. Makan Siang
  const nL = s.nL !== undefined ? Boolean(s.nL) : true;
  const tL = String(s.tL || '12:30');
  const lMins = parseTimeToMins(tL, 12, 30);
  if (nL && curMins >= lMins && curMins < lMins + 45) {
    const key = `l_${dateStr}_${tL}`;
    if (loggedMeals.includes('l')) {
      skipReasons.push('siang_sudah_dicatat');
    } else if (sentLog[key]) {
      skipReasons.push('siang_sudah_terkirim');
    } else {
      due.push({
        key,
        title: 'Waktu Santap Siang ☀️',
        body: 'Jangan lewatkan makan siangmu! Penuhi kebutuhan protein dan kalori harian agar tubuh tetap bugar.',
        url: '/#/journal',
        tag: `nt_l_${dateStr}`,
      });
    }
  }

  // 3. Makan Malam
  const nD = s.nD !== undefined ? Boolean(s.nD) : true;
  const tD = String(s.tD || '18:30');
  const dMins = parseTimeToMins(tD, 18, 30);
  if (nD && curMins >= dMins && curMins < dMins + 45) {
    const key = `d_${dateStr}_${tD}`;
    if (loggedMeals.includes('d')) {
      skipReasons.push('malam_sudah_dicatat');
    } else if (sentLog[key]) {
      skipReasons.push('malam_sudah_terkirim');
    } else {
      due.push({
        key,
        title: 'Waktunya Makan Malam 🌙',
        body: 'Catat santap malammu sebelum beristirahat supaya evaluasi nutrisi harianmu lengkap.',
        url: '/#/journal',
        tag: `nt_d_${dateStr}`,
      });
    }
  }

  // 4. Pengingat Minum Air Berkala (08:00–21:30, window 30 menit di awal jam interval)
  const nW = s.nW !== undefined ? Boolean(s.nW) : true;
  const wInterval = Math.min(6, Math.max(1, parseInt(s.tW, 10) || 2));
  if (nW && hour >= 8 && hour <= 21 && ((hour - 8) % wInterval === 0) && minute < 30) {
    const key = `w_${dateStr}_${hour}`;
    const alreadyFulfilled = isSameDay && waterTarget > 0 && waterMl >= waterTarget;
    if (alreadyFulfilled) {
      skipReasons.push('air_target_tercapai');
    } else if (sentLog[key]) {
      skipReasons.push('air_jam_ini_sudah_terkirim');
    } else {
      let body = 'Waktunya minum segelas air putih (±250 ml) agar tubuh tetap terhidrasi optimal.';
      if (isSameDay && waterTarget > 0) {
        const pct = Math.round((waterMl / waterTarget) * 100);
        body = `Capaian air hari ini ${waterMl.toLocaleString('id-ID')} / ${waterTarget.toLocaleString('id-ID')} ml (${pct}%). Minum segelas air putih sekarang!`;
      }
      due.push({
        key,
        title: 'Waktunya Minum Air 💧',
        body,
        url: '/#/journal',
        tag: `nt_w_${dateStr}_${hour}`,
      });
    }
  }

  // 5. Ringkasan Mingguan (Setiap hari Minggu jam 19:00–19:45)
  const nWk = s.nWk !== undefined ? Boolean(s.nWk) : true;
  if (nWk && dayOfWeek === 0 && curMins >= 19 * 60 && curMins < 19 * 60 + 45) {
    const key = `wk_${dateStr}`;
    if (!sentLog[key]) {
      due.push({
        key,
        title: 'Ringkasan Nutrisi Mingguan 📊',
        body: 'Minggu ini hampir selesai! Buka laporan mingguan untuk melihat tren kalori, protein, dan kepatuhan targetmu.',
        url: '/#/weekly',
        tag: `nt_wk_${dateStr}`,
      });
    }
  }

  return { due, local, skipReasons };
}

function pruneOldSentLog(sentLog = {}, nowMs = Date.now()) {
  const maxAgeMs = 3 * 24 * 60 * 60 * 1000; // simpan maksimal 3 hari
  const cleaned = {};
  for (const [k, v] of Object.entries(sentLog)) {
    const ts = typeof v === 'string' ? Date.parse(v) : Number(v);
    if (!Number.isFinite(ts) || (nowMs - ts) <= maxAgeMs) {
      cleaned[k] = v;
    }
  }
  return cleaned;
}

function isAuthorizedCron(req) {
  const secret = String(process.env.CRON_SECRET || '').trim();
  if (!secret) return true; // Jika CRON_SECRET belum disetel, tetap izinkan agar mudah diuji

  const authHeader = String(req.headers?.authorization || '').trim();
  if (authHeader === `Bearer ${secret}`) return true;

  const querySecret = String(req.query?.secret || '').trim();
  if (querySecret && querySecret === secret) return true;

  return false;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  if (!isAuthorizedCron(req)) {
    return res.status(401).json({ error: 'Unauthorized cron request.' });
  }

  const cfg = getPushStoreConfig();
  if (!cfg.configured) {
    return res.status(200).json({
      ok: false,
      configured: false,
      message: 'Database Cloud Push (Upstash Redis) belum dihubungkan di Vercel Storage.',
    });
  }

  const now = new Date();
  const nowIso = now.toISOString();

  try {
    await setLastCronRun(nowIso);
    const items = await getAllSubscriptionRecords();

    // Khusus Supabase All-in-One: ambil status live catatan makan & air dari akun cloud pengguna
    // agar catatan dari perangkat lain (mis. Laptop) langsung mencegah notif ganda di HP.
    const linkedUserIds = items.map(it => it.record?.userId).filter(Boolean);
    const liveCloudStates = await getLiveUserCloudStateMap(linkedUserIds);

    let checked = 0;
    let sent = 0;
    let skipped = 0;
    let removed = 0;
    const errors = [];
    const details = [];

    for (const { deviceId, record } of items) {
      checked++;
      if (!record?.subscription?.endpoint) {
        await deleteSubscriptionRecord(deviceId).catch(() => {});
        removed++;
        continue;
      }

      // Gabungkan live cloud state (jika user login Cloud) ke record sebelum evaluasi jadwal.
      // PENTING: Jadwal (tB/tL/tD/tW) dari cloud state HANYA menimpa record.schedule jika cloud state LEBIH BARU!
      let evalRecord = record;
      if (record.userId && liveCloudStates.has(String(record.userId))) {
        const cloudEntry = liveCloudStates.get(String(record.userId));
        const cloudS = cloudEntry?.state || cloudEntry;
        const cloudTs = Date.parse(cloudEntry?.updatedAt || '') || 0;
        const recTs = Date.parse(record.updatedAt || '') || 0;
        const cloudIsNewer = cloudTs > recTs;

        const local = getLocalTimeParts(now, record.timezone || 'Asia/Jakarta', record.tzOffsetMin);
        const cloudLogs = Array.isArray(cloudS?.logs) ? cloudS.logs : [];
        const cloudWater = Array.isArray(cloudS?.water) ? cloudS.water : [];
        const cloudMeals = [...new Set(cloudLogs.filter(x => x && x.d === local.dateStr).map(x => x.m))];
        const cloudWaterMl = Math.round(cloudWater.filter(x => x && x.d === local.dateStr).reduce((a, b) => a + (Number(b.ml) || 0), 0));
        const cloudWaterTarget = Math.round(Number(cloudS?.tg?.water) || Number(record.todayStatus?.waterTarget) || 2000);
        const cloudSet = cloudS?.set || {};

        const baseToday = record.todayStatus || {};
        const mergedMeals = [...new Set([
          ...(baseToday.date === local.dateStr && Array.isArray(baseToday.loggedMeals) ? baseToday.loggedMeals : []),
          ...cloudMeals,
        ])];
        const mergedWaterMl = Math.max(
          baseToday.date === local.dateStr ? (Number(baseToday.waterMl) || 0) : 0,
          cloudWaterMl
        );

        const effectiveSchedule = cloudIsNewer
          ? {
              ...record.schedule,
              ...(cloudSet.nB !== undefined ? { nB: cloudSet.nB ? 1 : 0 } : {}),
              ...(cloudSet.nL !== undefined ? { nL: cloudSet.nL ? 1 : 0 } : {}),
              ...(cloudSet.nD !== undefined ? { nD: cloudSet.nD ? 1 : 0 } : {}),
              ...(cloudSet.nW !== undefined ? { nW: cloudSet.nW ? 1 : 0 } : {}),
              ...(cloudSet.nWk !== undefined ? { nWk: cloudSet.nWk ? 1 : 0 } : {}),
              ...(cloudSet.tB ? { tB: cloudSet.tB } : {}),
              ...(cloudSet.tL ? { tL: cloudSet.tL } : {}),
              ...(cloudSet.tD ? { tD: cloudSet.tD } : {}),
              ...(cloudSet.tW ? { tW: parseInt(cloudSet.tW, 10) || 2 } : {}),
            }
          : record.schedule;

        evalRecord = {
          ...record,
          schedule: effectiveSchedule,
          todayStatus: {
            date: local.dateStr,
            loggedMeals: mergedMeals,
            waterMl: mergedWaterMl,
            waterTarget: cloudWaterTarget,
          },
        };
      }

      const { due, local, skipReasons } = evaluateDueNotifications(evalRecord, now);
      const devSummary = {
        device: deviceId.slice(0, 8),
        localTime: `${local.dateStr} ${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}`,
        tD: evalRecord.schedule?.tD || '18:30',
        loggedMeals: evalRecord.todayStatus?.loggedMeals || [],
        sentKeys: [],
        skipReasons,
      };
      if (due.length === 0) {
        skipped++;
        details.push(devSummary);
        continue;
      }

      let deviceGone = false;
      let sentLogChanged = false;
      const nextSentLog = pruneOldSentLog(record.sentLog || {}, now.getTime());

      for (const notif of due) {
        if (deviceGone) break;
        const payload = JSON.stringify({
          title: notif.title,
          body: notif.body,
          icon: '/icon-192.png?v=20261213',
          badge: '/icon-192.png?v=20261213',
          url: notif.url || '/',
          tag: notif.tag,
        });

        try {
          await webpush.sendNotification(record.subscription, payload, {
            TTL: 86400, // 24 jam antrean APNs/FCM saat HP mati total atau offline
            urgency: 'high',
          });
          nextSentLog[notif.key] = nowIso;
          devSummary.sentKeys.push(notif.key);
          sentLogChanged = true;
          sent++;
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) {
            await deleteSubscriptionRecord(deviceId).catch(() => {});
            deviceGone = true;
            removed++;
          } else {
            errors.push(`${deviceId}:${notif.key}:${err.statusCode || err.message}`);
          }
        }
      }

      if (!deviceGone && sentLogChanged) {
        record.sentLog = nextSentLog;
        record.lastPushedAt = nowIso;
        await saveSubscriptionRecord(deviceId, record).catch(err => {
          errors.push(`save:${deviceId}:${err.message}`);
        });
      }
      details.push(devSummary);
    }

    return res.status(200).json({
      ok: true,
      configured: true,
      timestamp: nowIso,
      checked,
      sent,
      skipped,
      removed,
      details,
      errors: errors.slice(0, 10),
    });
  } catch (err) {
    console.error('[PushCron Error]:', err);
    return res.status(500).json({
      ok: false,
      error: 'Push cron gagal: ' + (err.message || String(err)),
    });
  }
}
