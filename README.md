# NutriLens — Multi-User AI Calorie Tracker (GitHub Pages + Supabase)

Host the frontend free on **GitHub Pages** (no watermark) and store all 10 user profiles, settings, goals, meal logs, planners, and grocery lists in **Supabase** (free tier), while keeping your single **Gemini API key** safely hidden on the server.

## Files Included
- `index.html` — Main app page (PWA/Home Screen ready, mobile top tabs, live camera)
- `styles.css` — Theme and animations
- `config.js` — Paste your Supabase Project URL and Anon Key here
- `app.js` — Full app logic (auto-syncs every user's settings & meals to Supabase, with local fallback if unconfigured)
- `supabase/schema.sql` — Postgres tables, bcrypt password hashing, 30-day session tokens, and Admin/User RPCs
- `supabase/functions/analyze-meal/index.ts` — Secure server proxy for Gemini 3.8 Flash photo & text meal analysis

---

## 5-Minute Setup Guide

### Step 1 — Set up Supabase Database (Free)
1. Go to [supabase.com](https://supabase.com), sign in, and click **New Project**.
2. Open **SQL Editor** (left sidebar) → **New Query**.
3. Copy and paste the entire contents of `supabase/schema.sql` and click **Run**.

### Step 2 — Deploy the Secure Gemini Edge Function
1. In your Supabase dashboard, go to **Edge Functions** → **Deploy a new function** (or **Create a new function**).
2. Name it exactly: `analyze-meal`
3. Paste the contents of `supabase/functions/analyze-meal/index.ts` and click **Deploy**.
4. In **Edge Functions** → **Secrets** (or **Project Settings → Edge Functions**), add a secret:
   - Name: `GEMINI_API_KEY`
   - Value: your Google AI Studio Gemini API key
5. *(Note: `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are injected automatically by Supabase.)*

### Step 3 — Connect `config.js` & Push to GitHub Pages
1. In Supabase, go to **Project Settings → API** and copy your **Project URL** and **anon / public key**.
2. Open `config.js` and paste them into `SUPABASE_URL` and `SUPABASE_ANON_KEY` (leave `GEMINI_PROXY_URL` blank).
3. Create a public GitHub repo (e.g. `nutrilens`), upload `index.html`, `styles.css`, `config.js`, and `app.js` (and `supabase/` if you want a backup).
4. Go to **Settings → Pages**, choose Branch `main` and `/ (root)`, and click **Save**.

### Step 4 — First Login & Adding Users
1. Open your GitHub Pages URL (`https://<your-username>.github.io/nutrilens/`).
2. Create your **Admin** profile and password once.
3. Open the **Admin** tab to create up to 9 more users (10 total).
4. Share your GitHub Pages link with everyone — each person opens it on their own phone, sees the profile picker right away, logs in with their password, and taps **Add to Home Screen**!
