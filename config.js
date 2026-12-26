// NutriLens Cloud Configuration
// 1. Create a free project at https://supabase.com
// 2. Paste your Project URL and Publishable / Anon Key below (safe for public GitHub repos)
// 3. NEVER put your Gemini API key in this file — store GEMINI_API_KEY as a Supabase Edge Function Secret!

window.NUTRILENS_CONFIG = {
  SUPABASE_URL: '',        // e.g. 'https://abcdefghijkl.supabase.co'
  SUPABASE_ANON_KEY: '',   // e.g. 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...'
  // Optional: leave blank to automatically use `${SUPABASE_URL}/functions/v1/analyze-meal`
  GEMINI_PROXY_URL: ''
};
