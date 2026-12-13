-- ============================================================================
-- NutriTrack PRO – Supabase All-in-One Cloud Schema
-- Mencakup:
--   1. Penyimpanan seluruh data pengguna lintas-perangkat (nutritrack_user_state)
--   2. Langganan & jadwal Notifikasi Layar Kunci 24 Jam (nutritrack_push_subscriptions)
--   3. Metadata sistem cron & health check (nutritrack_meta)
--   4. Bucket Storage publik untuk foto makanan & resep (nutritrack-images)
--
-- Cara menjalankan:
--   Buka Supabase Dashboard -> SQL Editor -> New Query -> tempel seluruh isi file ini -> klik Run.
--   Aman dijalankan berulang kali (idempotent).
-- ============================================================================

-- 1. Tabel State Pengguna (Journal, Air, Berat, Olahraga, Resep, Food DB, Target, Pengaturan)
CREATE TABLE IF NOT EXISTS public.nutritrack_user_state (
  user_id UUID PRIMARY KEY,
  email TEXT NOT NULL,
  display_name TEXT DEFAULT '',
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  revision BIGINT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nutritrack_user_state_email
  ON public.nutritrack_user_state (email);

-- 2. Tabel Langganan Web Push 24 Jam (Apple APNs / Google FCM)
CREATE TABLE IF NOT EXISTS public.nutritrack_push_subscriptions (
  device_id TEXT PRIMARY KEY,
  user_id UUID NULL,
  endpoint TEXT NOT NULL UNIQUE,
  subscription_json JSONB NOT NULL,
  schedule_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  timezone TEXT NOT NULL DEFAULT 'Asia/Jakarta',
  tz_offset_min INTEGER NOT NULL DEFAULT 420,
  today_status_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  sent_log_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  user_name TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_pushed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_nutritrack_push_subs_user_id
  ON public.nutritrack_push_subscriptions (user_id);

-- 3. Tabel Metadata Sistem (Status Cron Terakhir)
CREATE TABLE IF NOT EXISTS public.nutritrack_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Aktifkan Row Level Security (RLS) & berikan izin akses tabel untuk service_role
--    Akses dilakukan aman melalui Vercel Serverless API dengan Service Role setelah verifikasi JWT pengguna.
ALTER TABLE public.nutritrack_user_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nutritrack_push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nutritrack_meta ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO service_role, authenticated;
GRANT ALL ON TABLE public.nutritrack_user_state TO service_role;
GRANT ALL ON TABLE public.nutritrack_push_subscriptions TO service_role;
GRANT ALL ON TABLE public.nutritrack_meta TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.nutritrack_user_state TO authenticated;

-- Kebijakan opsional untuk akses langsung terautentikasi milik user sendiri pada tabel user_state
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'nutritrack_user_state' AND policyname = 'Users read own state'
  ) THEN
    CREATE POLICY "Users read own state"
      ON public.nutritrack_user_state
      FOR SELECT
      USING (auth.uid() = user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'nutritrack_user_state' AND policyname = 'Users upsert own state'
  ) THEN
    CREATE POLICY "Users upsert own state"
      ON public.nutritrack_user_state
      FOR ALL
      USING (auth.uid() = user_id)
      WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;

-- 5. Bucket Storage Publik untuk Foto Makanan & Resep (1 GB Gratis di Supabase)
DO $$
BEGIN
  INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  VALUES (
    'nutritrack-images',
    'nutritrack-images',
    TRUE,
    5242880,
    ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif']
  )
  ON CONFLICT (id) DO UPDATE SET public = TRUE;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'Public read nutritrack-images'
  ) THEN
    CREATE POLICY "Public read nutritrack-images"
      ON storage.objects
      FOR SELECT
      USING (bucket_id = 'nutritrack-images');
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;
