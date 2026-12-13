/**
 * NutriTrack – Cloud Food Image Upload Endpoint (Supabase Storage)
 * Endpoint: POST /api/cloud-image
 *
 * Mengunggah foto makanan/resep (data URL base64) ke Supabase Storage
 * bucket 'nutritrack-images' dan mengembalikan URL HTTPS publik yang ringan
 * agar foto ikut sinkron otomatis di seluruh perangkat tanpa membebani localStorage.
 */
import {
  STORAGE_BUCKET,
  getSupabaseConfig,
  supabaseFetch,
  verifySupabaseUserFromRequest,
  ensureImageBucketExists,
} from '../lib/supabaseClient.js';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '5mb',
    },
  },
};

const ALLOWED_MIMES = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  const cfg = getSupabaseConfig();
  if (!cfg.configured) {
    return res.status(200).json({ ok: false, configured: false });
  }

  const authUser = await verifySupabaseUserFromRequest(req);
  if (!authUser) {
    return res.status(401).json({ ok: false, error: 'Sesi Cloud tidak valid.' });
  }

  try {
    const { imageId, dataUrl } = req.body || {};
    if (!imageId || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return res.status(400).json({ ok: false, error: 'Format gambar tidak valid.' });
    }

    const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) {
      return res.status(400).json({ ok: false, error: 'Data URL base64 tidak valid.' });
    }

    const mime = match[1].toLowerCase();
    const ext = ALLOWED_MIMES[mime];
    if (!ext) {
      return res.status(400).json({ ok: false, error: 'Tipe gambar tidak didukung.' });
    }

    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > 4 * 1024 * 1024) {
      return res.status(413).json({ ok: false, error: 'Ukuran gambar melebihi 4 MB.' });
    }

    await ensureImageBucketExists();

    const safeId = String(imageId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || ('img_' + Date.now());
    const objectPath = `${authUser.id}/${safeId}.${ext}`;

    const uploadResp = await supabaseFetch(`/storage/v1/object/${STORAGE_BUCKET}/${objectPath}`, {
      method: 'POST',
      useServiceRole: true,
      rawBody: true,
      body: buf,
      headers: {
        'Content-Type': mime,
        'x-upsert': 'true',
        'cache-control': '31536000',
      },
      timeoutMs: 15000,
    });

    if (!uploadResp.ok) {
      const errText = await uploadResp.text().catch(() => '');
      return res.status(uploadResp.status).json({
        ok: false,
        error: 'Gagal unggah foto ke Supabase Storage: ' + errText.slice(0, 160),
      });
    }

    const publicUrl = `${cfg.url}/storage/v1/object/public/${STORAGE_BUCKET}/${objectPath}`;
    return res.status(200).json({
      ok: true,
      url: publicUrl,
      path: objectPath,
    });
  } catch (err) {
    console.error('[CloudImage Error]:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Gagal unggah foto.' });
  }
}
