/**
 * NutriTrack – Supabase Cloud Authentication Endpoint
 * Endpoint: GET / POST /api/cloud-auth
 *
 * Aksi POST:
 *   - signup          : Buat akun baru di Supabase Auth (langsung terkonfirmasi) + auto login
 *   - signin          : Login lintas perangkat & kembalikan JWT access_token + refresh_token
 *   - refresh         : Perbarui sesi JWT otomatis dengan refresh_token
 *   - change_password : Ubah kata sandi akun Cloud (wajib Bearer access_token)
 */
import {
  getSupabaseConfig,
  supabaseFetch,
  verifySupabaseUserFromRequest,
} from '../lib/supabaseClient.js';

function mapAuthErrorId(rawMsg, statusCode) {
  const m = String(rawMsg || '').toLowerCase();
  if (m.includes('invalid login credentials') || m.includes('invalid_credentials')) {
    return 'Email atau kata sandi salah. Periksa kembali lalu coba lagi.';
  }
  if (m.includes('already been registered') || m.includes('already registered') || m.includes('email_exists')) {
    return 'Email ini sudah terdaftar di Cloud. Silakan pilih tab "Masuk" untuk login.';
  }
  if (m.includes('password should be at least')) {
    return 'Kata sandi minimal 8 karakter.';
  }
  if (m.includes('unable to validate email') || m.includes('invalid email')) {
    return 'Format email tidak valid.';
  }
  if (m.includes('email not confirmed')) {
    return 'Email belum dikonfirmasi. Silakan cek kotak masuk atau coba daftar ulang.';
  }
  if (statusCode === 429 || m.includes('rate limit')) {
    return 'Terlalu banyak percobaan login. Tunggu sebentar lalu coba lagi.';
  }
  return rawMsg || 'Autentikasi Cloud gagal. Coba beberapa saat lagi.';
}

async function signInWithPassword(email, password) {
  const resp = await supabaseFetch('/auth/v1/token?grant_type=password', {
    method: 'POST',
    useServiceRole: false,
    body: { email, password },
    timeoutMs: 10000,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    const raw = data.error_description || data.msg || data.message || data.error || '';
    const err = new Error(mapAuthErrorId(raw, resp.status));
    err.statusCode = resp.status >= 400 ? resp.status : 401;
    throw err;
  }
  return {
    user: {
      id: String(data.user?.id || ''),
      email: String(data.user?.email || email).toLowerCase(),
      name: String(data.user?.user_metadata?.name || email.split('@')[0] || 'Pengguna'),
    },
    session: {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at
        ? Number(data.expires_at) * 1000
        : (Date.now() + (Number(data.expires_in) || 3600) * 1000),
    },
  };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const cfg = getSupabaseConfig();

  // ── GET: Cek apakah Cloud Auth & Database sudah dikonfigurasi di Vercel ──
  if (req.method === 'GET') {
    return res.status(200).json({
      configured: cfg.configured,
      provider: cfg.configured ? 'supabase' : 'none',
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  if (!cfg.configured) {
    return res.status(200).json({
      success: false,
      configured: false,
      reason: 'SUPABASE_NOT_CONFIGURED',
      error: 'Cloud Database Supabase belum dihubungkan di Environment Variables Vercel.',
    });
  }

  const { action, email, password, name, refreshToken, newPassword } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();

  try {
    // ── 1. SIGN UP (Daftar Akun Cloud Baru — auto-confirm via Admin API) ──
    if (action === 'signup') {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) {
        return res.status(400).json({ success: false, error: 'Masukkan alamat email yang valid.' });
      }
      if (typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({ success: false, error: 'Kata sandi minimal 8 karakter.' });
      }
      const displayName = String(name || cleanEmail.split('@')[0] || 'Pengguna').trim().slice(0, 60);

      const createResp = await supabaseFetch('/auth/v1/admin/users', {
        method: 'POST',
        useServiceRole: true,
        body: {
          email: cleanEmail,
          password,
          email_confirm: true,
          user_metadata: { name: displayName },
        },
        timeoutMs: 10000,
      });

      const created = await createResp.json().catch(() => ({}));
      if (!createResp.ok) {
        const raw = created.msg || created.message || created.error_description || created.error || '';
        return res.status(createResp.status === 422 ? 409 : createResp.status).json({
          success: false,
          error: mapAuthErrorId(raw, createResp.status),
        });
      }

      const signed = await signInWithPassword(cleanEmail, password);
      return res.status(200).json({
        success: true,
        configured: true,
        isNewAccount: true,
        user: signed.user,
        session: signed.session,
      });
    }

    // ── 2. SIGN IN (Masuk di perangkat mana saja) ─────────────────────────
    if (action === 'signin') {
      if (!cleanEmail || !password) {
        return res.status(400).json({ success: false, error: 'Email dan kata sandi wajib diisi.' });
      }
      const signed = await signInWithPassword(cleanEmail, password);
      return res.status(200).json({
        success: true,
        configured: true,
        user: signed.user,
        session: signed.session,
      });
    }

    // ── 3. REFRESH SESSION ────────────────────────────────────────────────
    if (action === 'refresh') {
      if (!refreshToken) {
        return res.status(400).json({ success: false, error: 'Refresh token tidak tersedia.' });
      }
      const resp = await supabaseFetch('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        useServiceRole: false,
        body: { refresh_token: String(refreshToken) },
        timeoutMs: 10000,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.access_token) {
        return res.status(401).json({
          success: false,
          expired: true,
          error: 'Sesi Cloud berakhir. Silakan masuk ulang.',
        });
      }
      return res.status(200).json({
        success: true,
        user: {
          id: String(data.user?.id || ''),
          email: String(data.user?.email || '').toLowerCase(),
          name: String(data.user?.user_metadata?.name || data.user?.email?.split('@')[0] || 'Pengguna'),
        },
        session: {
          access_token: data.access_token,
          refresh_token: data.refresh_token || refreshToken,
          expires_at: data.expires_at
            ? Number(data.expires_at) * 1000
            : (Date.now() + (Number(data.expires_in) || 3600) * 1000),
        },
      });
    }

    // ── 4. CHANGE PASSWORD ────────────────────────────────────────────────
    if (action === 'change_password') {
      const authUser = await verifySupabaseUserFromRequest(req);
      if (!authUser) {
        return res.status(401).json({ success: false, error: 'Sesi Cloud tidak valid. Masuk ulang terlebih dahulu.' });
      }
      if (typeof newPassword !== 'string' || newPassword.length < 8) {
        return res.status(400).json({ success: false, error: 'Kata sandi baru minimal 8 karakter.' });
      }
      const updResp = await supabaseFetch(`/auth/v1/admin/users/${encodeURIComponent(authUser.id)}`, {
        method: 'PUT',
        useServiceRole: true,
        body: { password: newPassword },
        timeoutMs: 10000,
      });
      if (!updResp.ok) {
        const errData = await updResp.json().catch(() => ({}));
        return res.status(updResp.status).json({
          success: false,
          error: mapAuthErrorId(errData.msg || errData.message, updResp.status),
        });
      }
      return res.status(200).json({ success: true });
    }

    return res.status(400).json({ success: false, error: 'Aksi tidak dikenali.' });
  } catch (err) {
    console.error('[CloudAuth Error]:', err);
    return res.status(err.statusCode || 500).json({
      success: false,
      error: err.message || 'Terjadi kesalahan pada autentikasi Cloud.',
    });
  }
}
