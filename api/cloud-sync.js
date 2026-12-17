/**
 * NutriTrack – Cloud State Synchronization Endpoint
 * Endpoint: GET / POST /api/cloud-sync
 *
 * Menyimpan dan mengunduh seluruh state NutriTrack (Journal, Air, Berat Badan,
 * Olahraga, Food Database kustom, Resep, Target, Profil, Pengaturan, Template,
 * Favorit, dan URL gambar) untuk akun terautentikasi lintas perangkat.
 */
import {
  getSupabaseConfig,
  supabaseRest,
  verifySupabaseUserFromRequest,
} from '../lib/supabaseClient.js';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4mb',
    },
  },
};

function sanitizeStateForCloud(rawState, authUser) {
  if (!rawState || typeof rawState !== 'object') return {};
  const clone = { ...rawState };

  // Jangan pernah simpan hash password lokal di JSONB cloud (auth sudah dikelola Supabase Auth)
  const safeUser = { ...(clone.u || {}) };
  delete safeUser.ph;
  safeUser.email = authUser.email || safeUser.email || '';
  safeUser.name = safeUser.name || authUser.name || '';
  safeUser.in = true;
  clone.u = safeUser;

  // Batasi riwayat chat NutriBot maksimal 80 pesan terbaru agar ukuran JSON tetap ringan
  if (Array.isArray(clone.chat) && clone.chat.length > 80) {
    clone.chat = clone.chat.slice(-80);
  }

  // Untuk fimg: simpan URL HTTPS cloud + gambar inline kecil (<60KB); gambar besar diunggah lewat /api/cloud-image
  if (clone.fimg && typeof clone.fimg === 'object') {
    const cleanFimg = {};
    for (const [k, v] of Object.entries(clone.fimg)) {
      if (typeof v !== 'string' || !v) continue;
      if (v.startsWith('https://') || v.startsWith('http://') || v.startsWith('/')) {
        cleanFimg[k] = v;
      } else if (v.startsWith('data:image/') && v.length <= 65000) {
        cleanFimg[k] = v;
      }
    }
    clone.fimg = cleanFimg;
  }

  return clone;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const cfg = getSupabaseConfig();
  if (!cfg.configured) {
    return res.status(200).json({
      ok: false,
      configured: false,
      reason: 'SUPABASE_NOT_CONFIGURED',
    });
  }

  const authUser = await verifySupabaseUserFromRequest(req);
  if (!authUser) {
    return res.status(401).json({
      ok: false,
      expired: true,
      error: 'Sesi Cloud tidak valid atau sudah berakhir.',
    });
  }

  // ── GET: Unduh state terbaru dari Cloud ──────────────────────────────────
  if (req.method === 'GET') {
    try {
      const rows = await supabaseRest(
        `nutritrack_user_state?user_id=eq.${encodeURIComponent(authUser.id)}&select=state_json,revision,updated_at&limit=1`
      );
      const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
      const hasData = Boolean(row && row.state_json && Object.keys(row.state_json).length > 0);
      return res.status(200).json({
        ok: true,
        configured: true,
        hasData,
        state: hasData ? row.state_json : null,
        revision: Number(row?.revision || 0),
        updatedAt: row?.updated_at || null,
      });
    } catch (err) {
      console.error('[CloudSync GET Error]:', err);
      return res.status(500).json({
        ok: false,
        error: 'Gagal mengambil data Cloud: ' + (err.message || String(err)),
      });
    }
  }

  // ── POST: Simpan / sinkronkan state pengguna ke Cloud ────────────────────
  if (req.method === 'POST') {
    try {
      const { state, expectedRevision, force } = req.body || {};
      if (!state || typeof state !== 'object') {
        return res.status(400).json({ ok: false, error: 'Payload state tidak valid.' });
      }

      const existingRows = await supabaseRest(
        `nutritrack_user_state?user_id=eq.${encodeURIComponent(authUser.id)}&select=revision,state_json,updated_at&limit=1`
      ).catch(() => []);
      const existingRow = (Array.isArray(existingRows) && existingRows[0]) ? existingRows[0] : null;
      const curRev = existingRow ? Number(existingRow.revision || 0) : 0;

      // Optimistic Concurrency Control: jika perangkat lain sudah menyimpan revisi lebih baru
      // dan ini bukan force overwrite (mis. Reset Data), kembalikan 409 beserta state Cloud terbaru
      // agar client melakukan merge aman dulu sehingga inputan lintas perangkat (Android/iOS) tidak pernah tertimpa hilang.
      if (
        !force &&
        typeof expectedRevision === 'number' &&
        Number.isFinite(expectedRevision) &&
        curRev > expectedRevision &&
        existingRow?.state_json &&
        Object.keys(existingRow.state_json).length > 0
      ) {
        return res.status(409).json({
          ok: false,
          conflict: true,
          configured: true,
          revision: curRev,
          updatedAt: existingRow.updated_at || null,
          state: existingRow.state_json,
          error: 'Cloud memiliki revisi lebih baru. Menggabungkan data otomatis…',
        });
      }

      const nextRev = curRev + 1;
      const nowIso = new Date().toISOString();

      const sanitized = sanitizeStateForCloud(state, authUser);

      await supabaseRest('nutritrack_user_state?on_conflict=user_id', {
        method: 'POST',
        body: {
          user_id: authUser.id,
          email: authUser.email,
          display_name: String(sanitized.u?.name || authUser.name || '').slice(0, 80),
          state_json: sanitized,
          revision: nextRev,
          updated_at: nowIso,
        },
        prefer: 'resolution=merge-duplicates,return=minimal',
      });

      return res.status(200).json({
        ok: true,
        configured: true,
        revision: nextRev,
        updatedAt: nowIso,
      });
    } catch (err) {
      console.error('[CloudSync POST Error]:', err);
      return res.status(500).json({
        ok: false,
        error: 'Gagal menyimpan data ke Cloud: ' + (err.message || String(err)),
      });
    }
  }

  return res.status(405).json({ error: 'Method not allowed.' });
}
