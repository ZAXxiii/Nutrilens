(() => {
      const DB_KEY = 'nutrilens_multiuser_db_v3';
      const LEGACY_STATE_KEY = 'nutrilens_state_v2';
      const LEGACY_API_KEY = 'nutrilens_gemini_api_key';
      const MAX_USERS = 100;

      // ==================== SUPABASE CLOUD BACKEND BRIDGE ====================
      const CFG = window.NUTRILENS_CONFIG || {};
      const SB_URL = (CFG.SUPABASE_URL || '').trim().replace(/\/+$/, '');
      const SB_KEY = (CFG.SUPABASE_ANON_KEY || '').trim();
      const CLOUD_ENABLED = !!(SB_URL && SB_KEY);
      const PROXY_URL = (CFG.GEMINI_PROXY_URL || '').trim() || (SB_URL ? `${SB_URL}/functions/v1/analyze-meal` : '');
      const SESSION_TOKEN_KEY = 'nutrilens_cloud_session_token';

      let cloudToken = null;
      let cloudProfiles = [];
      let cloudAuthUser = null;
      let cloudViewUser = null;
      let cloudUserData = null;
      const PENDING_CLOUD_SAVE_KEY = 'nutrilens_pending_cloud_save_v1';
      let cloudAdminUsers = [];
      let cloudSaveTimer = null;
      let cloudSaveInFlight = false;
      let cloudSaveDirty = false;
      let cloudSaveRevision = 0;

      try { cloudToken = localStorage.getItem(SESSION_TOKEN_KEY) || null; } catch (e) {}

      async function sbRpc(fnName, params = {}) {
        const res = await fetch(`${SB_URL}/rest/v1/rpc/${fnName}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'apikey': SB_KEY,
            'Authorization': `Bearer ${SB_KEY}`
          },
          body: JSON.stringify(params)
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) {}
        if (!res.ok) {
          throw new Error(data?.message || data?.error || data?.hint || `Database error (${res.status})`);
        }
        return data;
      }

      function getActiveCloudTargetId() {
        return (cloudViewUser && cloudAuthUser && cloudViewUser.id !== cloudAuthUser.id)
          ? cloudViewUser.id : null;
      }

      function sanitizeUserDataBlobs(dataObj) {
        if (!dataObj || typeof dataObj !== 'object') return dataObj;
        const stripOversized = (arr) => {
          if (!Array.isArray(arr)) return;
          for (let i = 0; i < arr.length; i++) {
            const it = arr[i];
            if (it && typeof it.image === 'string' && it.image.length > 15000) {
              delete it.image;
            }
          }
        };
        stripOversized(dataObj.logs);
        stripOversized(dataObj.library);
        return dataObj;
      }

      function writePendingCloudSnapshot() {
        sanitizeUserDataBlobs(cloudUserData);
        if (!CLOUD_ENABLED || !cloudUserData) return;
        const userId = (cloudViewUser && cloudViewUser.id) || (cloudAuthUser && cloudAuthUser.id);
        if (!userId) return;
        try {
          localStorage.setItem(PENDING_CLOUD_SAVE_KEY, JSON.stringify({
            userId,
            targetId: getActiveCloudTargetId(),
            savedAt: Date.now(),
            data: cloudUserData
          }));
        } catch (e) {}
      }

      function clearPendingCloudSnapshot(expectedUserId) {
        try {
          if (!expectedUserId) {
            localStorage.removeItem(PENDING_CLOUD_SAVE_KEY);
            return;
          }
          const raw = localStorage.getItem(PENDING_CLOUD_SAVE_KEY);
          if (!raw) return;
          const parsed = JSON.parse(raw);
          if (parsed && parsed.userId === expectedUserId) {
            localStorage.removeItem(PENDING_CLOUD_SAVE_KEY);
          }
        } catch (e) {}
      }

      function applyPendingCloudSaveIfAny(userId) {
        if (!CLOUD_ENABLED || !userId) return false;
        try {
          const raw = localStorage.getItem(PENDING_CLOUD_SAVE_KEY);
          if (!raw) return false;
          const pending = JSON.parse(raw);
          const ageMs = Date.now() - (Number(pending?.savedAt) || 0);
          if (pending && pending.userId === userId && pending.data && ageMs >= 0 && ageMs < 24 * 60 * 60 * 1000) {
            cloudUserData = { ...createFreshUserData(), ...pending.data };
            return true;
          }
        } catch (e) {}
        return false;
      }

      async function flushCloudSaveNow() {
        if (!CLOUD_ENABLED || !cloudToken || !cloudUserData) return;
        if (cloudSaveInFlight) {
          cloudSaveDirty = true;
          return;
        }
        clearTimeout(cloudSaveTimer);
        cloudSaveInFlight = true;
        cloudSaveDirty = false;
        const saveRev = cloudSaveRevision;
        const userId = (cloudViewUser && cloudViewUser.id) || (cloudAuthUser && cloudAuthUser.id);
        const targetId = getActiveCloudTargetId();
        try {
          sanitizeUserDataBlobs(cloudUserData);
          await sbRpc('nl_save_user_data', {
            p_token: cloudToken,
            p_data: cloudUserData,
            p_target_user_id: targetId
          });
          if (cloudSaveRevision === saveRev && !cloudSaveDirty) {
            clearPendingCloudSnapshot(userId);
          }
        } catch (err) {
          console.warn('Cloud save failed, will retry:', err.message);
          if (typeof showToast === 'function') {
            showToast('Sync delayed — retrying save automatically...', 'error');
          }
          cloudSaveDirty = true;
          clearTimeout(cloudSaveTimer);
          cloudSaveTimer = setTimeout(() => { flushCloudSaveNow(); }, 2000);
        } finally {
          cloudSaveInFlight = false;
          if (cloudSaveDirty && !cloudSaveTimer) {
            flushCloudSaveNow();
          } else if (cloudSaveDirty && cloudSaveRevision > saveRev) {
            clearTimeout(cloudSaveTimer);
            cloudSaveTimer = null;
            flushCloudSaveNow();
          }
        }
      }

      function flushCloudSaveKeepalive() {
        if (!CLOUD_ENABLED || !cloudToken || !cloudUserData) return;
        const hasPending = (() => {
          try { return !!localStorage.getItem(PENDING_CLOUD_SAVE_KEY); } catch (e) { return false; }
        })();
        if (!hasPending && !cloudSaveDirty && !cloudSaveInFlight) return;
        writePendingCloudSnapshot();
        try {
          const payload = JSON.stringify({
            p_token: cloudToken,
            p_data: cloudUserData,
            p_target_user_id: getActiveCloudTargetId()
          });
          if (payload.length <= 60000) {
            fetch(`${SB_URL}/rest/v1/rpc/nl_save_user_data`, {
              method: 'POST',
              keepalive: true,
              headers: {
                'Content-Type': 'application/json',
                'apikey': SB_KEY,
                'Authorization': `Bearer ${SB_KEY}`
              },
              body: payload
            }).catch(() => {});
          }
        } catch (e) {}
      }

      function scheduleCloudSave() {
        if (!CLOUD_ENABLED || !cloudToken || !cloudUserData) return;
        cloudSaveRevision += 1;
        writePendingCloudSnapshot();
        if (cloudSaveInFlight) {
          cloudSaveDirty = true;
          return;
        }
        clearTimeout(cloudSaveTimer);
        cloudSaveTimer = null;
        flushCloudSaveNow();
      }

      window.addEventListener('pagehide', flushCloudSaveKeepalive);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushCloudSaveKeepalive();
      });
      window.addEventListener('online', () => {
        if (cloudSaveDirty) flushCloudSaveNow();
      });


      const AVATAR_COLORS = ['#059669', '#0284c7', '#7c3aed', '#db2777', '#ea580c', '#0d9488', '#4f46e5', '#b45309'];
      const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      const DAY_NAMES = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };
      const SLOTS = [
        { key: 'breakfast', label: 'Breakfast', icon: 'sunrise', color: 'amber' },
        { key: 'lunch', label: 'Lunch', icon: 'sun', color: 'emerald' },
        { key: 'dinner', label: 'Dinner', icon: 'moon', color: 'indigo' },
        { key: 'snack', label: 'Snacks', icon: 'apple', color: 'rose' }
      ];

      const DEFAULT_LIBRARY = [];
      const THEME_STORAGE_KEY = 'nutrilens_theme_mode';
      const ACCENT_STORAGE_KEY = 'nutrilens_accent_v1';
      const CARD_STYLE_STORAGE_KEY = 'nutrilens_card_style_v1';
      const FONT_SIZE_STORAGE_KEY = 'nutrilens_font_size_v1';
      const DISMISSED_ANN_KEY = 'nutrilens_dismissed_ann_v1';
      let globalAnnouncementText = '';
      let globalDailyScanLimit = 0;
      const celebratedGoals = new Set();
      let goalBurstReady = false;
      const ACCENT_PRESETS = [
        { id: 'emerald', name: 'Emerald', hex: '#059669' },
        { id: 'ocean', name: 'Ocean Blue', hex: '#2563eb' },
        { id: 'violet', name: 'Violet', hex: '#7c3aed' },
        { id: 'rose', name: 'Rose', hex: '#e11d48' },
        { id: 'amber', name: 'Sunset Amber', hex: '#d97706' },
        { id: 'teal', name: 'Teal', hex: '#0d9488' },
        { id: 'indigo', name: 'Indigo', hex: '#4f46e5' },
        { id: 'slate', name: 'Graphite', hex: '#334155' }
      ];

      // Per-base nutrition database for Auto-Calculated Custom Meals
      const HOME_INGREDIENT_DB = [
        { name: 'Paneer', base: 100, unit: 'g', cal: 265, p: 18, c: 3.5, f: 20, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Soya chunks (dry)', base: 100, unit: 'g', cal: 345, p: 52, c: 33, f: 0.5, fib: 13, cat: 'Dairy & Protein' },
        { name: 'Whole egg', base: 1, unit: 'pcs', cal: 72, p: 6.3, c: 0.4, f: 5, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Egg white', base: 1, unit: 'pcs', cal: 17, p: 3.6, c: 0.2, f: 0, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Chicken breast', base: 100, unit: 'g', cal: 165, p: 31, c: 0, f: 3.6, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Curd (dahi)', base: 100, unit: 'g', cal: 62, p: 3.5, c: 4.5, f: 3.3, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Milk (full cream)', base: 100, unit: 'ml', cal: 64, p: 3.2, c: 4.8, f: 3.6, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Milk (toned)', base: 100, unit: 'ml', cal: 58, p: 3, c: 4.7, f: 3, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Cheese slice', base: 1, unit: 'pcs', cal: 66, p: 4, c: 1, f: 5, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Whey protein', base: 1, unit: 'scoop', cal: 120, p: 24, c: 3, f: 1.5, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Rolled oats', base: 100, unit: 'g', cal: 380, p: 13.5, c: 67, f: 6.5, fib: 10, cat: 'Grains & Pulses' },
        { name: 'Whole wheat roti', base: 1, unit: 'pcs', cal: 85, p: 3, c: 16, f: 1, fib: 2.5, cat: 'Grains & Pulses' },
        { name: 'Whole wheat atta', base: 100, unit: 'g', cal: 340, p: 12, c: 70, f: 2, fib: 11, cat: 'Grains & Pulses' },
        { name: 'Cooked rice', base: 100, unit: 'g', cal: 130, p: 2.7, c: 28, f: 0.3, fib: 0.4, cat: 'Grains & Pulses' },
        { name: 'Cooked yellow dal', base: 100, unit: 'g', cal: 105, p: 6.5, c: 17, f: 1.2, fib: 4, cat: 'Grains & Pulses' },
        { name: 'Bread slice', base: 1, unit: 'pcs', cal: 70, p: 2.5, c: 13, f: 1, fib: 1, cat: 'Grains & Pulses' },
        { name: 'Poha (dry)', base: 100, unit: 'g', cal: 360, p: 6.5, c: 77, f: 1.2, fib: 2.5, cat: 'Grains & Pulses' },
        { name: 'Roasted chana', base: 100, unit: 'g', cal: 365, p: 22, c: 58, f: 5, fib: 16, cat: 'Grains & Pulses' },
        { name: 'Moong sprouts', base: 100, unit: 'g', cal: 105, p: 7.5, c: 19, f: 0.4, fib: 7.5, cat: 'Produce' },
        { name: 'Banana', base: 1, unit: 'pcs', cal: 105, p: 1.3, c: 27, f: 0.3, fib: 3, cat: 'Produce' },
        { name: 'Boiled potato', base: 100, unit: 'g', cal: 87, p: 2, c: 20, f: 0.1, fib: 1.8, cat: 'Produce' },
        { name: 'Onion', base: 1, unit: 'pcs', cal: 28, p: 0.8, c: 6.5, f: 0.1, fib: 1.2, cat: 'Produce' },
        { name: 'Tomato', base: 1, unit: 'pcs', cal: 18, p: 0.9, c: 3.9, f: 0.2, fib: 1.2, cat: 'Produce' },
        { name: 'Cucumber', base: 1, unit: 'pcs', cal: 24, p: 1, c: 5.5, f: 0.2, fib: 1, cat: 'Produce' },
        { name: 'Peanut butter', base: 1, unit: 'tbsp', cal: 96, p: 4, c: 3, f: 8, fib: 1, cat: 'Pantry & Spices' },
        { name: 'Roasted peanuts', base: 100, unit: 'g', cal: 570, p: 25, c: 18, f: 49, fib: 8, cat: 'Pantry & Spices' },
        { name: 'Almonds', base: 100, unit: 'g', cal: 580, p: 21, c: 22, f: 50, fib: 12, cat: 'Pantry & Spices' },
        { name: 'Butter', base: 1, unit: 'tsp', cal: 36, p: 0, c: 0, f: 4, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Ghee', base: 1, unit: 'tsp', cal: 45, p: 0, c: 0, f: 5, fib: 0, cat: 'Dairy & Protein' },
        { name: 'Cooking oil', base: 1, unit: 'tsp', cal: 45, p: 0, c: 0, f: 5, fib: 0, cat: 'Pantry & Spices' },
        { name: 'Honey / Sugar', base: 1, unit: 'tsp', cal: 21, p: 0, c: 5.5, f: 0, fib: 0, cat: 'Pantry & Spices' }
      ];

      function applyTheme(mode, persist = false) {
        const isDark = mode === 'dark';
        document.documentElement.classList.toggle('dark', isDark);
        try { localStorage.setItem(THEME_STORAGE_KEY, isDark ? 'dark' : 'light'); } catch (e) {}
        const hdrBtn = document.getElementById('themeToggleBtn');
        if (hdrBtn) {
          hdrBtn.innerHTML = `<i data-lucide="${isDark ? 'sun' : 'moon'}" class="w-4 h-4"></i>`;
          hdrBtn.title = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
        }
        const authBtn = document.getElementById('authThemeToggleBtn');
        if (authBtn) {
          authBtn.innerHTML = `<i data-lucide="${isDark ? 'sun' : 'moon'}" class="w-4 h-4"></i>`;
          authBtn.title = isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode';
        }
        const accBtn = document.getElementById('accountThemeToggleBtn');
        if (accBtn) {
          accBtn.innerHTML = `<i data-lucide="${isDark ? 'sun' : 'moon'}" class="w-3.5 h-3.5"></i> <span id="accountThemeLabel">${isDark ? 'Light Mode' : 'Dark Mode'}</span>`;
        }
        if (persist && getLoggedInUser()) {
          const d = getUserData();
          if (!d.ui) d.ui = {};
          d.ui.theme = isDark ? 'dark' : 'light';
          saveDB();
        }
        if (window.lucide) lucide.createIcons();
      }

      function hexToRgbTuple(hex) {
        const clean = String(hex || '#059669').replace('#', '').trim();
        const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean.padEnd(6, '0').slice(0, 6);
        const n = parseInt(full, 16);
        if (Number.isNaN(n)) return [5, 150, 105];
        return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      }
      function mixRgb(rgb, target, weight) {
        const w = Math.max(0, Math.min(1, weight));
        const r = Math.round(rgb[0] * (1 - w) + target[0] * w);
        const g = Math.round(rgb[1] * (1 - w) + target[1] * w);
        const b = Math.round(rgb[2] * (1 - w) + target[2] * w);
        return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`;
      }
      function getActiveAccentHex() {
        const rootVal = getComputedStyle(document.documentElement).getPropertyValue('--ac-600').trim();
        return rootVal || '#059669';
      }
      function applyAccentTheme(hexInput, persist = false) {
        const hex = /^#[0-9a-fA-F]{6}$/.test(String(hexInput || '')) ? String(hexInput).toLowerCase() : '#059669';
        const rgb = hexToRgbTuple(hex);
        const root = document.documentElement.style;
        root.setProperty('--ac-50', mixRgb(rgb, [255, 255, 255], 0.90));
        root.setProperty('--ac-100', mixRgb(rgb, [255, 255, 255], 0.80));
        root.setProperty('--ac-200', mixRgb(rgb, [255, 255, 255], 0.62));
        root.setProperty('--ac-300', mixRgb(rgb, [255, 255, 255], 0.42));
        root.setProperty('--ac-500', mixRgb(rgb, [255, 255, 255], 0.14));
        root.setProperty('--ac-600', hex);
        root.setProperty('--ac-700', mixRgb(rgb, [0, 0, 0], 0.12));
        root.setProperty('--ac-800', mixRgb(rgb, [0, 0, 0], 0.25));
        root.setProperty('--ac-900', mixRgb(rgb, [0, 0, 0], 0.38));
        root.setProperty('--ac-dark-text', mixRgb(rgb, [255, 255, 255], 0.36));
        root.setProperty('--ac-dark-text-soft', mixRgb(rgb, [255, 255, 255], 0.56));
        root.setProperty('--ac-rgb', `${rgb[0]}, ${rgb[1]}, ${rgb[2]}`);

        try { localStorage.setItem(ACCENT_STORAGE_KEY, hex); } catch (e) {}

        const matched = ACCENT_PRESETS.find(p => p.hex.toLowerCase() === hex);
        const nameEl = document.getElementById('accentThemeName');
        if (nameEl) nameEl.textContent = matched ? matched.name : `Custom (${hex.toUpperCase()})`;
        const picker = document.getElementById('customAccentColorInput');
        if (picker) picker.value = hex;

        renderAccentSwatches(hex);

        if (persist && getLoggedInUser()) {
          const d = getUserData();
          if (!d.ui) d.ui = {};
          d.ui.accent = hex;
          saveDB();
        }
        if (activeTab === 'today' && getLoggedInUser()) {
          const ring = document.getElementById('calorieRing');
          if (ring && ring.getAttribute('stroke') !== '#e11d48' && ring.getAttribute('stroke') !== '#f59e0b') {
            ring.setAttribute('stroke', hex);
          }
        }
      }
      function renderAccentSwatches(currentHex) {
        const wrap = document.getElementById('accentColorSwatches');
        if (!wrap) return;
        const active = String(currentHex || '#059669').toLowerCase();
        wrap.innerHTML = ACCENT_PRESETS.map(p => {
          const isSel = p.hex.toLowerCase() === active;
          return `
            <button type="button" data-accent-hex="${p.hex}" title="${p.name}" aria-label="${p.name} theme"
              class="w-8 h-8 rounded-full flex items-center justify-center transition-transform hover:scale-105 ${isSel ? 'ring-2 ring-offset-2 ring-slate-900 scale-105 shadow-md' : 'shadow-sm'}"
              style="background:${p.hex}">
              ${isSel ? '<i data-lucide="check" class="w-4 h-4 text-white"></i>' : ''}
            </button>
          `;
        }).join('');
        wrap.querySelectorAll('[data-accent-hex]').forEach(btn => {
          btn.addEventListener('click', () => {
            applyAccentTheme(btn.dataset.accentHex, true);
            showToast(`Theme changed to ${btn.title}`);
          });
        });
        if (window.lucide) lucide.createIcons();
      }

      function applyCardStyle(styleName, persist = false) {
        const mode = ['default', 'compact', 'glass'].includes(styleName) ? styleName : 'default';
        document.documentElement.classList.toggle('style-compact', mode === 'compact');
        document.documentElement.classList.toggle('style-glass', mode === 'glass');
        try { localStorage.setItem(CARD_STYLE_STORAGE_KEY, mode); } catch (e) {}
        document.querySelectorAll('.card-style-btn').forEach(btn => {
          const active = btn.dataset.cardStyle === mode;
          btn.className = active
            ? 'card-style-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all bg-white text-slate-900 shadow-sm'
            : 'card-style-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold transition-all text-slate-600';
        });
        if (persist && getLoggedInUser()) {
          const d = getUserData();
          if (!d.ui) d.ui = {};
          d.ui.cardStyle = mode;
          saveDB();
        }
      }

      function applyFontSize(sizeName, persist = false) {
        const mode = sizeName === 'large' ? 'large' : 'normal';
        document.documentElement.classList.toggle('text-scale-lg', mode === 'large');
        try { localStorage.setItem(FONT_SIZE_STORAGE_KEY, mode); } catch (e) {}
        document.querySelectorAll('.font-size-btn').forEach(btn => {
          const active = btn.dataset.fontSize === mode;
          btn.className = active
            ? 'font-size-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition-all bg-white text-slate-900 shadow-sm'
            : 'font-size-btn flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold transition-all text-slate-600';
        });
        if (persist && getLoggedInUser()) {
          const d = getUserData();
          if (!d.ui) d.ui = {};
          d.ui.fontSize = mode;
          saveDB();
        }
      }

      function animateCount(el, toVal, formatFn = v => Math.round(v).toLocaleString()) {
        if (!el) return;
        const targetNum = Number(toVal) || 0;
        const prevRaw = el.dataset.animVal;
        if (prevRaw === undefined || prevRaw === '') {
          el.dataset.animVal = String(targetNum);
          el.textContent = formatFn(targetNum);
          return;
        }
        const fromNum = Number(prevRaw);
        if (!Number.isFinite(fromNum) || Math.round(fromNum) === Math.round(targetNum)) {
          el.dataset.animVal = String(targetNum);
          el.textContent = formatFn(targetNum);
          return;
        }
        el.dataset.animVal = String(targetNum);
        const start = performance.now();
        const dur = 360;
        function step(now) {
          const t = Math.min(1, (now - start) / dur);
          const eased = 1 - Math.pow(1 - t, 3);
          el.textContent = formatFn(fromNum + (targetNum - fromNum) * eased);
          if (t < 1) requestAnimationFrame(step);
          else el.textContent = formatFn(targetNum);
        }
        requestAnimationFrame(step);
      }

      function launchGoalBurst(anchorEl, baseColor) {
        const rect = anchorEl ? anchorEl.getBoundingClientRect() : { left: window.innerWidth / 2, top: window.innerHeight / 3, width: 0, height: 0 };
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const palette = [baseColor || getActiveAccentHex(), '#34d399', '#38bdf8', '#fbbf24', '#f472b6'];
        for (let i = 0; i < 18; i++) {
          const dot = document.createElement('span');
          dot.className = 'goal-confetti-dot';
          const angle = (Math.PI * 2 * i) / 18 + (Math.random() - 0.5) * 0.25;
          const dist = 48 + Math.random() * 58;
          dot.style.left = `${cx}px`;
          dot.style.top = `${cy}px`;
          dot.style.background = palette[i % palette.length];
          dot.style.setProperty('--dx', `${Math.round(Math.cos(angle) * dist)}px`);
          dot.style.setProperty('--dy', `${Math.round(Math.sin(angle) * dist)}px`);
          document.body.appendChild(dot);
          setTimeout(() => dot.remove(), 860);
        }
      }

      try {
        const savedCardStyle = localStorage.getItem(CARD_STYLE_STORAGE_KEY);
        if (savedCardStyle) applyCardStyle(savedCardStyle, false);
        const savedFontSize = localStorage.getItem(FONT_SIZE_STORAGE_KEY);
        if (savedFontSize) applyFontSize(savedFontSize, false);
        const savedAccent = localStorage.getItem(ACCENT_STORAGE_KEY);
        if (savedAccent) applyAccentTheme(savedAccent, false);
        const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
        if (savedTheme === 'dark') document.documentElement.classList.add('dark');
      } catch (e) {}

      const MEAL_CATEGORIES = [
        { key: 'high-protein', label: 'High Protein', subtitle: '29g–37g protein · simple 1-pan or no-cook home meals', badge: 'bg-sky-100 text-sky-800', dot: 'bg-sky-500' },
        { key: 'low-cal-high-macros', label: 'Low Cal · High Macros', subtitle: 'Under 300 kcal · packed with protein & fiber', badge: 'bg-emerald-100 text-emerald-800', dot: 'bg-emerald-500' },
        { key: 'high-carbs', label: 'High Carbs', subtitle: '65g–104g clean carbs · energy & workout recovery', badge: 'bg-amber-100 text-amber-800', dot: 'bg-amber-500' },
        { key: 'high-fat', label: 'High Fat', subtitle: '33g–41g healthy fats · quick calorie-dense meals', badge: 'bg-rose-100 text-rose-800', dot: 'bg-rose-500' },
        { key: 'high-calories', label: 'High Calories', subtitle: '770–820 kcal · easy bulking & weight-gain meals', badge: 'bg-violet-100 text-violet-800', dot: 'bg-violet-500' }
      ];

      // 16-year-old-friendly home-cookable meals (basic home ingredients & 1 pan/pot/tawa/bowl)
      const HOME_CATEGORY_MEALS = [
        // ---- HIGH PROTEIN ----
        {
          id: 'home_hp_soya', category: 'high-protein', name: 'Soya Chunks Bhurji Stir-Fry',
          slot: 'lunch', veg: true, prep: '12 min · 1 pan',
          serving: '70g dry soya chunks (boiled) + 1 onion + 1 tomato + 1 tsp oil',
          calories: 332, protein: 37, carbs: 33, fat: 6, fiber: 11,
          ingredients: [
            ['Soya chunks (dry)', '70g', 'Dairy & Protein'],
            ['Onion', '1 medium', 'Produce'],
            ['Tomato', '1 medium', 'Produce'],
            ['Cooking oil', '1 tsp', 'Pantry & Spices']
          ]
        },
        {
          id: 'home_hp_eggbhurji', category: 'high-protein', name: '4-Egg Masala Bhurji & 2 Toast',
          slot: 'breakfast', veg: false, prep: '10 min · 1 pan',
          serving: '4 whole eggs + 2 bread slices + onion, tomato + 1 tsp oil',
          calories: 498, protein: 30, carbs: 33, fat: 27, fiber: 3,
          ingredients: [
            ['Eggs', '4 whole', 'Dairy & Protein'],
            ['Bread slices', '2 slices', 'Grains & Pulses'],
            ['Onion & tomato', '1 small each', 'Produce'],
            ['Oil or butter', '1 tsp', 'Pantry & Spices']
          ]
        },
        {
          id: 'home_hp_paneer', category: 'high-protein', name: 'Tawa Paneer Bhurji (180g)',
          slot: 'dinner', veg: true, prep: '10 min · 1 pan',
          serving: '180g crumbled paneer + 1 onion + 1 tomato + 1 tsp oil',
          calories: 552, protein: 34, carbs: 14, fat: 40, fiber: 2,
          ingredients: [
            ['Paneer', '180g', 'Dairy & Protein'],
            ['Onion', '1 medium', 'Produce'],
            ['Tomato', '1 medium', 'Produce'],
            ['Cooking oil', '1 tsp', 'Pantry & Spices']
          ]
        },
        {
          id: 'home_hp_curdchana', category: 'high-protein', name: 'Curd, Paneer & Roasted Chana Bowl',
          slot: 'snack', veg: true, prep: '5 min · no stove',
          serving: '250g curd + 75g paneer cubes + 40g roasted chana + chaat masala',
          calories: 502, protein: 32, carbs: 37, fat: 25, fiber: 6,
          ingredients: [
            ['Curd (dahi)', '250g', 'Dairy & Protein'],
            ['Paneer', '75g', 'Dairy & Protein'],
            ['Roasted chana', '40g', 'Grains & Pulses']
          ]
        },

        // ---- LOW CALORIES, HIGH MACROS ----
        {
          id: 'home_lc_eggwhite', category: 'low-cal-high-macros', name: '5 Egg-White & 1 Whole Egg Omelette',
          slot: 'breakfast', veg: false, prep: '8 min · 1 pan',
          serving: '5 egg whites + 1 whole egg + chopped onion & tomato + 1/2 tsp oil',
          calories: 204, protein: 25, carbs: 7, fat: 8, fiber: 2,
          ingredients: [
            ['Eggs (5 whites + 1 whole)', '6 eggs', 'Dairy & Protein'],
            ['Onion & tomato', '1/2 cup chopped', 'Produce'],
            ['Cooking oil', '1/2 tsp', 'Pantry & Spices']
          ]
        },
        {
          id: 'home_lc_soyachaat', category: 'low-cal-high-macros', name: 'Boiled Soya & Cucumber Chaat',
          slot: 'snack', veg: true, prep: '10 min · 1 pot',
          serving: '50g dry soya chunks (boiled) + 1 cucumber + 1 tomato + lemon',
          calories: 213, protein: 27, carbs: 25, fat: 1, fiber: 9,
          ingredients: [
            ['Soya chunks (dry)', '50g', 'Dairy & Protein'],
            ['Cucumber', '1 medium', 'Produce'],
            ['Tomato & onion', '1 small each', 'Produce'],
            ['Lemon & chaat masala', '1/2 lemon', 'Pantry & Spices']
          ]
        },
        {
          id: 'home_lc_sprouts', category: 'low-cal-high-macros', name: 'Moong Sprouts & Curd Salad',
          slot: 'lunch', veg: true, prep: '5 min · 1 bowl',
          serving: '150g boiled moong sprouts + 150g curd + cucumber, onion, lemon',
          calories: 276, protein: 18, carbs: 40, fat: 6, fiber: 13,
          ingredients: [
            ['Moong sprouts', '150g', 'Produce'],
            ['Curd (dahi)', '150g', 'Dairy & Protein'],
            ['Cucumber & onion', '1 cup chopped', 'Produce'],
            ['Lemon', '1/2 piece', 'Produce']
          ]
        },
        {
          id: 'home_lc_oatsegg', category: 'low-cal-high-macros', name: 'Masala Oats & 2 Boiled Eggs',
          slot: 'dinner', veg: false, prep: '10 min · 1 pot',
          serving: '40g rolled oats cooked in water + 2 boiled eggs + pinch of spices',
          calories: 294, protein: 18, carbs: 28, fat: 13, fiber: 4,
          ingredients: [
            ['Rolled oats', '40g', 'Grains & Pulses'],
            ['Eggs', '2 whole', 'Dairy & Protein'],
            ['Turmeric, salt & pepper', '1/2 tsp', 'Pantry & Spices']
          ]
        },

        // ---- HIGH CARBS ----
        {
          id: 'home_hc_bananaoats', category: 'high-carbs', name: 'Banana Oats Milk Bowl',
          slot: 'breakfast', veg: true, prep: '7 min · 1 pot',
          serving: '60g oats + 200ml milk + 2 medium sliced bananas',
          calories: 558, protein: 16, carbs: 104, fat: 11, fiber: 12,
          ingredients: [
            ['Rolled oats', '60g', 'Grains & Pulses'],
            ['Milk', '200ml', 'Dairy & Protein'],
            ['Bananas', '2 medium', 'Produce']
          ]
        },
        {
          id: 'home_hc_dalchawal', category: 'high-carbs', name: 'Classic Dal Chawal Plate',
          slot: 'lunch', veg: true, prep: '15 min · cooker/pot',
          serving: '250g cooked rice (1.5 cups) + 1.5 bowls yellow dal + 1 tsp ghee',
          calories: 560, protein: 19, carbs: 100, fat: 8, fiber: 8,
          ingredients: [
            ['Cooked rice', '250g (1.5 cups)', 'Grains & Pulses'],
            ['Yellow dal (cooked)', '1.5 bowls', 'Grains & Pulses'],
            ['Ghee', '1 tsp', 'Dairy & Protein'],
            ['Onion & lemon', '1/2 each', 'Produce']
          ]
        },
        {
          id: 'home_hc_poha', category: 'high-carbs', name: 'Kanda Aloo Poha with Peanuts',
          slot: 'breakfast', veg: true, prep: '12 min · 1 pan',
          serving: '80g dry poha + 1 small potato + 1 onion + 15g peanuts + 1 tsp oil',
          calories: 518, protein: 11, carbs: 88, fat: 13, fiber: 6,
          ingredients: [
            ['Poha (flattened rice)', '80g dry', 'Grains & Pulses'],
            ['Potato', '1 small', 'Produce'],
            ['Onion', '1 medium', 'Produce'],
            ['Peanuts', '15g', 'Pantry & Spices'],
            ['Cooking oil', '1 tsp', 'Pantry & Spices']
          ]
        },
        {
          id: 'home_hc_potato', category: 'high-carbs', name: 'Spiced Boiled Potato & Curd Bowl',
          slot: 'snack', veg: true, prep: '15 min · 1 pot',
          serving: '300g boiled potatoes (2 large) + 100g curd + roasted jeera & salt',
          calories: 323, protein: 10, carbs: 65, fat: 4, fiber: 6,
          ingredients: [
            ['Potatoes', '300g (2 large)', 'Produce'],
            ['Curd (dahi)', '100g', 'Dairy & Protein'],
            ['Jeera, salt & chili powder', '1 tsp', 'Pantry & Spices']
          ]
        },

        // ---- HIGH FAT ----
        {
          id: 'home_hf_pbtoast', category: 'high-fat', name: 'Double Peanut Butter & Peanuts Toast',
          slot: 'breakfast', veg: true, prep: '3 min · tawa/no stove',
          serving: '3 tbsp peanut butter (48g) + 15g crushed peanuts + 2 bread slices',
          calories: 513, protein: 21, carbs: 38, fat: 33, fiber: 6,
          ingredients: [
            ['Peanut butter', '3 tbsp (48g)', 'Pantry & Spices'],
            ['Roasted peanuts', '15g', 'Pantry & Spices'],
            ['Bread slices', '2 slices', 'Grains & Pulses']
          ]
        },
        {
          id: 'home_hf_cheeseegg', category: 'high-fat', name: 'Cheesy 3-Egg Butter Omelette',
          slot: 'breakfast', veg: false, prep: '7 min · 1 pan',
          serving: '3 whole eggs + 2 cheese slices (40g) + 1 tbsp butter (14g)',
          calories: 448, protein: 27, carbs: 4, fat: 36, fiber: 0,
          ingredients: [
            ['Eggs', '3 whole', 'Dairy & Protein'],
            ['Cheese slices', '2 slices (40g)', 'Dairy & Protein'],
            ['Butter', '1 tbsp (14g)', 'Dairy & Protein']
          ]
        },
        {
          id: 'home_hf_nutspaneer', category: 'high-fat', name: 'Peanuts, Almonds & Paneer Bowl',
          slot: 'snack', veg: true, prep: '2 min · no stove',
          serving: '40g roasted peanuts + 15g almonds (12 pcs) + 60g paneer cubes',
          calories: 474, protein: 24, carbs: 12, fat: 40, fiber: 5,
          ingredients: [
            ['Roasted peanuts', '40g', 'Pantry & Spices'],
            ['Almonds', '15g (12 pcs)', 'Pantry & Spices'],
            ['Paneer', '60g', 'Dairy & Protein']
          ]
        },
        {
          id: 'home_hf_butterpaneer', category: 'high-fat', name: 'Butter Garlic Tawa Paneer',
          slot: 'dinner', veg: true, prep: '8 min · 1 pan',
          serving: '150g paneer cubes + 1 tbsp butter (14g) + 4 garlic cloves & pepper',
          calories: 498, protein: 28, carbs: 6, fat: 41, fiber: 0,
          ingredients: [
            ['Paneer', '150g', 'Dairy & Protein'],
            ['Butter', '1 tbsp (14g)', 'Dairy & Protein'],
            ['Garlic & black pepper', '4 cloves', 'Produce']
          ]
        },

        // ---- HIGH CALORIES ----
        {
          id: 'home_hcal_shake', category: 'high-calories', name: 'Bulking Banana PB Oats Shake',
          slot: 'breakfast', veg: true, prep: '5 min · mixer/blender',
          serving: '350ml full-cream milk + 2 bananas + 2 tbsp peanut butter (32g) + 50g oats',
          calories: 817, protein: 28, carbs: 111, fat: 32, fiber: 13,
          ingredients: [
            ['Full-cream milk', '350ml', 'Dairy & Protein'],
            ['Bananas', '2 medium', 'Produce'],
            ['Peanut butter', '2 tbsp (32g)', 'Pantry & Spices'],
            ['Rolled oats', '50g', 'Grains & Pulses']
          ]
        },
        {
          id: 'home_hcal_sandwich', category: 'high-calories', name: 'Loaded Paneer Cheese Sandwiches (2)',
          slot: 'lunch', veg: true, prep: '10 min · 1 tawa',
          serving: '4 bread slices + 100g paneer + 2 cheese slices + 1 tbsp butter',
          calories: 802, protein: 36, carbs: 62, fat: 45, fiber: 5,
          ingredients: [
            ['Bread slices', '4 slices', 'Grains & Pulses'],
            ['Paneer', '100g', 'Dairy & Protein'],
            ['Cheese slices', '2 slices (40g)', 'Dairy & Protein'],
            ['Butter', '1 tbsp (14g)', 'Dairy & Protein'],
            ['Onion & tomato', '1 small each', 'Produce']
          ]
        },
        {
          id: 'home_hcal_friedrice', category: 'high-calories', name: 'Egg Fried Rice Power Bowl',
          slot: 'dinner', veg: false, prep: '12 min · 1 pan',
          serving: '250g cooked rice + 3 whole eggs + 1.5 tbsp oil + onion & veggies',
          calories: 771, protein: 28, carbs: 82, fat: 36, fiber: 4,
          ingredients: [
            ['Cooked rice', '250g (1.5 cups)', 'Grains & Pulses'],
            ['Eggs', '3 whole', 'Dairy & Protein'],
            ['Cooking oil', '1.5 tbsp', 'Pantry & Spices'],
            ['Onion & mixed veggies', '1 cup chopped', 'Produce']
          ]
        },
        {
          id: 'home_hcal_paratha', category: 'high-calories', name: '2 Ghee Aloo Parathas, Curd & Paneer',
          slot: 'lunch', veg: true, prep: '20 min · 1 tawa',
          serving: '2 aloo parathas (100g atta, 150g potato, 2 tsp ghee) + 150g curd + 50g paneer',
          calories: 785, protein: 30, carbs: 109, fat: 27, fiber: 14,
          ingredients: [
            ['Whole wheat atta', '100g', 'Grains & Pulses'],
            ['Boiled potatoes', '150g', 'Produce'],
            ['Ghee', '2 tsp (10g)', 'Dairy & Protein'],
            ['Curd (dahi)', '150g', 'Dairy & Protein'],
            ['Paneer', '50g', 'Dairy & Protein']
          ]
        }
      ];

      function classifyMealCategory(m) {
        if (m.category && m.category !== 'auto') return m.category;
        const cal = Number(m.calories) || 0;
        const pro = Number(m.protein) || 0;
        const carb = Number(m.carbs) || 0;
        const fat = Number(m.fat) || 0;
        const fib = Number(m.fiber) || 0;
        if (cal >= 650) return 'high-calories';
        if (cal > 0 && cal <= 320 && (pro >= 16 || fib >= 8)) return 'low-cal-high-macros';
        if (pro >= 24) return 'high-protein';
        if (fat >= 25) return 'high-fat';
        if (carb >= 55) return 'high-carbs';
        return pro >= carb && pro >= fat ? 'high-protein' : 'high-carbs';
      }

      function getAllLibraryMeals() {
        const data = getUserData();
        const custom = (Array.isArray(data.library) ? data.library : []).map(m => ({
          ...m,
          isCustom: true,
          category: classifyMealCategory(m)
        }));
        const builtIn = HOME_CATEGORY_MEALS.map(m => ({ ...m, isCustom: false }));
        return [...custom, ...builtIn];
      }

      // ==================== CRYPTO PASSWORD HASHING ====================
      function randomSalt() {
        const arr = new Uint8Array(12);
        if (window.crypto && crypto.getRandomValues) {
          crypto.getRandomValues(arr);
        } else {
          for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
        }
        return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
      }

      async function hashPassword(password, salt) {
        const input = `${salt}::nutrilens::${password}`;
        if (window.crypto && crypto.subtle && window.TextEncoder) {
          const data = new TextEncoder().encode(input);
          const buf = await crypto.subtle.digest('SHA-256', data);
          return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
        }
        // Fallback deterministic hash if SubtleCrypto is unavailable
        let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
        for (let i = 0; i < input.length; i++) {
          const ch = input.charCodeAt(i);
          h1 = Math.imul(h1 ^ ch, 2654435761);
          h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
      }

      // ==================== DATE & HELPERS ====================
      function formatDateKey(dateObj) {
        const y = dateObj.getFullYear();
        const m = String(dateObj.getMonth() + 1).padStart(2, '0');
        const d = String(dateObj.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
      }
      function shiftDate(key, delta) {
        const [y, m, d] = key.split('-').map(Number);
        const dt = new Date(y, m - 1, d);
        dt.setDate(dt.getDate() + delta);
        return formatDateKey(dt);
      }
      function getTodayKey() { return formatDateKey(new Date()); }
      function getDayAbbrev(dateKey) {
        const [y, m, d] = dateKey.split('-').map(Number);
        return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(y, m - 1, d).getDay()];
      }
      function escapeHtml(str) {
        return String(str || '').replace(/[&<>"']/g, s => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s]));
      }
      function uid(prefix = 'id') {
        return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      }
      function showToast(msg, type = 'success') {
        const wrap = document.getElementById('toastWrap');
        const el = document.createElement('div');
        const cls = type === 'error' ? 'bg-rose-700 text-white' : type === 'info' ? 'bg-slate-900 text-white' : 'bg-emerald-800 text-white';
        el.className = `${cls} px-4 py-2.5 rounded-xl text-xs font-semibold shadow-lg pointer-events-auto transition-all`;
        el.textContent = msg;
        wrap.appendChild(el);
        setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 220); }, 2800);
      }

      function buildDefaultPlanner() {
        return {
          Mon: { breakfast: null, lunch: null, dinner: null, snack: null },
          Tue: { breakfast: null, lunch: null, dinner: null, snack: null },
          Wed: { breakfast: null, lunch: null, dinner: null, snack: null },
          Thu: { breakfast: null, lunch: null, dinner: null, snack: null },
          Fri: { breakfast: null, lunch: null, dinner: null, snack: null },
          Sat: { breakfast: null, lunch: null, dinner: null, snack: null },
          Sun: { breakfast: null, lunch: null, dinner: null, snack: null }
        };
      }

      function createFreshUserData(calorieTarget = 2000) {
        return {
          settings: {
            calorieTarget,
            proteinTarget: Math.round((calorieTarget * 0.25) / 4),
            carbsTarget: Math.round((calorieTarget * 0.45) / 4),
            fatTarget: Math.round((calorieTarget * 0.30) / 9),
            waterTarget: 8,
            age: 28,
            sex: 'male',
            height: 173,
            weight: 70,
            startWeight: 70,
            targetWeight: 65,
            targetDate: shiftDate(getTodayKey(), 84),
            activity: 1.55,
            goal: 'maintain',
            macroPreset: 'balanced',
            proteinPerKg: 'auto'
          },
          ui: {
            activeTab: 'today',
            scanMode: 'photo',
            showWeekOverview: false,
            libraryFilter: 'all',
            lastScanSlot: 'lunch'
          },
          logs: [],
          waterByDate: {},
          library: JSON.parse(JSON.stringify(DEFAULT_LIBRARY)),
          planner: buildDefaultPlanner(),
          habits: {
            sleepTarget: 8,
            stepsTarget: 8000,
            items: [
              { id: 'hab_creatine', name: 'Creatine (5g)', category: 'Supplement' },
              { id: 'hab_whey', name: 'Protein Shake / Whey', category: 'Supplement' },
              { id: 'hab_multi', name: 'Multivitamin', category: 'Supplement' },
              { id: 'hab_caffeine', name: 'No Caffeine After 4 PM', category: 'Lifestyle' },
              { id: 'hab_walk', name: '10 Min Walk / Stretch', category: 'Movement' }
            ],
            byDate: {}
          },
          groceryChecked: {},
          customGrocery: []
        };
      }

      // ==================== MULTI-USER DATABASE ====================
      function loadDB() {
        let legacyKey = '';
        let legacyState = null;
        try {
          legacyKey = localStorage.getItem(LEGACY_API_KEY) || '';
          const rawLegacy = localStorage.getItem(LEGACY_STATE_KEY);
          if (rawLegacy) legacyState = JSON.parse(rawLegacy);
        } catch (e) {}

        try {
          const raw = localStorage.getItem(DB_KEY);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.users)) {
              const retired = ['gemini-2.0-flash', 'gemini-1.5-flash', 'gemini-1.5-pro', 'gemini-2.5-flash', 'gemini-2.5-pro'];
              if (!parsed.sharedApi) parsed.sharedApi = { apiKey: legacyKey, model: 'gemini-3.8-flash' };
              if (!parsed.sharedApi.model || retired.includes(parsed.sharedApi.model)) parsed.sharedApi.model = 'gemini-3.8-flash';
              return parsed;
            }
          }
        } catch (e) {}

        return {
          version: 3,
          sharedApi: {
            apiKey: legacyState?.settings?.apiKey || legacyKey || '',
            model: 'gemini-3.8-flash'
          },
          session: {
            loggedInUserId: null,
            staySignedIn: true
          },
          users: [],
          legacyImport: legacyState
        };
      }

      function saveDB() {
        if (CLOUD_ENABLED) {
          scheduleCloudSave();
          return;
        }
        try {
          const toSave = { ...db };
          delete toSave.legacyImport;
          localStorage.setItem(DB_KEY, JSON.stringify(toSave));
          if (db.sharedApi?.apiKey && db.sharedApi.apiKey.trim()) {
            localStorage.setItem(LEGACY_API_KEY, db.sharedApi.apiKey.trim());
          } else {
            localStorage.removeItem(LEGACY_API_KEY);
          }
        } catch (e) {}
      }

      let db = loadDB();
      let loggedInUserId = null;      // The authenticated user
      let viewingUserId = null;       // Normally === loggedInUserId; Admin can inspect another user
      let selectedLoginUserId = null;
      let failedLoginAttempts = {};
      let selectedAvatarColor = AVATAR_COLORS[1];
      let pendingDeleteUserId = null;

      // Active user runtime vars
      let activeTab = 'today';
      let selectedDate = getTodayKey();
      let selectedPlanDay = DAYS.includes(getDayAbbrev(getTodayKey())) ? getDayAbbrev(getTodayKey()) : 'Mon';
      let showWeekOverview = false;
      let libraryFilter = 'all';
      let scanMode = 'photo';
      let ringShowEaten = false;
      const collapsedSlots = new Set();
      let currentImageBase64 = null;
      let currentImageMime = 'image/jpeg';
      let currentImageDataUrl = null;
      let currentImageThumbUrl = null;

      function makeTinyThumb(dataUrl) {
        return new Promise((resolve) => {
          try {
            const img = new Image();
            img.onload = () => {
              const maxDim = 140;
              const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
              const w = Math.max(1, Math.round(img.width * scale));
              const h = Math.max(1, Math.round(img.height * scale));
              const c = document.createElement('canvas');
              c.width = w;
              c.height = h;
              c.getContext('2d').drawImage(img, 0, 0, w, h);
              const thumb = c.toDataURL('image/jpeg', 0.55);
              resolve(thumb.length <= 14000 ? thumb : null);
            };
            img.onerror = () => resolve(null);
            img.src = dataUrl;
          } catch (e) {
            resolve(null);
          }
        });
      }
      let baseScanResult = null;
      let currentMultiplier = 1;
      let weeklyChartInst = null;
      let macroPieInst = null;

      // Live Camera & Barcode Scanner state
      let cameraStream = null;
      let cameraFacingMode = 'environment';
      let insightsRangeDays = 7;
      let html5QrScanner = null;
      let barcodeRunning = false;

      function getLoggedInUser() {
        if (CLOUD_ENABLED) return cloudAuthUser;
        return db.users.find(u => u.id === loggedInUserId) || null;
      }
      function getViewingUser() {
        if (CLOUD_ENABLED) return cloudViewUser || cloudAuthUser;
        return db.users.find(u => u.id === viewingUserId) || getLoggedInUser();
      }
      const ADMIN_PERM_META = [
        { key: 'create_users', label: 'Create' },
        { key: 'manage_users', label: 'Manage' },
        { key: 'inspect_users', label: 'Inspect' },
        { key: 'manage_controls', label: 'Controls' },
        { key: 'manage_api', label: 'API' },
        { key: 'export_data', label: 'Export' }
      ];
      function isSuperAdmin() {
        const u = getLoggedInUser();
        return !!(u && u.role === 'admin');
      }
      function isAdminSession() {
        const u = getLoggedInUser();
        return !!(u && (u.role === 'admin' || u.role === 'subadmin'));
      }
      function hasAdminPerm(perm) {
        const u = getLoggedInUser();
        if (!u) return false;
        if (u.role === 'admin') return true;
        if (u.role === 'subadmin') return !!(u.permissions && u.permissions[perm]);
        return false;
      }
      function readPermCheckboxes(prefix) {
        const out = {};
        ADMIN_PERM_META.forEach(p => {
          const el = document.getElementById(`${prefix}${p.key}`);
          if (el && el.checked) out[p.key] = true;
        });
        return out;
      }
      function writePermCheckboxes(prefix, perms) {
        const map = perms || {};
        ADMIN_PERM_META.forEach(p => {
          const el = document.getElementById(`${prefix}${p.key}`);
          if (el) el.checked = !!map[p.key];
        });
      }
      function getUserData() {
        if (CLOUD_ENABLED) {
          if (!cloudUserData) cloudUserData = createFreshUserData();
          return cloudUserData;
        }
        const u = getViewingUser();
        if (!u) return createFreshUserData();
        if (!u.data) u.data = createFreshUserData();
        return u.data;
      }

      // ==================== AUTH UI ====================
      async function showAuthScreen() {
        stopCameraStream();
        stopBarcodeScanner();
        if (typeof stopAdminBarcodeCam === 'function') stopAdminBarcodeCam();
        // Keep the login screen isolated from inside-app user card style / text scale
        document.documentElement.classList.remove('style-compact', 'style-glass', 'text-scale-lg');
        document.getElementById('appShell').classList.add('hidden');
        document.getElementById('authScreen').classList.remove('hidden');

        let hasUsers = !CLOUD_ENABLED && db.users.length > 0;
        if (CLOUD_ENABLED) {
          document.getElementById('authSubtitle').textContent = 'Smart calorie tracker, macro planner & daily nutrition log';
          try {
            const res = await sbRpc('nl_auth_status');
            hasUsers = !!res?.has_users;
            if (res?.gemini_model) db.sharedApi.model = res.gemini_model;
          } catch (err) {
            // Seamless fallback if nl_auth_status SQL patch has not been run yet
            try {
              const res2 = await sbRpc('nl_list_profiles');
              cloudProfiles = Array.isArray(res2?.profiles) ? res2.profiles : [];
              hasUsers = cloudProfiles.length > 0;
              if (res2?.gemini_model) db.sharedApi.model = res2.gemini_model;
            } catch (err2) {
              showToast(`Cloud connection error: ${err2.message}`, 'error');
              hasUsers = true;
            }
          }
        }

        if (!hasUsers) {
          document.getElementById('authSubtitle').textContent = 'Smart calorie tracker, macro planner & daily nutrition log';
          document.getElementById('adminSetupCard').classList.remove('hidden');
          document.getElementById('usernameLoginCard').classList.add('hidden');
        } else {
          document.getElementById('authSubtitle').textContent = 'Smart calorie tracker, macro planner & daily nutrition log';
          document.getElementById('adminSetupCard').classList.add('hidden');
          document.getElementById('usernameLoginCard').classList.remove('hidden');
          document.getElementById('loginUsernameInput').value = '';
          document.getElementById('loginPassInput').value = '';
          document.getElementById('loginErrorBox').classList.add('hidden');
          setTimeout(() => document.getElementById('loginUsernameInput').focus(), 40);
        }
        if (window.lucide) lucide.createIcons();
      }

      function enterAppAs(userId, staySignedIn = true) {
        loggedInUserId = userId;
        viewingUserId = userId;
        db.session = { loggedInUserId: staySignedIn ? userId : null, staySignedIn };
        saveDB();
        mountActiveUser();
      }

      function mountActiveUser() {
        selectedDate = getTodayKey();
        const authUser = getLoggedInUser();
        const viewUser = getViewingUser();
        if (!authUser || !viewUser) {
          showAuthScreen();
          return;
        }
        const data = getUserData();
        activeTab = data.ui?.activeTab || 'today';
        if (activeTab === 'admin' && !isAdminSession()) activeTab = 'today';
        showWeekOverview = !!data.ui?.showWeekOverview;
        libraryFilter = data.ui?.libraryFilter || 'all';
        if (data.ui?.theme) applyTheme(data.ui.theme, false);
        else applyTheme(document.documentElement.classList.contains('dark') ? 'dark' : 'light', false);
        applyAccentTheme((data.ui && data.ui.accent) || localStorage.getItem(ACCENT_STORAGE_KEY) || '#059669', false);
        applyCardStyle((data.ui && data.ui.cardStyle) || localStorage.getItem(CARD_STYLE_STORAGE_KEY) || 'default', false);
        applyFontSize((data.ui && data.ui.fontSize) || localStorage.getItem(FONT_SIZE_STORAGE_KEY) || 'normal', false);
        goalBurstReady = false;
        scanMode = data.ui?.scanMode || 'photo';

        // Clear any leftover scan preview from previous user
        clearPreviewImage();
        document.getElementById('scanResultCard').classList.add('hidden');
        document.getElementById('scanEmptyResult').classList.remove('hidden');
        document.getElementById('textMealInput').value = '';
        document.getElementById('scanNotesInput').value = '';


        // Admin tab visibility
        const isAdmin = isAdminSession();
        document.getElementById('desktopAdminTab').classList.toggle('hidden', !isAdmin);
        document.getElementById('mobileAdminTab').classList.toggle('hidden', !isAdmin);

        // Impersonation banner
        const isImpersonating = isAdmin && viewingUserId !== loggedInUserId;
        document.getElementById('impersonationBanner').classList.toggle('hidden', !isImpersonating);
        if (isImpersonating) {
          document.getElementById('impersonatingName').textContent = viewUser.name;
        }

        document.getElementById('authScreen').classList.add('hidden');
        document.getElementById('appShell').classList.remove('hidden');

        if (data.ui?.lastScanSlot) {
          document.getElementById('resSlotSelect').value = data.ui.lastScanSlot;
        }
        syncLibraryFilterButtons();
        setScanMode(scanMode);
        updateApiStatusBadge();
        updateHeaderStreak();
        renderGlobalAnnouncement();
        renderSettings();
        switchTab(activeTab);
      }

      function updateApiStatusBadge() {
        const dot = document.getElementById('apiStatusDot');
        const txt = document.getElementById('apiStatusText');
        const btn = document.getElementById('apiStatusBtn');
        if (CLOUD_ENABLED || (db.sharedApi?.apiKey && db.sharedApi.apiKey.trim().length > 10)) {
          dot.className = 'w-2 h-2 rounded-full bg-emerald-500';
          txt.textContent = CLOUD_ENABLED ? 'Cloud Connected' : 'Live';
          btn.className = 'px-2.5 py-1.5 rounded-full text-xs font-semibold border border-emerald-200 bg-emerald-50 text-emerald-800 flex items-center gap-1.5 select-none pointer-events-none';
        } else {
          dot.className = 'w-2 h-2 rounded-full bg-amber-500';
          txt.textContent = 'Demo Mode';
          btn.className = 'px-2.5 py-1.5 rounded-full text-xs font-semibold border border-amber-200 bg-amber-50 text-amber-800 transition-all flex items-center gap-1.5';
        }
      }

      function switchTab(tab) {
        if (tab === 'grocery' || (tab === 'admin' && !isAdminSession())) tab = 'today';
        if (tab !== 'scan') stopBarcodeScanner();
        activeTab = tab;
        const data = getUserData();
        if (!data.ui) data.ui = {};
        data.ui.activeTab = tab;
        saveDB();

        ['today', 'scan', 'insights', 'planner', 'habits', 'settings', 'account', 'admin'].forEach(t => {
          const sec = document.getElementById(`view-${t}`);
          if (sec) sec.classList.toggle('hidden', t !== tab);
        });
        document.querySelectorAll('.nav-btn').forEach(btn => {
          const isActive = btn.dataset.tab === tab;
          btn.classList.toggle('tab-pill-active', isActive);
          if (!isActive) {
            btn.classList.add('text-slate-600', 'hover:text-slate-900');
          } else {
            btn.classList.remove('text-slate-600', 'hover:text-slate-900');
          }
        });
        if (tab === 'today') renderToday();
        if (tab === 'insights') renderInsights();
        if (tab === 'planner') renderPlanner();
        if (tab === 'habits') renderHabits();
        if (tab === 'settings') renderSettings();
        if (tab === 'account') renderAccount();
        if (tab === 'admin') renderAdminPanel();
        updateStickyMacroBarVisibility();
        if (window.lucide) lucide.createIcons();
      }

      // ==================== LIVE CAMERA (getUserMedia) ====================
      function stopCameraStream() {
        if (cameraStream) {
          cameraStream.getTracks().forEach(t => t.stop());
          cameraStream = null;
        }
        const video = document.getElementById('cameraVideo');
        if (video) video.srcObject = null;
      }

      async function openLiveCamera() {
        const modal = document.getElementById('cameraModal');
        const video = document.getElementById('cameraVideo');
        const statusBox = document.getElementById('cameraStatusMsg');
        const statusText = document.getElementById('cameraStatusText');
        const captureBtn = document.getElementById('capturePhotoBtn');

        stopCameraStream();
        statusBox.classList.add('hidden');
        captureBtn.disabled = false;

        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          showToast('Live camera not available in this browser — opening photo picker', 'info');
          document.getElementById('mealPhotoInput').click();
          return;
        }

        modal.classList.remove('hidden');
        if (window.lucide) lucide.createIcons();

        try {
          cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: cameraFacingMode }, width: { ideal: 1280 }, height: { ideal: 960 } },
            audio: false
          });
          video.srcObject = cameraStream;
          await video.play().catch(() => {});
        } catch (err) {
          // Retry with any available camera if exact facingMode failed
          try {
            cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
            video.srcObject = cameraStream;
            await video.play().catch(() => {});
          } catch (err2) {
            captureBtn.disabled = true;
            statusText.textContent = 'Camera permission was blocked or unavailable. Allow camera access in your browser settings, or tap Gallery below.';
            statusBox.classList.remove('hidden');
          }
        }
      }

      function captureFromCamera() {
        const video = document.getElementById('cameraVideo');
        const canvas = document.getElementById('cameraCanvas');
        if (!video || !video.videoWidth) {
          showToast('Camera is still warming up...', 'info');
          return;
        }
        const maxW = 1280;
        const scale = Math.min(1, maxW / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * scale);
        canvas.height = Math.round(video.videoHeight * scale);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
        const base64 = dataUrl.split(',')[1];
        stopCameraStream();
        document.getElementById('cameraModal').classList.add('hidden');
        setScanMode('photo');
        setPreviewImage(dataUrl, 'image/jpeg', base64);
        showToast('Photo captured! Tap Analyze Meal');
      }

      function updateHeaderStreak() {
        const valEl = document.getElementById('headerStreakVal');
        const pillEl = document.getElementById('headerStreakPill');
        if (!valEl || !pillEl || !getLoggedInUser()) return;
        const data = getUserData();
        const loggedDates = new Set((data.logs || []).map(l => l.date));
        let streak = 0;
        let cursor = getTodayKey();
        if (!loggedDates.has(cursor)) cursor = shiftDate(cursor, -1);
        for (let i = 0; i < 365; i++) {
          if (loggedDates.has(cursor)) {
            streak += 1;
            cursor = shiftDate(cursor, -1);
          } else {
            break;
          }
        }
        valEl.textContent = `${streak}d`;
        if (streak > 0) {
          pillEl.className = 'px-2.5 py-1 rounded-full bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-700 text-xs font-extrabold flex items-center gap-1 transition-all tabular-nums';
        } else {
          pillEl.className = 'px-2.5 py-1 rounded-full bg-slate-100 hover:bg-slate-200 border border-slate-200/80 text-slate-500 text-xs font-bold flex items-center gap-1 transition-all tabular-nums';
        }
      }

      function renderGlobalAnnouncement() {
        const banner = document.getElementById('globalAnnouncementBanner');
        const txtEl = document.getElementById('globalAnnouncementText');
        if (!banner || !txtEl) return;
        const msg = (CLOUD_ENABLED ? globalAnnouncementText : (db.sharedApi?.announcement || '')).trim();
        let dismissed = '';
        try { dismissed = localStorage.getItem(DISMISSED_ANN_KEY) || ''; } catch (e) {}
        if (msg && dismissed !== msg) {
          txtEl.textContent = msg;
          banner.classList.remove('hidden');
        } else {
          banner.classList.add('hidden');
        }
      }

      function getDailyScanLimit() {
        return Math.max(0, Number(CLOUD_ENABLED ? globalDailyScanLimit : (db.sharedApi?.dailyScanLimit || 0)) || 0);
      }

      function getTodayScanCount(dataObj) {
        const d = dataObj || getUserData();
        return Number((d.scanUsage || {})[getTodayKey()]) || 0;
      }

      function recordMealScanUsage() {
        const d = getUserData();
        if (!d.scanUsage || typeof d.scanUsage !== 'object') d.scanUsage = {};
        const today = getTodayKey();
        d.scanUsage[today] = (Number(d.scanUsage[today]) || 0) + 1;
        saveDB();
      }

      function formatRelativeTime(isoStr) {
        if (!isoStr) return 'Never';
        const diffMs = Date.now() - new Date(isoStr).getTime();
        if (!Number.isFinite(diffMs) || diffMs < 0) return 'Just now';
        const mins = Math.floor(diffMs / 60000);
        if (mins < 2) return 'Just now';
        if (mins < 60) return `${mins}m ago`;
        const hrs = Math.floor(mins / 60);
        if (hrs < 24) return `${hrs}h ago`;
        const days = Math.floor(hrs / 24);
        if (days < 30) return `${days}d ago`;
        return new Date(isoStr).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      }

      // ==================== TODAY DASHBOARD ====================
      function renderToday() {
        const data = getUserData();
        const todayKey = getTodayKey();
        const label = document.getElementById('currentDateLabel');
        if (selectedDate === todayKey) {
          label.textContent = 'Today';
        } else if (selectedDate === shiftDate(todayKey, -1)) {
          label.textContent = 'Yesterday';
        } else {
          const [y, m, d] = selectedDate.split('-').map(Number);
          label.textContent = new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        }

        const dayLogs = data.logs.filter(l => l.date === selectedDate);
        const totals = dayLogs.reduce((acc, m) => ({
          calories: acc.calories + (Number(m.calories) || 0),
          protein: acc.protein + (Number(m.protein) || 0),
          carbs: acc.carbs + (Number(m.carbs) || 0),
          fat: acc.fat + (Number(m.fat) || 0),
          fiber: acc.fiber + (Number(m.fiber) || 0)
        }), { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 });

        const target = Math.max(1, Number(data.settings.calorieTarget) || 2000);
        const pTarget = Math.max(1, Number(data.settings.proteinTarget) || 130);
        const cTarget = Math.max(1, Number(data.settings.carbsTarget) || 220);
        const fTarget = Math.max(1, Number(data.settings.fatTarget) || 65);

        const diff = target - totals.calories;
        const pctNum = Math.round((totals.calories / target) * 100);

        // Personalized Time-of-Day Greeting (#3)
        const greetTitle = document.getElementById('todayGreetingTitle');
        const greetSub = document.getElementById('todayGreetingSub');
        if (greetTitle && greetSub) {
          const uObj = getViewingUser() || getLoggedInUser();
          const firstName = ((uObj && uObj.name) || 'there').trim().split(/\s+/)[0];
          const hr = new Date().getHours();
          const salutation = hr >= 5 && hr < 12 ? 'Good morning' : hr >= 12 && hr < 17 ? 'Good afternoon' : hr >= 17 && hr < 21 ? 'Good evening' : 'Late check-in';
          greetTitle.textContent = selectedDate === todayKey ? `${salutation}, ${firstName}` : `Nutrition Log`;
          const proLeftNum = Math.max(0, Math.round(pTarget - totals.protein));
          if (diff < -100) {
            greetSub.textContent = `${Math.abs(Math.round(diff)).toLocaleString()} kcal over target · ${proLeftNum === 0 ? 'Protein goal hit!' : `${proLeftNum}g protein left`}`;
          } else if (proLeftNum === 0 && diff >= 0) {
            greetSub.textContent = `Protein goal hit! ${Math.round(diff).toLocaleString()} kcal left for the day.`;
          } else if (diff >= 0 && diff <= 120) {
            greetSub.textContent = `Right on target for the day — great consistency!`;
          } else {
            greetSub.textContent = `${Math.round(diff).toLocaleString()} kcal & ${proLeftNum}g protein to go ${selectedDate === todayKey ? 'today' : 'on this day'}.`;
          }
        }

        // Animated counters (#2)
        if (ringShowEaten) {
          animateCount(document.getElementById('calRemainingVal'), Math.round(totals.calories));
          document.getElementById('calRemainingLabel').textContent = 'kcal eaten';
          document.getElementById('calConsumedSub').textContent = `${pctNum}% of ${target.toLocaleString()}`;
        } else {
          animateCount(document.getElementById('calRemainingVal'), Math.abs(Math.round(diff)));
          document.getElementById('calRemainingLabel').textContent = diff >= 0 ? 'kcal left' : 'kcal over';
          document.getElementById('calConsumedSub').textContent = `${Math.round(totals.calories).toLocaleString()} / ${target.toLocaleString()}`;
        }
        animateCount(document.getElementById('statTarget'), target);
        animateCount(document.getElementById('statEaten'), Math.round(totals.calories));
        animateCount(document.getElementById('statFiber'), Math.round(totals.fiber), v => `${Math.round(v)}g`);

        const circumference = 2 * Math.PI * 66;
        const pct = Math.min(1, totals.calories / target);
        const ring = document.getElementById('calorieRing');
        ring.style.strokeDashoffset = String(circumference * (1 - pct));
        const activeAccent = getActiveAccentHex();
        const overColor = activeAccent.toLowerCase() === '#e11d48' ? '#f59e0b' : '#e11d48';
        ring.setAttribute('stroke', totals.calories > target ? overColor : activeAccent);

        // Goal-hit highlights (#6)
        const calHit = totals.calories >= target * 0.9 && totals.calories <= target * 1.05;
        const proHit = totals.protein >= pTarget;
        const heroCard = document.getElementById('todayHeroCard');
        if (heroCard) heroCard.classList.toggle('goal-hit-glow', calHit || proHit);
        const proBadge = document.getElementById('proteinGoalHitBadge');
        if (proBadge) proBadge.classList.toggle('hidden', !proHit);

        document.getElementById('macroProteinLabel').textContent = `${Math.round(totals.protein)} / ${pTarget}g`;
        document.getElementById('macroProteinBar').style.width = `${Math.min(100, (totals.protein / pTarget) * 100)}%`;
        document.getElementById('macroCarbsLabel').textContent = `${Math.round(totals.carbs)} / ${cTarget}g`;
        document.getElementById('macroCarbsBar').style.width = `${Math.min(100, (totals.carbs / cTarget) * 100)}%`;
        document.getElementById('macroFatLabel').textContent = `${Math.round(totals.fat)} / ${fTarget}g`;
        document.getElementById('macroFatBar').style.width = `${Math.min(100, (totals.fat / fTarget) * 100)}%`;

        // Update Sticky Macro Mini-Bar (#4)
        const stickyCal = document.getElementById('stickyCalPill');
        const stickyPro = document.getElementById('stickyProPill');
        const stickyCf = document.getElementById('stickyCfPill');
        if (stickyCal) {
          stickyCal.textContent = diff >= 0 ? `${Math.round(diff).toLocaleString()} kcal left` : `${Math.abs(Math.round(diff)).toLocaleString()} kcal over`;
          stickyCal.className = `font-extrabold whitespace-nowrap tabular-nums ${diff >= 0 ? 'text-emerald-700' : 'text-rose-600'}`;
        }
        if (stickyPro) {
          const proLeft = Math.round(pTarget - totals.protein);
          stickyPro.textContent = proLeft <= 0 ? '✓ Protein hit' : `${proLeft}g P left`;
          stickyPro.className = `font-bold whitespace-nowrap tabular-nums ${proLeft <= 0 ? 'text-emerald-700' : 'text-sky-700'}`;
        }
        if (stickyCf) {
          stickyCf.textContent = `C ${Math.round(totals.carbs)}g · F ${Math.round(totals.fat)}g`;
        }

        // Water + Goal-Hit Glow
        const wTarget = Math.max(1, Number(data.settings.waterTarget) || 8);
        const wCount = data.waterByDate[selectedDate] || 0;
        const wHit = wCount >= wTarget;
        const hydCard = document.getElementById('todayHydrationCard');
        if (hydCard) hydCard.classList.toggle('water-hit-glow', wHit);

        // Goal-Hit Celebration Burst (#4 — triggers once per goal/day on live transition)
        const proKey = `${selectedDate}::protein`;
        const watKey = `${selectedDate}::water`;
        if (!goalBurstReady) {
          if (proHit) celebratedGoals.add(proKey);
          if (wHit) celebratedGoals.add(watKey);
          goalBurstReady = true;
        } else {
          if (proHit && !celebratedGoals.has(proKey)) {
            celebratedGoals.add(proKey);
            launchGoalBurst(heroCard, getActiveAccentHex());
            showToast('Daily protein goal hit!');
          } else if (!proHit) {
            celebratedGoals.delete(proKey);
          }
          if (wHit && !celebratedGoals.has(watKey)) {
            celebratedGoals.add(watKey);
            launchGoalBurst(hydCard, '#0ea5e9');
            showToast('Daily hydration goal hit!');
          } else if (!wHit) {
            celebratedGoals.delete(watKey);
          }
        }
        const wBadge = document.getElementById('waterGoalHitBadge');
        if (wBadge) wBadge.classList.toggle('hidden', !wHit);
        document.getElementById('waterCountText').textContent = `${wCount} of ${wTarget} glasses (250ml)`;
        const grid = document.getElementById('waterGlassesGrid');
        grid.innerHTML = '';
        for (let i = 0; i < Math.min(16, wTarget); i++) {
          const filled = i < wCount;
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `h-7 rounded-lg transition-all border ${filled ? 'bg-sky-500 border-sky-600 shadow-sm' : 'bg-slate-100 border-slate-200 hover:bg-sky-50'}`;
          b.title = `Set water to ${i + 1} glasses`;
          b.addEventListener('click', () => {
            data.waterByDate[selectedDate] = (i + 1 === wCount) ? i : i + 1;
            saveDB();
            renderToday();
          });
          grid.appendChild(b);
        }

        // Collapsible Meal Slots with Subtotals & One-Tap Log Again (#3 & #6)
        const container = document.getElementById('mealSlotsContainer');
        container.innerHTML = '';
        SLOTS.forEach(slot => {
          const items = dayLogs.filter(m => m.slot === slot.key);
          const slotCal = items.reduce((s, m) => s + (Number(m.calories) || 0), 0);
          const slotPro = items.reduce((s, m) => s + (Number(m.protein) || 0), 0);
          const isCollapsed = collapsedSlots.has(slot.key);
          const card = document.createElement('div');
          card.className = 'card p-4 sm:p-5';
          const itemsHtml = items.length ? items.map(m => `
            <div class="flex items-center justify-between gap-2.5 py-2.5 border-t border-slate-100 first:border-t-0">
              <div class="flex items-center gap-3 min-w-0">
                ${m.image ? `<img src="${escapeHtml(m.image)}" alt="${escapeHtml(m.name)}" class="w-10 h-10 rounded-xl object-cover shrink-0 border border-slate-100" />` : `<div class="w-10 h-10 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center shrink-0"><i data-lucide="utensils" class="w-4 h-4"></i></div>`}
                <div class="min-w-0">
                  <div class="text-sm font-semibold text-slate-900 truncate flex items-center gap-1.5">
                    ${escapeHtml(m.name)}
                    ${m.source === 'ai' ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 shrink-0">Scanned</span>` : ''}
                  </div>
                  <div class="flex flex-wrap items-center gap-1 mt-0.5 text-[10px] font-semibold">
                    <span class="text-slate-500 truncate max-w-[120px]">${escapeHtml(m.serving || '1 serving')}</span>
                    <span class="px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 tabular-nums">P ${Math.round(m.protein || 0)}g</span>
                    <span class="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 tabular-nums">C ${Math.round(m.carbs || 0)}g</span>
                    <span class="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 tabular-nums">F ${Math.round(m.fat || 0)}g</span>
                  </div>
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <span class="text-sm font-extrabold text-slate-800 tabular-nums mr-1">${Math.round(m.calories)}</span>
                <button data-dup-log="${m.id}" class="p-1.5 rounded-lg hover:bg-emerald-50 text-slate-400 hover:text-emerald-700" title="Log again"><i data-lucide="copy-plus" class="w-3.5 h-3.5"></i></button>
                <button data-edit-log="${m.id}" class="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700" title="Edit meal"><i data-lucide="pencil" class="w-3.5 h-3.5"></i></button>
                <button data-del-log="${m.id}" class="p-1.5 rounded-lg hover:bg-rose-50 text-slate-400 hover:text-rose-600" title="Delete meal"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
              </div>
            </div>
          `).join('') : `
            <div class="py-3 px-3 rounded-xl bg-slate-50/70 border border-dashed border-slate-200 flex items-center justify-between gap-2 text-xs text-slate-500">
              <span>Nothing logged for ${slot.label.toLowerCase()} yet</span>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" data-scan-slot="${slot.key}" class="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-emerald-300 text-[11px] font-bold text-slate-700">Scan</button>
                <button type="button" data-add-slot="${slot.key}" class="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-[11px] font-bold text-white">+ Log</button>
              </div>
            </div>
          `;

          card.innerHTML = `
            <div class="flex items-center justify-between gap-2 ${isCollapsed ? '' : 'mb-2.5'}">
              <button type="button" data-toggle-slot="${slot.key}" class="flex items-center gap-2.5 min-w-0 flex-1 text-left group">
                <span class="w-8 h-8 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                  <i data-lucide="${slot.icon}" class="w-4 h-4"></i>
                </span>
                <div class="min-w-0">
                  <div class="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                    <span>${slot.label}</span>
                    ${items.length ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-500">${items.length}</span>` : ''}
                  </div>
                  <div class="text-[11px] font-semibold text-slate-500 tabular-nums">${Math.round(slotCal)} kcal • ${Math.round(slotPro)}g P</div>
                </div>
                <i data-lucide="${isCollapsed ? 'chevron-right' : 'chevron-down'}" class="w-4 h-4 text-slate-400 group-hover:text-slate-600 ml-1 shrink-0"></i>
              </button>
              <button data-add-slot="${slot.key}" class="px-3 py-1.5 rounded-full bg-slate-100 hover:bg-emerald-50 hover:text-emerald-700 text-slate-700 text-xs font-semibold flex items-center gap-1 transition-colors shrink-0">
                <i data-lucide="plus" class="w-3.5 h-3.5"></i> Add
              </button>
            </div>
            <div class="${isCollapsed ? 'hidden' : ''}">${itemsHtml}</div>
          `;
          container.appendChild(card);
        });

        container.querySelectorAll('[data-toggle-slot]').forEach(btn => {
          btn.addEventListener('click', () => {
            const key = btn.dataset.toggleSlot;
            if (collapsedSlots.has(key)) collapsedSlots.delete(key);
            else collapsedSlots.add(key);
            renderToday();
          });
        });
        container.querySelectorAll('[data-add-slot]').forEach(btn => {
          btn.addEventListener('click', () => openMealModal('log', btn.dataset.addSlot));
        });
        container.querySelectorAll('[data-scan-slot]').forEach(btn => {
          btn.addEventListener('click', () => {
            const sel = document.getElementById('resSlotSelect');
            if (data.ui) data.ui.lastScanSlot = btn.dataset.scanSlot;
            if (sel) sel.value = btn.dataset.scanSlot;
            switchTab('scan');
          });
        });
        container.querySelectorAll('[data-dup-log]').forEach(btn => {
          btn.addEventListener('click', () => {
            const orig = data.logs.find(m => m.id === btn.dataset.dupLog);
            if (!orig) return;
            data.logs.push({ ...orig, id: uid('log'), date: selectedDate });
            saveDB();
            renderToday();
            showToast(`Logged "${orig.name}" again!`);
          });
        });
        container.querySelectorAll('[data-del-log]').forEach(btn => {
          btn.addEventListener('click', () => {
            data.logs = data.logs.filter(m => m.id !== btn.dataset.delLog);
            saveDB();
            renderToday();
            showToast('Meal removed');
          });
        });
        container.querySelectorAll('[data-edit-log]').forEach(btn => {
          btn.addEventListener('click', () => {
            const item = data.logs.find(m => m.id === btn.dataset.editLog);
            if (item) openMealModal('edit', item.slot, item);
          });
        });

        renderTodayWeightGoal();
        updateTodayWeeklyTeaser();
        updateHeaderStreak();
        if (window.lucide) lucide.createIcons();
      }

      function computeWeightGoalStats(s) {
        const current = Number(s.weight) || 70;
        const start = Number(s.startWeight) || current;
        const target = Number(s.targetWeight) || current;
        const targetDateStr = s.targetDate || shiftDate(getTodayKey(), 84);
        const todayMs = new Date(getTodayKey() + 'T00:00:00').getTime();
        const targetMs = new Date(targetDateStr + 'T00:00:00').getTime();
        const daysLeft = Math.max(0, Math.ceil((targetMs - todayMs) / 86400000));
        const kgDiff = Number((target - current).toFixed(1)); // negative = lose, positive = gain
        const totalSpan = Math.abs(target - start);
        let pct = 0;
        if (totalSpan < 0.05) {
          pct = Math.abs(kgDiff) < 0.05 ? 100 : 0;
        } else {
          const moved = (target < start) ? (start - current) : (current - start);
          pct = Math.max(0, Math.min(100, Math.round((moved / totalSpan) * 100)));
        }

        // BMR + TDEE
        const age = Number(s.age) || 28;
        const height = Number(s.height) || 173;
        const activity = Number(s.activity) || 1.55;
        const bmr = (10 * current) + (6.25 * height) - (5 * age) + (s.sex === 'female' ? -161 : 5);
        const tdee = Math.round(bmr * activity);

        const weeksLeft = Math.max(1 / 7, daysLeft / 7);
        const kgPerWeek = daysLeft > 0 ? Math.abs(kgDiff) / weeksLeft : 0;
        // 1 kg body weight ~ 7700 kcal
        const rawDailyDelta = daysLeft > 0 ? Math.round((kgDiff * 7700) / daysLeft) : 0;
        const minSafe = s.sex === 'female' ? 1200 : 1400;
        const recommendedCal = Math.max(minSafe, Math.min(4500, Math.round((tdee + rawDailyDelta) / 10) * 10));

        return { current, start, target, targetDateStr, daysLeft, kgDiff, pct, tdee, kgPerWeek, rawDailyDelta, recommendedCal };
      }

      function renderTodayWeightGoal() {
        const s = getUserData().settings;
        const g = computeWeightGoalStats(s);
        document.getElementById('todayWeightBadge').textContent = `${g.current} kg → ${g.target} kg`;
        const dirWord = g.kgDiff < 0 ? `${Math.abs(g.kgDiff)} kg to lose` : g.kgDiff > 0 ? `${g.kgDiff} kg to gain` : 'Goal weight reached!';
        document.getElementById('todayWeightSub').textContent = `${dirWord} by ${g.targetDateStr} • Est. pace ${g.recommendedCal.toLocaleString()} kcal/day`;
        document.getElementById('todayWeightDaysLeft').textContent = g.daysLeft > 0 ? `${g.daysLeft} days left` : 'Target date reached';
        document.getElementById('todayWeightPct').textContent = `${g.pct}%`;
        document.getElementById('todayWeightBar').style.width = `${g.pct}%`;
      }

      function renderWeightGoalCard() {
        const s = getUserData().settings;
        const g = computeWeightGoalStats(s);
        document.getElementById('goalStartWeight').value = g.start;
        document.getElementById('goalCurrentWeight').value = g.current;
        document.getElementById('goalTargetWeight').value = g.target;
        document.getElementById('goalTargetDate').value = g.targetDateStr;
        document.getElementById('goalProgressPctText').textContent = `${g.pct}%`;
        document.getElementById('goalProgressBar').style.width = `${g.pct}%`;

        const badge = document.getElementById('weightPaceBadge');
        if (Math.abs(g.kgDiff) < 0.1) {
          badge.textContent = 'At target weight';
          badge.className = 'self-start sm:self-auto text-xs font-bold px-3 py-1 rounded-full bg-emerald-100 text-emerald-800';
        } else if (g.daysLeft === 0) {
          badge.textContent = 'Pick a future date';
          badge.className = 'self-start sm:self-auto text-xs font-bold px-3 py-1 rounded-full bg-amber-100 text-amber-800';
        } else if (g.kgPerWeek > 1.0) {
          badge.textContent = `Aggressive (${g.kgPerWeek.toFixed(2)} kg/wk)`;
          badge.className = 'self-start sm:self-auto text-xs font-bold px-3 py-1 rounded-full bg-rose-100 text-rose-800';
        } else {
          badge.textContent = `Healthy pace (${g.kgPerWeek.toFixed(2)} kg/wk)`;
          badge.className = 'self-start sm:self-auto text-xs font-bold px-3 py-1 rounded-full bg-emerald-100 text-emerald-800';
        }

        const dirText = g.kgDiff < 0
          ? `Lose ${Math.abs(g.kgDiff)} kg (${g.current} → ${g.target} kg)`
          : g.kgDiff > 0
            ? `Gain ${g.kgDiff} kg (${g.current} → ${g.target} kg)`
            : `Maintain ${g.target} kg`;
        document.getElementById('goalSummaryText').textContent = `${dirText} • ${g.daysLeft} days remaining`;
        const sign = g.rawDailyDelta >= 0 ? '+' : '';
        document.getElementById('goalDailyPaceNote').textContent =
          `Maintenance ~${g.tdee.toLocaleString()} kcal/day (${sign}${g.rawDailyDelta} kcal/day) → Recommended: ${g.recommendedCal.toLocaleString()} kcal/day`;
      }

      function updateTodayWeeklyTeaser() {
        const el = document.getElementById('todayWeeklyTeaser');
        if (!el) return;
        const data = getUserData();
        let calSum = 0, proSum = 0, loggedDays = 0;
        for (let i = 6; i >= 0; i--) {
          const k = shiftDate(getTodayKey(), -i);
          const dayLogs = data.logs.filter(l => l.date === k);
          if (dayLogs.length) {
            loggedDays++;
            calSum += dayLogs.reduce((s, x) => s + (Number(x.calories) || 0), 0);
            proSum += dayLogs.reduce((s, x) => s + (Number(x.protein) || 0), 0);
          }
        }
        el.textContent = loggedDays
          ? `7-day avg: ${Math.round(calSum / loggedDays).toLocaleString()} kcal · ${Math.round(proSum / loggedDays)}g protein across ${loggedDays}/7 logged days.`
          : 'Log meals to unlock your 7-day calorie averages, protein hit rate, and trends.';
      }

      function computeCurrentStreak(logs) {
        const datesWithLogs = new Set(logs.filter(l => (Number(l.calories) || 0) > 0).map(l => l.date));
        let streak = 0;
        let cursor = getTodayKey();
        if (!datesWithLogs.has(cursor)) cursor = shiftDate(cursor, -1);
        while (datesWithLogs.has(cursor)) {
          streak++;
          cursor = shiftDate(cursor, -1);
          if (streak > 365) break;
        }
        return streak;
      }

      function renderInsights() {
        const data = getUserData();
        const days = insightsRangeDays || 7;
        const calTarget = Number(data.settings.calorieTarget) || 2000;
        const proTarget = Number(data.settings.proteinTarget) || 125;
        const anchorDate = getTodayKey();

        document.querySelectorAll('.ins-range-btn').forEach(b => {
          const active = Number(b.dataset.range) === days;
          b.className = active
            ? 'ins-range-btn px-3.5 py-1.5 rounded-full text-xs font-bold bg-emerald-700 text-white'
            : 'ins-range-btn px-3.5 py-1.5 rounded-full text-xs font-semibold text-slate-600 hover:text-slate-900';
        });

        const daySummaries = [];
        const labels = [];
        const series = [];
        const targetArr = [];
        const foodMap = new Map();

        let sumCal = 0, sumPro = 0, sumCarb = 0, sumFat = 0, sumFib = 0;
        let loggedDays = 0, proHitDays = 0;

        for (let i = days - 1; i >= 0; i--) {
          const k = shiftDate(anchorDate, -i);
          const [y, m, d] = k.split('-').map(Number);
          const dt = new Date(y, m - 1, d);
          const shortLbl = days <= 7
            ? dt.toLocaleDateString('en-US', { weekday: 'short' })
            : dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
          const fullLbl = dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

          const dLogs = data.logs.filter(l => l.date === k);
          const cal = Math.round(dLogs.reduce((s, x) => s + (Number(x.calories) || 0), 0));
          const pro = Math.round(dLogs.reduce((s, x) => s + (Number(x.protein) || 0), 0));
          const carb = Math.round(dLogs.reduce((s, x) => s + (Number(x.carbs) || 0), 0));
          const fat = Math.round(dLogs.reduce((s, x) => s + (Number(x.fat) || 0), 0));
          const fib = Math.round(dLogs.reduce((s, x) => s + (Number(x.fiber) || 0), 0));

          labels.push(shortLbl);
          series.push(cal);
          targetArr.push(calTarget);

          if (dLogs.length > 0) {
            loggedDays++;
            sumCal += cal; sumPro += pro; sumCarb += carb; sumFat += fat; sumFib += fib;
            if (pro >= proTarget * 0.9) proHitDays++;
            dLogs.forEach(item => {
              const nm = (item.name || 'Meal').trim();
              const fk = nm.toLowerCase();
              const cur = foodMap.get(fk) || { name: nm, count: 0, totalCal: 0, totalPro: 0 };
              cur.count += 1;
              cur.totalCal += Number(item.calories) || 0;
              cur.totalPro += Number(item.protein) || 0;
              foodMap.set(fk, cur);
            });
          }

          daySummaries.push({ dateKey: k, fullLbl, count: dLogs.length, cal, pro, carb, fat, fib });
        }

        const avgCal = loggedDays ? Math.round(sumCal / loggedDays) : 0;
        const avgPro = loggedDays ? Math.round(sumPro / loggedDays) : 0;
        const avgCarb = loggedDays ? Math.round(sumCarb / loggedDays) : 0;
        const avgFat = loggedDays ? Math.round(sumFat / loggedDays) : 0;
        const avgFib = loggedDays ? Math.round(sumFib / loggedDays) : 0;
        const delta = avgCal - calTarget;

        document.getElementById('insAvgCal').textContent = `${avgCal.toLocaleString()} kcal`;
        const statusEl = document.getElementById('insCalStatusBadge');
        if (!loggedDays) {
          statusEl.textContent = 'No data';
          statusEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600';
          document.getElementById('insAvgCalSub').textContent = `Target: ${calTarget.toLocaleString()} kcal/day`;
        } else if (Math.abs(delta) <= 120) {
          statusEl.textContent = 'On Track';
          statusEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800';
          document.getElementById('insAvgCalSub').textContent = `${delta >= 0 ? '+' : ''}${delta} kcal/day vs target`;
        } else if (delta < -120) {
          statusEl.textContent = 'Deficit';
          statusEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-100 text-sky-800';
          document.getElementById('insAvgCalSub').textContent = `${delta} kcal/day below target`;
        } else {
          statusEl.textContent = 'Surplus';
          statusEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700';
          document.getElementById('insAvgCalSub').textContent = `+${delta} kcal/day over target`;
        }

        document.getElementById('insAvgPro').textContent = `${avgPro}g`;
        document.getElementById('insProHitBadge').textContent = `${proHitDays}/${loggedDays || days} hit`;
        document.getElementById('insAvgProSub').textContent = `Target: ${proTarget}g/day (≥90% hit rate)`;

        document.getElementById('insAvgMacros').textContent = `${avgCarb}g · ${avgFat}g · ${avgFib}g`;
        document.getElementById('insAvgMacrosSub').textContent = 'Carbs · Fat · Fiber per logged day';

        const streak = computeCurrentStreak(data.logs);
        document.getElementById('insStreakBadge').textContent = `${streak}d streak`;
        document.getElementById('insLoggedDays').textContent = `${loggedDays} / ${days}`;
        if (loggedDays) {
          const estKgWk = ((delta * 7) / 7700).toFixed(2);
          document.getElementById('insPaceEst').textContent = `Est. pace vs target: ${Number(estKgWk) >= 0 ? '+' : ''}${estKgWk} kg/wk`;
        } else {
          document.getElementById('insPaceEst').textContent = 'Log meals to estimate pace';
        }

        document.getElementById('insTrendTitle').textContent = `${days}-Day Calorie Trend`;
        document.getElementById('avg7DayBadge').textContent = `Avg: ${avgCal.toLocaleString()} kcal`;

        if (typeof Chart !== 'undefined') {
          const wCtx = document.getElementById('weeklyChart');
          if (weeklyChartInst) weeklyChartInst.destroy();
          weeklyChartInst = new Chart(wCtx, {
            type: 'bar',
            data: {
              labels,
              datasets: [
                {
                  label: 'Calories',
                  data: series,
                  backgroundColor: series.map(v => v > calTarget ? 'rgba(225, 29, 72, 0.78)' : 'rgba(5, 150, 105, 0.8)'),
                  borderRadius: 7,
                  maxBarThickness: days <= 7 ? 34 : 18
                },
                {
                  label: 'Target',
                  type: 'line',
                  data: targetArr,
                  borderColor: '#64748b',
                  borderDash: [5, 5],
                  borderWidth: 2,
                  pointRadius: 0,
                  fill: false
                }
              ]
            },
            options: {
              responsive: true,
              maintainAspectRatio: false,
              plugins: { legend: { display: false } },
              scales: {
                y: { beginAtZero: true, grid: { color: '#f1f5f9' }, ticks: { font: { size: 11 } } },
                x: { grid: { display: false }, ticks: { font: { size: 10 }, maxRotation: 0 } }
              }
            }
          });

          const pCtx = document.getElementById('macroPieChart');
          if (macroPieInst) macroPieInst.destroy();
          const pCal = sumPro * 4;
          const cCal = sumCarb * 4;
          const fCal = sumFat * 9;
          const totalMacroCal = pCal + cCal + fCal;
          const hasData = totalMacroCal > 0;
          macroPieInst = new Chart(pCtx, {
            type: 'doughnut',
            data: {
              labels: hasData ? ['Protein', 'Carbs', 'Fat'] : ['No data'],
              datasets: [{
                data: hasData ? [Math.round(pCal), Math.round(cCal), Math.round(fCal)] : [1],
                backgroundColor: hasData ? ['#0ea5e9', '#f59e0b', '#f43f5e'] : ['#e2e8f0'],
                borderWidth: 0
              }]
            },
            options: {
              responsive: true,
              maintainAspectRatio: false,
              cutout: '64%',
              plugins: {
                legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } }
              }
            }
          });

          const pPct = hasData ? Math.round((pCal / totalMacroCal) * 100) : 0;
          const cPct = hasData ? Math.round((cCal / totalMacroCal) * 100) : 0;
          const fPct = hasData ? Math.max(0, 100 - pPct - cPct) : 0;
          document.getElementById('insMacroPctRow').innerHTML = `
            <div class="rounded-xl bg-sky-50 py-1.5"><div class="font-extrabold text-sky-700">${pPct}%</div><div class="text-[10px] text-slate-500">Protein (${avgPro}g)</div></div>
            <div class="rounded-xl bg-amber-50 py-1.5"><div class="font-extrabold text-amber-700">${cPct}%</div><div class="text-[10px] text-slate-500">Carbs (${avgCarb}g)</div></div>
            <div class="rounded-xl bg-rose-50 py-1.5"><div class="font-extrabold text-rose-700">${fPct}%</div><div class="text-[10px] text-slate-500">Fat (${avgFat}g)</div></div>
          `;
        }

        const dailyList = document.getElementById('insDailyList');
        dailyList.innerHTML = [...daySummaries].reverse().map(row => {
          let pill = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-500">No logs</span>`;
          if (row.count > 0) {
            const diff = row.cal - calTarget;
            if (Math.abs(diff) <= 120) pill = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">On Track</span>`;
            else if (diff < -120) pill = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-sky-100 text-sky-800">${diff} kcal</span>`;
            else pill = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">+${diff} kcal</span>`;
          }
          return `
            <div class="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border border-slate-100 bg-slate-50/70">
              <div class="min-w-0">
                <div class="text-xs font-bold text-slate-900">${escapeHtml(row.fullLbl)} ${row.dateKey === anchorDate ? '<span class="text-emerald-700">(Today)</span>' : ''}</div>
                <div class="text-[11px] text-slate-500">${row.count ? `${row.count} meal${row.count === 1 ? '' : 's'} · P ${row.pro}g · C ${row.carb}g · F ${row.fat}g` : 'Nothing logged'}</div>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <span class="text-xs font-extrabold text-slate-900 tabular-nums">${row.cal.toLocaleString()} kcal</span>
                ${pill}
              </div>
            </div>
          `;
        }).join('');

        const topFoods = Array.from(foodMap.values()).sort((a, b) => b.count - a.count || b.totalCal - a.totalCal).slice(0, 6);
        const topWrap = document.getElementById('insTopFoodsList');
        topWrap.innerHTML = topFoods.length ? topFoods.map((f, idx) => `
          <div class="flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl border border-slate-100 bg-slate-50/70">
            <div class="flex items-center gap-2.5 min-w-0">
              <span class="w-6 h-6 rounded-lg bg-emerald-100 text-emerald-800 text-[11px] font-extrabold flex items-center justify-center shrink-0">${idx + 1}</span>
              <div class="min-w-0">
                <div class="text-xs font-bold text-slate-900 truncate">${escapeHtml(f.name)}</div>
                <div class="text-[11px] text-slate-500">Logged ${f.count}× · Avg ${Math.round(f.totalCal / f.count)} kcal · ${Math.round(f.totalPro / f.count)}g P</div>
              </div>
            </div>
            <span class="text-xs font-extrabold text-emerald-700 shrink-0 tabular-nums">${Math.round(f.totalCal).toLocaleString()} kcal</span>
          </div>
        `).join('') : `<div class="text-center py-8 text-xs text-slate-400">No meals logged in the last ${days} days yet.</div>`;
      }

      // ==================== AI PHOTO & TEXT SCANNER ====================
      function setPreviewImage(dataUrl, mime, rawBase64) {
        currentImageDataUrl = dataUrl;
        currentImageThumbUrl = null;
        currentImageMime = mime || 'image/jpeg';
        currentImageBase64 = rawBase64;
        makeTinyThumb(dataUrl).then(t => { if (currentImageDataUrl === dataUrl) currentImageThumbUrl = t; });
        document.getElementById('imagePreview').src = dataUrl;
        document.getElementById('uploadPlaceholder').classList.add('hidden');
        document.getElementById('imagePreviewWrap').classList.remove('hidden');
        document.getElementById('scanErrorBox').classList.add('hidden');
      }

      function clearPreviewImage() {
        currentImageBase64 = null;
        currentImageDataUrl = null;
        currentImageThumbUrl = null;
        document.getElementById('mealPhotoInput').value = '';
        document.getElementById('mealGalleryInput').value = '';
        document.getElementById('imagePreview').src = '';
        document.getElementById('imagePreviewWrap').classList.add('hidden');
        document.getElementById('uploadPlaceholder').classList.remove('hidden');
        document.getElementById('scanErrorBox').classList.add('hidden');
      }

      function handleFileSelected(file) {
        if (!file || !file.type.startsWith('image/')) {
          showToast('Please select a valid image file', 'error');
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const rawUrl = reader.result;
          const img = new Image();
          img.onload = () => {
            try {
              const maxSide = 1024;
              const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
              const w = Math.max(1, Math.round(img.width * scale));
              const h = Math.max(1, Math.round(img.height * scale));
              const c = document.createElement('canvas');
              c.width = w;
              c.height = h;
              c.getContext('2d').drawImage(img, 0, 0, w, h);
              const compressed = c.toDataURL('image/jpeg', 0.82);
              setPreviewImage(compressed, 'image/jpeg', compressed.split(',')[1]);
            } catch (e) {
              setPreviewImage(rawUrl, file.type || 'image/jpeg', rawUrl.split(',')[1]);
            }
          };
          img.onerror = () => setPreviewImage(rawUrl, file.type || 'image/jpeg', rawUrl.split(',')[1]);
          img.src = rawUrl;
        };
        reader.readAsDataURL(file);
      }

      let addedScanBoosts = new Map();
      const NON_VEG_BLOCK_RE = /\b(chicken|egg|eggs|omelette|omelet|fish|salmon|tuna|tilapia|cod|mutton|beef|pork|shrimp|prawn|prawns|meat|bacon|ham|turkey|lamb|crab|lobster|sausage|salami|anchovy|sardine|keema|biryani\s+chicken)\b/i;

      function getFilteredScanBoosts() {
        if (!baseScanResult || !Array.isArray(baseScanResult.boosts)) return [];
        return baseScanResult.boosts
          .filter(b => b && typeof b.name === 'string' && b.name.trim() && Number(b.protein) > 0)
          .filter(b => !NON_VEG_BLOCK_RE.test(b.name) && !NON_VEG_BLOCK_RE.test(b.why || ''))
          .slice(0, 3);
      }

      function renderScanBoosts() {
        const wrap = document.getElementById('resBoostsWrap');
        const list = document.getElementById('resBoostsList');
        const gapBadge = document.getElementById('resProteinGapBadge');
        if (!wrap || !list) return;

        const boosts = getFilteredScanBoosts();
        if (!boosts.length) {
          wrap.classList.add('hidden');
          list.innerHTML = '';
          return;
        }
        wrap.classList.remove('hidden');

        if (gapBadge) {
          const uData = getUserData();
          const dayKey = selectedDate || getTodayKey();
          const eatenPro = (uData.logs || [])
            .filter(l => l.date === dayKey)
            .reduce((sum, m) => sum + (Number(m.protein) || 0), 0);
          const pTarget = Math.max(1, Number(uData.settings?.proteinTarget) || 130);
          const mealPro = Number(document.getElementById('resProtein')?.value) || Math.round((baseScanResult.protein || 0) * (currentMultiplier || 1));
          const leftAfter = Math.max(0, Math.round(pTarget - (eatenPro + mealPro)));
          gapBadge.textContent = leftAfter > 0 ? `${leftAfter}g P left after meal` : 'Hits daily protein goal!';
        }

        list.innerHTML = boosts.map((b, idx) => {
          const isAdded = addedScanBoosts.has(idx);
          const pro = Math.round(Number(b.protein) || 0);
          const cal = Math.round(Number(b.calories) || 0);
          const why = b.why ? `<div class="text-[11px] text-slate-500 leading-snug mt-0.5">${escapeHtml(b.why)}</div>` : '';
          return `
            <div class="flex items-center justify-between gap-2.5 bg-white rounded-xl px-3 py-2.5 border ${isAdded ? 'border-emerald-300' : 'border-emerald-100'}">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="text-xs font-bold text-slate-900 leading-snug">${escapeHtml(b.name)}</span>
                  ${isAdded ? '<span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800">Added</span>' : ''}
                </div>
                ${why}
                <div class="text-[11px] font-bold text-emerald-700 mt-1 tabular-nums">+${pro}g P · +${cal} kcal</div>
              </div>
              <button type="button" data-boost-idx="${idx}" class="shrink-0 px-3 py-1.5 rounded-lg text-xs font-bold transition-all active:scale-95 ${
                isAdded
                  ? 'bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200'
                  : 'bg-emerald-700 hover:bg-emerald-800 text-white'
              }">
                ${isAdded ? 'Remove' : '+ Add'}
              </button>
            </div>
          `;
        }).join('');

        if (!list.dataset.boostBound) {
          list.dataset.boostBound = '1';
          list.addEventListener('click', (e) => {
            const btn = e.target.closest('button[data-boost-idx]');
            if (!btn || !baseScanResult) return;
            const idx = Number(btn.dataset.boostIdx);
            const currentBoosts = getFilteredScanBoosts();
            const boost = currentBoosts[idx];
            if (!boost) return;

            const mult = currentMultiplier || 1;
            const nameInput = document.getElementById('resMealName');

            if (addedScanBoosts.has(idx)) {
              const entry = addedScanBoosts.get(idx);
              addedScanBoosts.delete(idx);
              baseScanResult.calories = Math.max(0, (Number(baseScanResult.calories) || 0) - entry.baseCal);
              baseScanResult.protein = Math.max(0, (Number(baseScanResult.protein) || 0) - entry.basePro);
              baseScanResult.carbs = Math.max(0, (Number(baseScanResult.carbs) || 0) - entry.baseCarb);
              baseScanResult.fat = Math.max(0, (Number(baseScanResult.fat) || 0) - entry.baseFat);
              baseScanResult.fiber = Math.max(0, (Number(baseScanResult.fiber) || 0) - entry.baseFib);
              if (Array.isArray(baseScanResult.items)) {
                baseScanResult.items = baseScanResult.items.filter(it => it._boostIdx !== idx);
              }
              if (nameInput && nameInput.value) {
                const suffix = ` + ${entry.name}`;
                if (nameInput.value.includes(suffix)) {
                  nameInput.value = nameInput.value.replace(suffix, '').trim();
                }
              }
              updatePortionMultiplier(mult);
              showToast(`Removed ${entry.name}`);
              return;
            }

            const addCal = Number(boost.calories) || 0;
            const addPro = Number(boost.protein) || 0;
            const addCarb = Number(boost.carbs) || 0;
            const addFat = Number(boost.fat) || 0;
            const addFib = Number(boost.fiber) || 0;
            const entry = {
              name: boost.name,
              baseCal: addCal / mult,
              basePro: addPro / mult,
              baseCarb: addCarb / mult,
              baseFat: addFat / mult,
              baseFib: addFib / mult
            };
            addedScanBoosts.set(idx, entry);

            baseScanResult.calories = (Number(baseScanResult.calories) || 0) + entry.baseCal;
            baseScanResult.protein = (Number(baseScanResult.protein) || 0) + entry.basePro;
            baseScanResult.carbs = (Number(baseScanResult.carbs) || 0) + entry.baseCarb;
            baseScanResult.fat = (Number(baseScanResult.fat) || 0) + entry.baseFat;
            baseScanResult.fiber = (Number(baseScanResult.fiber) || 0) + entry.baseFib;
            if (!Array.isArray(baseScanResult.items)) baseScanResult.items = [];
            baseScanResult.items.push({
              name: `+ ${boost.name}`,
              calories: entry.baseCal,
              protein: entry.basePro,
              carbs: entry.baseCarb,
              fat: entry.baseFat,
              _boostIdx: idx
            });

            if (nameInput && nameInput.value && !nameInput.value.toLowerCase().includes(boost.name.toLowerCase())) {
              nameInput.value = `${nameInput.value} + ${boost.name}`;
            }

            updatePortionMultiplier(mult);
            showToast(`Added ${boost.name} (+${Math.round(addPro)}g protein)`);
          });
        }
        if (window.lucide) lucide.createIcons();
      }

      function displayScanResult(data, sourceLabel = 'NutriLens') {
        baseScanResult = JSON.parse(JSON.stringify(data));
        currentMultiplier = 1;
        addedScanBoosts = new Map();
        document.getElementById('scanEmptyResult').classList.add('hidden');
        document.getElementById('scanResultCard').classList.remove('hidden');
        document.getElementById('scanSourceBadge').textContent = sourceLabel;
        document.getElementById('scanConfidenceBadge').textContent = data.confidence || 'Estimated';
        document.getElementById('resMealName').value = data.name || 'Analyzed Meal';
        document.getElementById('resServingText').textContent = data.serving || '1 serving';
        updatePortionMultiplier(1);
      }

      function updatePortionMultiplier(mult) {
        currentMultiplier = mult;
        document.querySelectorAll('.portion-btn').forEach(btn => {
          const active = Number(btn.dataset.mult) === mult;
          btn.className = active
            ? 'portion-btn px-2.5 py-1 rounded-lg text-xs font-semibold bg-white text-emerald-700 shadow-sm'
            : 'portion-btn px-2.5 py-1 rounded-lg text-xs font-semibold text-slate-600 hover:bg-white';
        });
        if (!baseScanResult) return;
        document.getElementById('resCaloriesBig').textContent = Math.round((baseScanResult.calories || 0) * mult);
        document.getElementById('resProtein').value = Math.round((baseScanResult.protein || 0) * mult);
        document.getElementById('resCarbs').value = Math.round((baseScanResult.carbs || 0) * mult);
        document.getElementById('resFat').value = Math.round((baseScanResult.fat || 0) * mult);
        document.getElementById('resFiber').value = Math.round((baseScanResult.fiber || 0) * mult);

        const list = document.getElementById('resItemsList');
        const items = Array.isArray(baseScanResult.items) ? baseScanResult.items : [];
        list.innerHTML = items.length ? items.map(it => `
          <div class="flex items-center justify-between text-xs bg-slate-50 rounded-lg px-3 py-2 border border-slate-100">
            <span class="font-medium text-slate-700 truncate pr-2">${escapeHtml(it.name)}</span>
            <span class="font-bold text-slate-900 tabular-nums shrink-0">${Math.round((it.calories || 0) * mult)} kcal</span>
          </div>
        `).join('') : '<div class="text-xs text-slate-400">No component breakdown provided.</div>';
        renderScanBoosts();
      }

      async function stopBarcodeScanner() {
        if (html5QrScanner && barcodeRunning) {
          try { await html5QrScanner.stop(); } catch (e) {}
          try { html5QrScanner.clear(); } catch (e) {}
        }
        barcodeRunning = false;
        const act = document.getElementById('barcodeScannerActive');
        const ph = document.getElementById('barcodePlaceholder');
        if (act) act.classList.add('hidden');
        if (ph) ph.classList.remove('hidden');
      }

      async function startBarcodeScanner() {
        const errBox = document.getElementById('scanErrorBox');
        errBox.classList.add('hidden');
        if (typeof Html5Qrcode === 'undefined') {
          errBox.textContent = 'Barcode camera library could not load. Enter the barcode number manually below.';
          errBox.classList.remove('hidden');
          return;
        }
        await stopBarcodeScanner();
        document.getElementById('barcodePlaceholder').classList.add('hidden');
        document.getElementById('barcodeScannerActive').classList.remove('hidden');
        document.getElementById('barcodeStatusText').textContent = 'Starting camera...';

        try {
          html5QrScanner = new Html5Qrcode('barcodeReader');
          barcodeRunning = true;
          await html5QrScanner.start(
            { facingMode: 'environment' },
            { fps: 10, qrbox: { width: 240, height: 120 } },
            async decodedText => {
              const code = String(decodedText || '').replace(/[^0-9]/g, '');
              if (code.length < 6) return;
              document.getElementById('manualBarcodeInput').value = code;
              await stopBarcodeScanner();
              lookupBarcodeProduct(code);
            },
            () => {}
          );
          document.getElementById('barcodeStatusText').textContent = 'Point rear camera at any food barcode...';
        } catch (err) {
          barcodeRunning = false;
          document.getElementById('barcodeScannerActive').classList.add('hidden');
          document.getElementById('barcodePlaceholder').classList.remove('hidden');
          errBox.textContent = 'Camera permission denied or unavailable. Type the barcode digits below to look it up.';
          errBox.classList.remove('hidden');
        }
      }

      async function lookupBarcodeProduct(rawCode) {
        const errBox = document.getElementById('scanErrorBox');
        errBox.classList.add('hidden');
        const code = String(rawCode || '').replace(/[^0-9]/g, '').trim();
        if (code.length < 6) {
          errBox.textContent = 'Please enter a valid barcode number (at least 6 digits).';
          errBox.classList.remove('hidden');
          return;
        }
        const btn = document.getElementById('lookupBarcodeBtn');
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Searching...';

        try {
          // 1. Check NutriLens Custom Barcode Database first (instant, Admin-curated)
          let customHit = null;
          if (CLOUD_ENABLED) {
            try {
              customHit = await sbRpc('nl_barcode_lookup', { p_barcode: code });
            } catch (e) {}
          } else {
            customHit = (db.customBarcodes || []).find(b => b.barcode === code) || null;
          }
          if (customHit && customHit.name) {
            const servG = Math.max(1, Number(customHit.serving_g) || 100);
            const scale = servG / 100;
            const bName = (customHit.brand || '').trim();
            const pName = (customHit.name || '').trim();
            const fullName = bName && !pName.toLowerCase().includes(bName.toLowerCase()) ? `${bName} ${pName}` : pName;
            const sLabel = (customHit.serving_label || '').trim() || (servG === 100 ? 'Per 100g' : `1 serving (${servG}g)`);
            displayScanResult({
              name: fullName,
              serving: `${sLabel} • Custom DB`,
              confidence: 'NutriLens Verified',
              calories: Math.round((Number(customHit.kcal_100g) || 0) * scale),
              protein: Math.round((Number(customHit.protein_100g) || 0) * scale * 10) / 10,
              carbs: Math.round((Number(customHit.carbs_100g) || 0) * scale * 10) / 10,
              fat: Math.round((Number(customHit.fat_100g) || 0) * scale * 10) / 10,
              fiber: Math.round((Number(customHit.fiber_100g) || 0) * scale * 10) / 10,
              items: [{
                name: fullName,
                portion: `${servG}g (base: ${Math.round(Number(customHit.kcal_100g) || 0)} kcal / 100g)`,
                calories: Math.round((Number(customHit.kcal_100g) || 0) * scale),
                protein: Math.round((Number(customHit.protein_100g) || 0) * scale * 10) / 10
              }],
              notes: `Barcode ${code} matched from NutriLens Custom Database. Use multiplier to adjust portion.`
            }, 'NutriLens Barcode DB');
            showToast(`Found "${fullName}" in Custom DB!`);
            return;
          }

          // 2. Fallback to Open Food Facts
          const resp = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`);
          if (!resp.ok) throw new Error('Product not found in Open Food Facts database.');
          const json = await resp.json();
          if (json.status !== 1 || !json.product) {
            throw new Error(`No nutrition entry found for barcode ${code}. Try Photo or Describe mode instead.`);
          }
          const p = json.product;
          const n = p.nutriments || {};
          const hasServing = n['energy-kcal_serving'] != null && Number(n['energy-kcal_serving']) > 0;
          const cal = Math.round(Number(hasServing ? n['energy-kcal_serving'] : (n['energy-kcal_100g'] || (n['energy-kj_100g'] ? n['energy-kj_100g'] / 4.184 : 0))) || 0);
          const pro = Math.round(Number(hasServing ? n['proteins_serving'] : n['proteins_100g']) || 0);
          const carb = Math.round(Number(hasServing ? n['carbohydrates_serving'] : n['carbohydrates_100g']) || 0);
          const fat = Math.round(Number(hasServing ? n['fat_serving'] : n['fat_100g']) || 0);
          const fib = Math.round(Number(hasServing ? n['fiber_serving'] : n['fiber_100g']) || 0);

          const brand = (p.brands || '').split(',')[0].trim();
          const title = (p.product_name || `Packaged Item (${code})`).trim();
          const displayName = brand && !title.toLowerCase().includes(brand.toLowerCase()) ? `${brand} ${title}` : title;
          const servingLabel = hasServing && p.serving_size ? `1 serving (${p.serving_size})` : 'Per 100g (use multiplier to adjust)';

          displayScanResult({
            name: displayName,
            serving: servingLabel,
            confidence: 'Verified Label',
            calories: cal,
            protein: pro,
            carbs: carb,
            fat: fat,
            fiber: fib,
            items: [{ name: `${displayName} (${servingLabel})`, calories: cal, protein: pro, carbs: carb, fat: fat, fiber: fib }]
          }, `Barcode · ${code}`);
          showToast(`Found "${displayName}"!`);
        } catch (err) {
          errBox.textContent = err.message || 'Could not look up that barcode. Check your internet connection or try Describe mode.';
          errBox.classList.remove('hidden');
        } finally {
          btn.disabled = false;
          btn.textContent = origText;
        }
      }

      function setScanMode(mode) {
        if (mode !== 'barcode') stopBarcodeScanner();
        scanMode = mode;
        const uData = getUserData();
        if (!uData.ui) uData.ui = {};
        uData.ui.scanMode = mode;
        saveDB();
        const isPhoto = mode === 'photo';
        const isText = mode === 'text';
        const isBarcode = mode === 'barcode';
        document.getElementById('photoModePanel').classList.toggle('hidden', !isPhoto);
        document.getElementById('textModePanel').classList.toggle('hidden', !isText);
        document.getElementById('barcodeModePanel').classList.toggle('hidden', !isBarcode);
        document.getElementById('analyzeMealBtn').classList.toggle('hidden', isBarcode);

        const activeCls = 'py-2 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 bg-white text-emerald-800 shadow-sm';
        const idleCls = 'py-2 px-2 rounded-lg text-xs font-bold transition-all flex items-center justify-center gap-1.5 text-slate-600 hover:text-slate-900';
        document.getElementById('modePhotoBtn').className = isPhoto ? activeCls : idleCls;
        document.getElementById('modeTextBtn').className = isText ? activeCls : idleCls;
        document.getElementById('modeBarcodeBtn').className = isBarcode ? activeCls : idleCls;
        document.getElementById('scanErrorBox').classList.add('hidden');
      }

      const DEMO_FOOD_DB = [
        { keys: ['roti', 'chapati', 'phulka'], label: 'Whole Wheat Roti', cal: 85, p: 3, c: 16, f: 1, fib: 2.5 },
        { keys: ['paratha', 'parantha'], label: 'Wheat Paratha', cal: 185, p: 4, c: 25, f: 7, fib: 3 },
        { keys: ['dal', 'lentil', 'sambar'], label: 'Dal (1 bowl)', cal: 175, p: 10, c: 25, f: 4, fib: 6 },
        { keys: ['rice', 'chawal', 'pulao'], label: 'Steamed Rice (1 cup)', cal: 205, p: 4, c: 45, f: 0.5, fib: 1 },
        { keys: ['biryani'], label: 'Biryani (1 plate)', cal: 490, p: 22, c: 62, f: 16, fib: 3 },
        { keys: ['paneer'], label: 'Paneer (100g)', cal: 265, p: 18, c: 4, f: 20, fib: 0 },
        { keys: ['egg', 'eggs', 'omelette'], label: 'Egg', cal: 75, p: 6.5, c: 0.5, f: 5, fib: 0 },
        { keys: ['chicken'], label: 'Grilled Chicken (100g)', cal: 165, p: 31, c: 0, f: 3.6, fib: 0 },
        { keys: ['poha'], label: 'Poha (1 bowl)', cal: 270, p: 6, c: 46, f: 7, fib: 4 },
        { keys: ['oats', 'oatmeal'], label: 'Oats (1 bowl)', cal: 190, p: 7, c: 32, f: 3.5, fib: 5 },
        { keys: ['idli'], label: 'Idli', cal: 65, p: 2, c: 13, f: 0.5, fib: 1 },
        { keys: ['dosa'], label: 'Plain Dosa', cal: 165, p: 4, c: 29, f: 3.5, fib: 2 },
        { keys: ['curd', 'yogurt', 'dahi'], label: 'Plain Curd (1 cup)', cal: 110, p: 6, c: 8, f: 5, fib: 0 },
        { keys: ['salad', 'kachumber', 'veggies', 'vegetables'], label: 'Fresh Salad / Veggies', cal: 45, p: 2, c: 9, f: 0.5, fib: 3.5 },
        { keys: ['ghee', 'butter', 'oil'], label: 'Ghee / Oil (1 tsp)', cal: 45, p: 0, c: 0, f: 5, fib: 0 },
        { keys: ['toast', 'bread'], label: 'Whole Wheat Toast', cal: 80, p: 3.5, c: 14, f: 1, fib: 2 },
        { keys: ['banana'], label: 'Banana', cal: 105, p: 1.3, c: 27, f: 0.4, fib: 3 },
        { keys: ['apple'], label: 'Apple', cal: 95, p: 0.5, c: 25, f: 0.3, fib: 4.5 },
        { keys: ['milk'], label: 'Milk (1 glass)', cal: 140, p: 8, c: 12, f: 6, fib: 0 },
        { keys: ['peanut', 'peanuts', 'almond', 'almonds', 'nuts'], label: 'Nuts / Peanuts', cal: 120, p: 5, c: 4, f: 10, fib: 2 },
        { keys: ['whey', 'protein shake'], label: 'Whey Protein (1 scoop)', cal: 120, p: 24, c: 3, f: 1.5, fib: 0 },
        { keys: ['chana', 'rajma', 'chole', 'sprouts'], label: 'Legumes / Sprouts (1 bowl)', cal: 210, p: 12, c: 34, f: 3, fib: 9 }
      ];

      function estimateTextMealLocally(text) {
        const parts = text.split(/,| and |\+|&|\n/i).map(s => s.trim()).filter(Boolean);
        const items = [];
        parts.forEach(raw => {
          const lower = raw.toLowerCase();
          const match = DEMO_FOOD_DB.find(entry => entry.keys.some(k => lower.includes(k)));
          if (match) {
            let mult = 1;
            const gMatch = lower.match(/(\d+(?:\.\d+)?)\s*g\b/);
            const numMatch = lower.match(/^(\d+(?:\.\d+)?)\b/);
            if (gMatch && (match.keys.includes('paneer') || match.keys.includes('chicken'))) {
              mult = Math.max(0.25, Number(gMatch[1]) / 100);
            } else if (numMatch) {
              mult = Math.min(8, Math.max(0.25, Number(numMatch[1])));
            }
            items.push({
              name: raw.charAt(0).toUpperCase() + raw.slice(1),
              calories: Math.round(match.cal * mult),
              protein: Math.round(match.p * mult),
              carbs: Math.round(match.c * mult),
              fat: Math.round(match.f * mult),
              fiber: Math.round(match.fib * mult)
            });
          } else if (raw.length > 2) {
            items.push({ name: raw.charAt(0).toUpperCase() + raw.slice(1), calories: 140, protein: 5, carbs: 18, fat: 5, fiber: 2 });
          }
        });
        const totals = items.reduce((a, b) => ({
          calories: a.calories + b.calories,
          protein: a.protein + b.protein,
          carbs: a.carbs + b.carbs,
          fat: a.fat + b.fat,
          fiber: a.fiber + (b.fiber || 0)
        }), { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 });
        return {
          name: items.length === 1 ? items[0].name : items.slice(0, 2).map(i => i.name.split(' ').slice(0, 3).join(' ')).join(' + '),
          serving: 'Described meal portion',
          confidence: 'Demo estimate',
          ...totals,
          items
        };
      }

      async function runGeminiAnalysis() {
        const errBox = document.getElementById('scanErrorBox');
        errBox.classList.add('hidden');
        const textDesc = document.getElementById('textMealInput').value.trim();
        const photoNote = document.getElementById('scanNotesInput').value.trim();
        const isTextOnly = scanMode === 'text' || (!currentImageBase64 && !currentImageDataUrl && (textDesc || photoNote));
        const mealDescription = scanMode === 'text' ? textDesc : (photoNote || textDesc);

        if (isTextOnly && !mealDescription) {
          showToast('Write what you ate first (e.g. 2 rotis and 1 bowl dal)', 'error');
          return;
        }
        if (!isTextOnly && !currentImageBase64 && !currentImageDataUrl) {
          showToast('Take a photo, upload an image, or switch to Describe Meal', 'error');
          return;
        }

        const scanLimit = getDailyScanLimit();
        if (!isAdminSession() && scanLimit > 0 && getTodayScanCount() >= scanLimit) {
          errBox.textContent = `Daily scan limit reached (${scanLimit}/${scanLimit}). Try again tomorrow or log manually.`;
          errBox.classList.remove('hidden');
          showToast(`Daily scan limit reached (${scanLimit}/${scanLimit})`, 'error');
          return;
        }

        const apiKey = (db.sharedApi?.apiKey || '').trim();
        const model = db.sharedApi?.model || 'gemini-3.8-flash';

        if (CLOUD_ENABLED) {
          const overlay = document.getElementById('scanOverlay');
          const btn = document.getElementById('analyzeMealBtn');
          const btnText = document.getElementById('analyzeBtnText');
          if (!isTextOnly) overlay.classList.remove('hidden');
          btn.disabled = true;
          btnText.textContent = 'Analyzing meal...';
          try {
            const res = await fetch(PROXY_URL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'apikey': SB_KEY,
                'Authorization': `Bearer ${SB_KEY}`
              },
              body: JSON.stringify({
                sessionToken: cloudToken,
                mode: isTextOnly ? 'text' : 'photo',
                textDescription: mealDescription,
                photoNote,
                imageBase64: isTextOnly ? null : currentImageBase64,
                imageMime: currentImageMime
              })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data?.error || `Analysis error (${res.status})`);
            const parsed = data.meal;
            if (!parsed) throw new Error('Empty response from analysis server.');
            parsed.image = isTextOnly ? undefined : currentImageDataUrl;
            recordMealScanUsage();
            displayScanResult(parsed, 'NutriLens');
            showToast('Meal analyzed successfully!');
          } catch (err) {
            errBox.textContent = `Could not analyze meal: ${err.message}`;
            errBox.classList.remove('hidden');
          } finally {
            overlay.classList.add('hidden');
            btn.disabled = false;
            btnText.textContent = 'Analyze Meal';
          }
          return;
        }

        if (!apiKey) {
          if (isTextOnly) {
            const btn = document.getElementById('analyzeMealBtn');
            const btnText = document.getElementById('analyzeBtnText');
            btn.disabled = true;
            btnText.textContent = 'Estimating nutrition...';
            setTimeout(() => {
              btn.disabled = false;
              btnText.textContent = 'Analyze Meal';
              displayScanResult(estimateTextMealLocally(mealDescription), 'Demo Mode');
              showToast('Demo estimate ready — Admin can enable live scanning in Goals', 'info');
            }, 400);
            return;
          }
          errBox.textContent = isAdminSession()
            ? 'Configure your shared Gemini API key in "Goals" (or Supabase Edge Function Secret) to analyze meal photos.'
            : 'Ask your Admin to enable live meal photo analysis in settings.';
          errBox.classList.remove('hidden');
          return;
        }

        const boostRules = `Also include "boosts": an array of 2 to 3 realistic protein-boosting add-ons that can be added to or paired with THIS exact meal.
STRICT RULES for "boosts":
1. 100% VEGETARIAN ONLY — NEVER suggest eggs, chicken, fish, seafood, meat, or any non-vegetarian food.
2. MUST match the exact dish type, cuisine, and flavor profile so it is realistic to actually eat together:
   - Sweet meals (oats, smoothies, shakes, pancakes, fruit bowls, cereal, sweet toast): suggest options like whey protein scoop, Greek yogurt, peanut butter, chia/pumpkin seeds, toned milk, or roasted almonds/peanuts. NEVER suggest savory items like paneer, dal, soya chunks, or chana.
   - Savory Indian meals (dal, roti, rice, sabzi, khichdi, poha, upma, dosa, idli, paratha, pulao): suggest options like grilled/raw paneer, tofu, soya chunks, curd/dahi/raita, roasted chana, sprouted moong salad, buttermilk/chaas, extra thick dal, or roasted peanuts (for poha/upma). NEVER suggest sweet items like whey protein or peanut butter.
   - Sandwiches, wraps, salads, pasta, noodles, bowls: suggest options like paneer/tofu slices, cheese, hummus, chickpeas/edamame/beans, hung curd dip, or roasted seeds.
   - If no realistic vegetarian add-on fits, return an empty array [].
3. ACCURATE NUTRITION & PORTION CLARITY (CRITICAL):
   - Always specify "(dry)" vs "(cooked/boiled)" for soya chunks, lentils, oats, etc., so portions are unambiguous.
   - Use accurate standard nutrition values (and ensure calories closely match protein*4 + carbs*4 + fat*9):
     * Soya chunks (dry): 50g = 172 kcal, 26g P, 16g C, 0.3g F | Soya chunks (boiled/cooked): 100g = 115 kcal, 17g P, 11g C, 0.2g F
     * Paneer (regular): 100g = 265 kcal, 18g P, 3g C, 20g F (50g = 133 kcal, 9g P) | Low-fat paneer: 100g = 180 kcal, 20g P, 4g C, 9g F
     * Tofu (firm): 100g = 145 kcal, 15g P, 3g C, 8g F
     * Whey protein: 1 scoop (30g) = 120 kcal, 24g P, 3g C, 1.5g F
     * Curd / Dahi (toned): 200g (1 bowl) = 120 kcal, 7g P, 10g C, 6g F
     * Greek yogurt (plain): 100g = 90 kcal, 10g P, 4g C, 3g F
     * Roasted chana: 50g = 180 kcal, 10g P, 29g C, 2.5g F
     * Sprouted moong: 100g = 105 kcal, 8g P, 19g C, 0.5g F
     * Peanut butter: 2 tbsp (32g) = 190 kcal, 8g P, 6g C, 16g F
     * Toned milk: 250ml = 150 kcal, 8g P, 12g C, 7.5g F
     * Roasted peanuts: 30g = 175 kcal, 7.5g P, 5g C, 15g F`;

        const prompt = isTextOnly
          ? `Estimate realistic nutrition values (calories, protein, carbs, fat, fiber) for this meal description: "${mealDescription}".
${boostRules}
Return ONLY a valid JSON object matching this exact structure (numbers only, no units in numeric fields):
{
  "name": "Short dish name",
  "serving": "Estimated portion description",
  "confidence": "High confidence | Medium confidence | Estimate",
  "calories": 450,
  "protein": 22,
  "carbs": 55,
  "fat": 14,
  "fiber": 8,
  "items": [
    { "name": "Component name and qty", "calories": 200, "protein": 10, "carbs": 20, "fat": 6 }
  ],
  "boosts": [
    { "name": "100g grilled paneer", "why": "Pairs naturally with savory roti and dal", "calories": 265, "protein": 18, "carbs": 3, "fat": 20, "fiber": 0 }
  ]
}`
          : `Analyze this meal photo and estimate realistic nutrition values (calories, protein, carbs, fat, fiber). ${photoNote ? `Additional user note: "${photoNote}".` : ''}
${boostRules}
Return ONLY a valid JSON object matching this exact structure (numbers only, no units in numeric fields):
{
  "name": "Short dish name",
  "serving": "Estimated portion description",
  "confidence": "High confidence | Medium confidence | Estimate",
  "calories": 450,
  "protein": 22,
  "carbs": 55,
  "fat": 14,
  "fiber": 8,
  "items": [
    { "name": "Component name and qty", "calories": 200, "protein": 10, "carbs": 20, "fat": 6 }
  ],
  "boosts": [
    { "name": "100g grilled paneer", "why": "Pairs naturally with savory roti and dal", "calories": 265, "protein": 18, "carbs": 3, "fat": 20, "fiber": 0 }
  ]
}`;

        const overlay = document.getElementById('scanOverlay');
        const btn = document.getElementById('analyzeMealBtn');
        const btnText = document.getElementById('analyzeBtnText');
        if (!isTextOnly) overlay.classList.remove('hidden');
        btn.disabled = true;
        btnText.textContent = 'Analyzing meal...';

        try {
          const parts = [{ text: prompt }];
          if (!isTextOnly) {
            parts.push({ inline_data: { mime_type: currentImageMime, data: currentImageBase64 } });
          }
          const bodyStr = JSON.stringify({
            contents: [{ parts }],
            generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
          });
          const tryModels = [model, 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-flash-latest']
            .filter((m, idx, arr) => m && arr.indexOf(m) === idx);

          let json = null;
          let usedModel = model;
          let lastErr = null;

          for (const candidateModel of tryModels) {
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const res = await fetch(endpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: bodyStr
            });
            if (res.ok) {
              json = await res.json();
              usedModel = candidateModel;
              break;
            }
            const errBody = await res.json().catch(() => ({}));
            const msg = errBody?.error?.message || `API request failed (${res.status})`;
            lastErr = new Error(msg);
            const isModelIssue = res.status === 404 || /no longer available|not found|deprecated/i.test(msg);
            if (!isModelIssue) throw lastErr;
          }

          if (!json) throw lastErr || new Error('Could not reach meal analysis service.');
          if (usedModel !== db.sharedApi.model) {
            db.sharedApi.model = usedModel;
            saveDB();
          }

          const text = json?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!text) throw new Error('Meal analyzer returned an empty response.');
          const cleanText = text.replace(/```json|```/g, '').trim();
          const parsed = JSON.parse(cleanText);
          parsed.image = isTextOnly ? undefined : currentImageDataUrl;
          displayScanResult(parsed, 'NutriLens');
          showToast('Meal analyzed successfully!');
        } catch (err) {
          errBox.textContent = `Could not analyze meal: ${err.message}.`;
          errBox.classList.remove('hidden');
        } finally {
          overlay.classList.add('hidden');
          btn.disabled = false;
          btnText.textContent = 'Analyze Meal';
        }
      }

      // ==================== MEAL PLANNER ====================
      function getDayPlanTotals(day) {
        const dp = getUserData().planner[day] || {};
        return SLOTS.reduce((acc, s) => {
          const m = dp[s.key];
          if (!m) return acc;
          return {
            calories: acc.calories + (Number(m.calories) || 0),
            protein: acc.protein + (Number(m.protein) || 0),
            carbs: acc.carbs + (Number(m.carbs) || 0),
            fat: acc.fat + (Number(m.fat) || 0)
          };
        }, { calories: 0, protein: 0, carbs: 0, fat: 0 });
      }

      function renderPlanner() {
        const data = getUserData();
        const tabsWrap = document.getElementById('plannerDayTabs');
        tabsWrap.innerHTML = DAYS.map(d => {
          const active = d === selectedPlanDay && !showWeekOverview;
          return `<button data-plan-day="${d}" class="px-3.5 py-1.5 rounded-full text-xs font-bold transition-all shrink-0 ${active ? 'bg-emerald-700 text-white shadow-sm' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'}">${d}</button>`;
        }).join('');
        tabsWrap.querySelectorAll('[data-plan-day]').forEach(btn => {
          btn.addEventListener('click', () => {
            selectedPlanDay = btn.dataset.planDay;
            showWeekOverview = false;
            renderPlanner();
          });
        });

        document.getElementById('toggleWeekViewLabel').textContent = showWeekOverview ? 'Day Detail' : 'Week Overview';
        document.getElementById('plannerDayView').classList.toggle('hidden', showWeekOverview);
        document.getElementById('plannerWeekOverview').classList.toggle('hidden', !showWeekOverview);

        if (showWeekOverview) {
          const weekGrid = document.getElementById('plannerWeekOverview');
          weekGrid.innerHTML = DAYS.map(d => {
            const tot = getDayPlanTotals(d);
            const dp = data.planner[d] || {};
            return `
              <div class="card p-4 space-y-2.5 flex flex-col justify-between">
                <div>
                  <div class="flex items-center justify-between mb-2">
                    <span class="text-sm font-extrabold text-slate-900">${DAY_NAMES[d]}</span>
                    <span class="text-xs font-bold text-emerald-700 tabular-nums">${Math.round(tot.calories)} kcal</span>
                  </div>
                  <div class="space-y-1.5">
                    ${SLOTS.map(s => `
                      <div class="text-xs flex items-center justify-between gap-2 py-1 border-b border-slate-100 last:border-0">
                        <span class="text-slate-400 font-semibold shrink-0">${s.label[0]}</span>
                        <span class="text-slate-700 truncate flex-1">${dp[s.key] ? escapeHtml(dp[s.key].name) : '—'}</span>
                      </div>
                    `).join('')}
                  </div>
                </div>
                <button data-jump-day="${d}" class="w-full py-1.5 rounded-lg bg-slate-100 hover:bg-emerald-50 hover:text-emerald-700 text-xs font-semibold text-slate-700 mt-2">Edit ${d}</button>
              </div>
            `;
          }).join('');
          weekGrid.querySelectorAll('[data-jump-day]').forEach(btn => {
            btn.addEventListener('click', () => {
              selectedPlanDay = btn.dataset.jumpDay;
              showWeekOverview = false;
              renderPlanner();
            });
          });
        } else {
          document.getElementById('plannerDayBadge').textContent = selectedPlanDay.toUpperCase();
          document.getElementById('plannerDayTitle').textContent = DAY_NAMES[selectedPlanDay];
          const tot = getDayPlanTotals(selectedPlanDay);
          document.getElementById('plannerDayMacros').textContent = `${Math.round(tot.calories)} kcal • ${Math.round(tot.protein)}g P • ${Math.round(tot.carbs)}g C • ${Math.round(tot.fat)}g F`;
          const diff = Math.round(tot.calories - (Number(data.settings.calorieTarget) || 2000));
          const diffEl = document.getElementById('plannerTargetDiff');
          if (Math.abs(diff) <= 150) {
            diffEl.textContent = 'Right on target';
            diffEl.className = 'text-xs font-bold px-3 py-1 rounded-full bg-emerald-100 text-emerald-800';
          } else if (diff < 0) {
            diffEl.textContent = `${Math.abs(diff)} kcal under`;
            diffEl.className = 'text-xs font-bold px-3 py-1 rounded-full bg-sky-100 text-sky-800';
          } else {
            diffEl.textContent = `${diff} kcal over`;
            diffEl.className = 'text-xs font-bold px-3 py-1 rounded-full bg-amber-100 text-amber-800';
          }

          const dp = data.planner[selectedPlanDay] || {};
          const grid = document.getElementById('plannerSlotsGrid');
          grid.innerHTML = SLOTS.map(s => {
            const m = dp[s.key];
            return `
              <div class="card p-4 flex flex-col justify-between gap-3">
                <div class="flex items-center justify-between">
                  <div class="flex items-center gap-2">
                    <span class="w-8 h-8 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center"><i data-lucide="${s.icon}" class="w-4 h-4"></i></span>
                    <span class="text-sm font-bold text-slate-900">${s.label}</span>
                  </div>
                  ${m ? `<button data-plan-log-slot="${s.key}" class="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-[11px] font-bold">Log Today</button>` : ''}
                </div>
                ${m ? `
                  <div class="flex items-center gap-3">
                    ${m.image ? `<img src="${escapeHtml(m.image)}" alt="${escapeHtml(m.name)}" class="w-14 h-14 rounded-xl object-cover shrink-0 border border-slate-100" />` : `<div class="w-14 h-14 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center shrink-0"><i data-lucide="utensils" class="w-5 h-5"></i></div>`}
                    <div class="min-w-0 flex-1">
                      <div class="text-sm font-bold text-slate-900 truncate">${escapeHtml(m.name)}</div>
                      <div class="text-xs text-slate-500 mt-0.5">${Math.round(m.calories)} kcal • P ${m.protein}g · C ${m.carbs}g · F ${m.fat}g</div>
                      <div class="flex items-center gap-2 mt-2">
                        <button data-plan-swap="${s.key}" class="text-[11px] font-semibold text-emerald-700 hover:underline">Swap</button>
                        <button data-plan-remove="${s.key}" class="text-[11px] font-semibold text-rose-600 hover:underline">Remove</button>
                      </div>
                    </div>
                  </div>
                ` : `
                  <div class="border border-dashed border-slate-200 rounded-xl p-4 text-center">
                    <div class="text-xs text-slate-400 mb-2">Empty slot</div>
                    <button data-plan-swap="${s.key}" class="px-3 py-1 rounded-full bg-slate-100 hover:bg-emerald-50 hover:text-emerald-700 text-xs font-semibold text-slate-700">Add from Library</button>
                  </div>
                `}
              </div>
            `;
          }).join('');

          grid.querySelectorAll('[data-plan-remove]').forEach(btn => {
            btn.addEventListener('click', () => {
              data.planner[selectedPlanDay][btn.dataset.planRemove] = null;
              saveDB();
              renderPlanner();
            });
          });
          grid.querySelectorAll('[data-plan-swap]').forEach(btn => {
            btn.addEventListener('click', () => {
              const slotKey = btn.dataset.planSwap;
              const allMeals = getAllLibraryMeals();
              if (!allMeals.length) {
                showToast('Create a custom meal in your Meal Library first', 'info');
                openMealModal('library', slotKey);
                return;
              }
              const candidates = allMeals.filter(m => m.slot === slotKey);
              const pool = candidates.length ? candidates : allMeals;
              const currentId = data.planner[selectedPlanDay][slotKey]?.id;
              const others = pool.filter(m => m.id !== currentId);
              const pick = (others.length ? others : pool)[Math.floor(Math.random() * (others.length ? others.length : pool.length))];
              data.planner[selectedPlanDay][slotKey] = pick;
              saveDB();
              renderPlanner();
              showToast(`Assigned ${pick.name}`);
            });
          });
          grid.querySelectorAll('[data-plan-log-slot]').forEach(btn => {
            btn.addEventListener('click', () => {
              const m = data.planner[selectedPlanDay][btn.dataset.planLogSlot];
              if (!m) return;
              data.logs.push({
                id: uid('log'), date: selectedDate, slot: btn.dataset.planLogSlot,
                name: m.name, serving: m.serving || '1 serving', calories: m.calories,
                protein: m.protein, carbs: m.carbs, fat: m.fat, fiber: m.fiber || 0,
                source: 'planner', image: m.image
              });
              saveDB();
              showToast(`Logged ${m.name} to Today`);
            });
          });
        }

        renderLibrary();
        if (window.lucide) lucide.createIcons();
      }

      function renderLibraryCard(m) {
        const ingSummary = Array.isArray(m.ingredients) && m.ingredients.length
          ? m.ingredients.map(i => i[1] ? `${i[0]} (${i[1]})` : i[0]).join(', ')
          : '';
        return `
          <div class="rounded-2xl border border-slate-200 bg-white p-3.5 hover:border-emerald-400 transition-all flex flex-col justify-between gap-2.5">
            <div>
              <div class="flex items-start justify-between gap-2">
                <div class="text-sm font-bold text-slate-900 leading-snug">${escapeHtml(m.name)}</div>
                <span class="text-xs font-extrabold text-emerald-700 shrink-0 tabular-nums">${Math.round(m.calories)} kcal</span>
              </div>
              <div class="flex flex-wrap items-center gap-1.5 mt-1.5">
                <span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 capitalize">${escapeHtml(m.slot || 'lunch')}</span>
                ${m.veg ? `<span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">Veg</span>` : `<span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-orange-50 text-orange-700">Egg</span>`}
                ${m.prep ? `<span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-50 text-slate-600 border border-slate-200">${escapeHtml(m.prep)}</span>` : ''}
                ${m.isCustom ? `<span class="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700">Custom</span>` : ''}
              </div>
              <div class="text-[11px] font-semibold text-slate-700 mt-2 leading-snug">Amount: ${escapeHtml(m.serving || '1 serving')}</div>
              <div class="flex flex-wrap items-center gap-1.5 mt-2 text-[11px] font-bold tabular-nums">
                <span class="px-2 py-0.5 rounded-md bg-sky-50 text-sky-700">P ${m.protein}g</span>
                <span class="px-2 py-0.5 rounded-md bg-amber-50 text-amber-700">C ${m.carbs}g</span>
                <span class="px-2 py-0.5 rounded-md bg-rose-50 text-rose-700">F ${m.fat}g</span>
                <span class="px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700">Fib ${m.fiber || 0}g</span>
              </div>
              ${ingSummary ? `<div class="text-[11px] text-slate-500 mt-2 leading-snug line-clamp-2"><span class="font-semibold text-slate-600">Ingredients:</span> ${escapeHtml(ingSummary)}</div>` : ''}
            </div>
            <div class="flex items-center gap-1.5 pt-2 border-t border-slate-100">
              <button data-assign-lib="${m.id}" class="flex-1 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-bold">+ Plan (${selectedPlanDay})</button>
              <button data-log-lib="${m.id}" class="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold">Log</button>
              ${m.isCustom ? `<button data-del-lib="${m.id}" class="p-1.5 rounded-lg hover:bg-rose-50 text-slate-400 hover:text-rose-600" title="Delete custom meal"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>` : ''}
            </div>
          </div>
        `;
      }

      function renderLibrary() {
        const data = getUserData();
        const allMeals = getAllLibraryMeals();
        const q = (document.getElementById('librarySearchInput').value || '').toLowerCase().trim();
        const filtered = allMeals.filter(m => {
          const ingText = Array.isArray(m.ingredients) ? m.ingredients.map(i => i[0]).join(' ').toLowerCase() : '';
          const matchQ = !q || m.name.toLowerCase().includes(q) || (m.serving || '').toLowerCase().includes(q) || ingText.includes(q);
          if (!matchQ) return false;
          if (libraryFilter === 'veg') return !!m.veg;
          if (libraryFilter === 'custom') return !!m.isCustom;
          if (libraryFilter !== 'all') return m.category === libraryFilter;
          return true;
        });

        const grid = document.getElementById('mealLibraryGrid');
        if (!filtered.length) {
          grid.innerHTML = `<div class="text-center py-8 text-sm text-slate-400">${libraryFilter === 'custom' ? 'No custom meals yet. Tap "Create Custom Meal" above to add your own meals with ingredients.' : 'No meals match your search.'}</div>`;
        } else {
          const catsToShow = MEAL_CATEGORIES.filter(c => libraryFilter === 'all' || libraryFilter === 'veg' || libraryFilter === 'custom' || c.key === libraryFilter);
          const sectionsHtml = catsToShow.map(cat => {
            const catMeals = filtered.filter(m => m.category === cat.key);
            if (!catMeals.length) return '';
            return `
              <div class="space-y-3">
                <div class="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-slate-100">
                  <div class="flex items-center gap-2">
                    <span class="w-2.5 h-2.5 rounded-full ${cat.dot}"></span>
                    <h3 class="text-sm font-extrabold text-slate-900">${escapeHtml(cat.label)}</h3>
                    <span class="text-[11px] font-bold px-2 py-0.5 rounded-full ${cat.badge}">${catMeals.length} meal${catMeals.length === 1 ? '' : 's'}</span>
                  </div>
                  <span class="text-[11px] text-slate-500">${escapeHtml(cat.subtitle)}</span>
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                  ${catMeals.map(renderLibraryCard).join('')}
                </div>
              </div>
            `;
          }).join('');
          grid.innerHTML = sectionsHtml || `<div class="text-center py-8 text-sm text-slate-400">No meals match your search.</div>`;
        }

        grid.querySelectorAll('[data-assign-lib]').forEach(btn => {
          btn.addEventListener('click', () => {
            const m = allMeals.find(x => x.id === btn.dataset.assignLib);
            if (!m) return;
            data.planner[selectedPlanDay][m.slot || 'lunch'] = m;
            saveDB();
            renderPlanner();
            showToast(`Added ${m.name} to ${selectedPlanDay} ${m.slot}`);
          });
        });
        grid.querySelectorAll('[data-log-lib]').forEach(btn => {
          btn.addEventListener('click', () => {
            const m = allMeals.find(x => x.id === btn.dataset.logLib);
            if (!m) return;
            data.logs.push({
              id: uid('log'), date: selectedDate, slot: m.slot || 'lunch',
              name: m.name, serving: m.serving || '1 serving', calories: m.calories,
              protein: m.protein, carbs: m.carbs, fat: m.fat, fiber: m.fiber || 0,
              source: 'planner', image: m.image
            });
            saveDB();
            showToast(`Logged ${m.name} to Today`);
          });
        });
        grid.querySelectorAll('[data-del-lib]').forEach(btn => {
          btn.addEventListener('click', () => {
            data.library = data.library.filter(x => x.id !== btn.dataset.delLib);
            saveDB();
            renderLibrary();
            showToast('Custom meal removed');
          });
        });
        if (window.lucide) lucide.createIcons();
      }

      function autoFillDay(day) {
        const data = getUserData();
        const allMeals = getAllLibraryMeals();
        if (!allMeals.length) return false;
        const pick = slot => {
          const list = allMeals.filter(m => m.slot === slot);
          const pool = list.length ? list : allMeals;
          return pool[Math.floor(Math.random() * pool.length)] || null;
        };
        data.planner[day] = { breakfast: pick('breakfast'), lunch: pick('lunch'), dinner: pick('dinner'), snack: pick('snack') };
        return true;
      }


      // ==================== HABITS & HYDRATION ====================
      function ensureHabitsData(data) {
        if (!data.habits || typeof data.habits !== 'object') {
          data.habits = {
            sleepTarget: 8,
            stepsTarget: 8000,
            items: [
              { id: 'hab_creatine', name: 'Creatine (5g)', category: 'Supplement' },
              { id: 'hab_whey', name: 'Protein Shake / Whey', category: 'Supplement' },
              { id: 'hab_multi', name: 'Multivitamin', category: 'Supplement' },
              { id: 'hab_caffeine', name: 'No Caffeine After 4 PM', category: 'Lifestyle' },
              { id: 'hab_walk', name: '10 Min Walk / Stretch', category: 'Movement' }
            ],
            byDate: {}
          };
        }
        if (!Array.isArray(data.habits.items)) data.habits.items = [];
        if (!data.habits.byDate || typeof data.habits.byDate !== 'object') data.habits.byDate = {};
        if (!Number(data.habits.sleepTarget)) data.habits.sleepTarget = 8;
        if (!Number(data.habits.stepsTarget)) data.habits.stepsTarget = 8000;
        return data.habits;
      }

      function getHabitDayEntry(data, dateKey) {
        const h = ensureHabitsData(data);
        if (!h.byDate[dateKey] || typeof h.byDate[dateKey] !== 'object') {
          h.byDate[dateKey] = { sleep: 0, steps: 0, checked: {} };
        }
        if (!h.byDate[dateKey].checked || typeof h.byDate[dateKey].checked !== 'object') {
          h.byDate[dateKey].checked = {};
        }
        return h.byDate[dateKey];
      }

      function computeHabitStreak(predicateFn, anchorDateKey) {
        let streak = 0;
        let cursor = anchorDateKey;
        // If anchor day isn't completed yet, start checking from yesterday so active streaks stay visible mid-day
        if (!predicateFn(cursor)) {
          cursor = shiftDate(cursor, -1);
        }
        for (let i = 0; i < 365; i++) {
          if (predicateFn(cursor)) {
            streak += 1;
            cursor = shiftDate(cursor, -1);
          } else {
            break;
          }
        }
        return streak;
      }

      function getHabitDayCompletion(data, dateKey) {
        const h = ensureHabitsData(data);
        const day = h.byDate[dateKey] || { sleep: 0, steps: 0, checked: {} };
        const wTarget = Math.max(1, Number(data.settings.waterTarget) || 8);
        const wCount = Number((data.waterByDate || {})[dateKey]) || 0;
        let total = 3 + h.items.length; // Water + Sleep + Steps + checklist items
        let done = 0;
        if (wCount >= wTarget) done += 1;
        if ((Number(day.sleep) || 0) >= h.sleepTarget) done += 1;
        if ((Number(day.steps) || 0) >= h.stepsTarget) done += 1;
        h.items.forEach(item => {
          if (day.checked && day.checked[item.id]) done += 1;
        });
        return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
      }

      function renderHabits() {
        const data = getUserData();
        const h = ensureHabitsData(data);
        const day = getHabitDayEntry(data, selectedDate);
        const todayKey = getTodayKey();

        // Date label
        const dateEl = document.getElementById('habitsDateLabel');
        if (selectedDate === todayKey) {
          dateEl.textContent = 'Today';
        } else if (selectedDate === shiftDate(todayKey, -1)) {
          dateEl.textContent = 'Yesterday';
        } else {
          const dt = new Date(selectedDate + 'T12:00:00');
          dateEl.textContent = dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        }

        // Daily completion pill
        const comp = getHabitDayCompletion(data, selectedDate);
        document.getElementById('habitsScorePill').textContent = `${comp.done}/${comp.total} done (${comp.pct}%)`;

        // 1. Hydration (synced with waterByDate & settings.waterTarget)
        const wTarget = Math.max(4, Math.min(16, Number(data.settings.waterTarget) || 8));
        const wCount = Number((data.waterByDate || {})[selectedDate]) || 0;
        const wLiters = ((wCount * 250) / 1000).toFixed(2).replace(/\.00$/, '.0');
        const wGoalLiters = ((wTarget * 250) / 1000).toFixed(2).replace(/\.00$/, '.0');
        const wPct = Math.min(100, Math.round((wCount / wTarget) * 100));
        const wStreak = computeHabitStreak(d => (Number((data.waterByDate || {})[d]) || 0) >= wTarget, selectedDate);

        document.getElementById('habitsWaterSummary').textContent = `${wCount} of ${wTarget} glasses (${wLiters}L / ${wGoalLiters}L)`;
        document.getElementById('habitsWaterGoalVal').textContent = `${wTarget} gl`;
        document.getElementById('habitsWaterBar').style.width = `${wPct}%`;
        const habHydCard = document.getElementById('habitsHydrationCard');
        if (habHydCard) habHydCard.classList.toggle('water-hit-glow', wCount >= wTarget);
        document.getElementById('habitsWaterStreak').textContent = wStreak > 0 ? `🔥 ${wStreak}d streak` : '0d streak';

        const wGrid = document.getElementById('habitsWaterGrid');
        wGrid.innerHTML = '';
        for (let i = 0; i < wTarget; i++) {
          const filled = i < wCount;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `w-8 h-8 rounded-lg border text-xs font-bold transition-all flex items-center justify-center ${
            filled ? 'bg-sky-500 border-sky-600 text-white shadow-sm' : 'bg-slate-50 border-slate-200 text-slate-400 hover:border-sky-300'
          }`;
          btn.title = `Set water to ${i + 1} glasses`;
          btn.innerHTML = '<i data-lucide="droplet" class="w-3.5 h-3.5"></i>';
          btn.addEventListener('click', () => {
            if (!data.waterByDate) data.waterByDate = {};
            data.waterByDate[selectedDate] = (i + 1 === wCount) ? i : i + 1;
            saveDB();
            renderHabits();
          });
          wGrid.appendChild(btn);
        }

        // 2. Sleep
        const sleepVal = Number(day.sleep) || 0;
        const sleepPct = Math.min(100, Math.round((sleepVal / h.sleepTarget) * 100));
        const sleepStreak = computeHabitStreak(d => (Number((h.byDate[d] || {}).sleep) || 0) >= h.sleepTarget, selectedDate);
        document.getElementById('habitsSleepSummary').textContent = `${sleepVal}h of ${h.sleepTarget}h goal`;
        document.getElementById('habitsSleepGoalInput').value = h.sleepTarget;
        document.getElementById('habitsSleepInput').value = sleepVal || '';
        document.getElementById('habitsSleepBar').style.width = `${sleepPct}%`;
        document.getElementById('habitsSleepStreak').textContent = sleepStreak > 0 ? `🔥 ${sleepStreak}d streak` : '0d streak';

        // 3. Steps
        const stepsVal = Number(day.steps) || 0;
        const stepsPct = Math.min(100, Math.round((stepsVal / h.stepsTarget) * 100));
        const stepsStreak = computeHabitStreak(d => (Number((h.byDate[d] || {}).steps) || 0) >= h.stepsTarget, selectedDate);
        document.getElementById('habitsStepsSummary').textContent = `${stepsVal.toLocaleString()} of ${h.stepsTarget.toLocaleString()} steps`;
        document.getElementById('habitsStepsGoalInput').value = h.stepsTarget;
        document.getElementById('habitsStepsInput').value = stepsVal || '';
        document.getElementById('habitsStepsBar').style.width = `${stepsPct}%`;
        document.getElementById('habitsStepsStreak').textContent = stepsStreak > 0 ? `🔥 ${stepsStreak}d streak` : '0d streak';

        // 4. Supplements & Daily Habits Checklist
        const checkedItems = h.items.filter(it => !!(day.checked && day.checked[it.id])).length;
        document.getElementById('habitsChecklistSummary').textContent = `${checkedItems} of ${h.items.length} checked`;
        const listEl = document.getElementById('habitsChecklistContainer');
        if (!h.items.length) {
          listEl.innerHTML = '<div class="text-xs text-slate-400 py-3 text-center">No habits added yet. Add your first supplement or daily routine below.</div>';
        } else {
          listEl.innerHTML = h.items.map(it => {
            const isChecked = !!(day.checked && day.checked[it.id]);
            const streak = computeHabitStreak(d => !!((h.byDate[d] || {}).checked || {})[it.id], selectedDate);
            return `
              <div class="flex items-center justify-between gap-2 p-3 rounded-xl border ${isChecked ? 'border-emerald-200 bg-emerald-50/50' : 'border-slate-200/80 bg-white'} transition-all">
                <label class="flex items-center gap-3 min-w-0 flex-1 cursor-pointer select-none">
                  <input type="checkbox" data-habit-toggle="${escapeHtml(it.id)}" ${isChecked ? 'checked' : ''} class="w-4 h-4 accent-emerald-600 rounded shrink-0" />
                  <span class="min-w-0">
                    <span class="block text-sm font-bold truncate ${isChecked ? 'line-through text-slate-400' : 'text-slate-800'}">${escapeHtml(it.name)}</span>
                    <span class="inline-block text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 mt-0.5">${escapeHtml(it.category || 'Habit')}</span>
                  </span>
                </label>
                <div class="flex items-center gap-2 shrink-0">
                  <span class="text-[11px] font-bold px-2 py-0.5 rounded-full ${streak > 0 ? 'bg-amber-50 text-amber-700 border border-amber-200' : 'bg-slate-100 text-slate-400'}">${streak > 0 ? `🔥 ${streak}d` : '0d'}</span>
                  <button type="button" data-habit-del="${escapeHtml(it.id)}" class="w-7 h-7 rounded-lg hover:bg-rose-50 text-slate-400 hover:text-rose-600 flex items-center justify-center" title="Remove habit">
                    <i data-lucide="x" class="w-3.5 h-3.5"></i>
                  </button>
                </div>
              </div>
            `;
          }).join('');

          listEl.querySelectorAll('[data-habit-toggle]').forEach(cb => {
            cb.addEventListener('change', () => {
              const id = cb.dataset.habitToggle;
              day.checked[id] = cb.checked;
              saveDB();
              renderHabits();
            });
          });
          listEl.querySelectorAll('[data-habit-del]').forEach(btn => {
            btn.addEventListener('click', () => {
              const id = btn.dataset.habitDel;
              h.items = h.items.filter(it => it.id !== id);
              saveDB();
              renderHabits();
              showToast('Habit removed');
            });
          });
        }


        if (window.lucide) lucide.createIcons();
      }

      // ==================== GOALS & ACCOUNT ====================
      function renderAccount() {
        const u = getViewingUser() || getLoggedInUser();
        const isAdmin = isAdminSession();
        if (u) {
          const av = document.getElementById('accountAvatar');
          av.textContent = (u.name || 'U').trim().charAt(0).toUpperCase();
          av.style.background = u.color || '#059669';
          document.getElementById('accountUserName').textContent = u.name || 'User';
          document.getElementById('accountRoleBadge').textContent = u.role === 'admin' ? 'Super Admin' : (u.role === 'subadmin' ? 'Sub-Admin' : 'Member');
        }
        const notice = document.getElementById('userApiNotice');
        if (notice) {
          notice.classList.toggle('hidden', isAdmin);
          if (!isAdmin) {
            const hasKey = CLOUD_ENABLED || !!(db.sharedApi?.apiKey && db.sharedApi.apiKey.trim().length > 10);
            document.getElementById('userApiNoticeTitle').textContent = hasKey ? 'Meal Scanner Connected' : 'Running in Demo Mode';
            document.getElementById('userApiNoticeText').textContent = hasKey
              ? 'Your Admin has enabled live meal photo and text scanning for your account.'
              : 'Ask your Admin to enable live photo scanning in settings.';
          }
        }
        applyTheme(document.documentElement.classList.contains('dark') ? 'dark' : 'light', false);
        const accData = getUserData();
        applyAccentTheme((accData.ui && accData.ui.accent) || localStorage.getItem(ACCENT_STORAGE_KEY) || '#059669', false);
        applyCardStyle((accData.ui && accData.ui.cardStyle) || localStorage.getItem(CARD_STYLE_STORAGE_KEY) || 'default', false);
        applyFontSize((accData.ui && accData.ui.fontSize) || localStorage.getItem(FONT_SIZE_STORAGE_KEY) || 'normal', false);
      }

      function computeBodyweightMacros(calories, settings) {
        const weight = Math.max(30, Number(settings.weight) || 70);
        const targetW = Number(settings.targetWeight) || weight;
        const goal = settings.goal || 'maintain';
        const preset = settings.macroPreset || 'balanced';
        // Safeguard when cutting from a higher bodyweight: average current & target weight
        const refWeight = (goal === 'lose' && targetW > 30 && targetW < weight)
          ? (weight + targetW) / 2
          : weight;

        let gPerKg;
        const customVal = Number(settings.proteinPerKg);
        if (settings.proteinPerKg && settings.proteinPerKg !== 'auto' && customVal >= 0.8 && customVal <= 2.6) {
          gPerKg = customVal;
        } else if (preset === 'high-protein') {
          gPerKg = goal === 'lose' ? 2.2 : 2.0;
        } else if (preset === 'low-carb') {
          gPerKg = 2.0;
        } else {
          gPerKg = goal === 'maintain' ? 1.4 : 1.6;
        }

        const proteinTarget = Math.max(30, Math.min(Math.round(refWeight * gPerKg), Math.round((calories * 0.40) / 4)));
        const proteinCals = proteinTarget * 4;

        const fatPct = preset === 'low-carb' ? 0.40 : 0.27;
        const minFat = Math.round(refWeight * 0.8);
        const maxFat = Math.max(minFat, Math.round(((calories - proteinCals) * 0.65) / 9));
        const fatTarget = Math.max(minFat, Math.min(maxFat, Math.round((calories * fatPct) / 9)));
        const fatCals = fatTarget * 9;

        const carbsTarget = Math.max(40, Math.round((calories - proteinCals - fatCals) / 4));
        return { proteinTarget, carbsTarget, fatTarget, gPerKg: +(proteinTarget / weight).toFixed(1) };
      }

      function updateProteinPerKgBadge(proGrams, weightKg) {
        const badge = document.getElementById('targetProPerKgBadge');
        if (!badge) return;
        const w = Number(weightKg) || 0;
        const p = Number(proGrams) || 0;
        badge.textContent = (w > 0 && p > 0) ? `• ${(p / w).toFixed(1)} g/kg` : '';
      }

      function renderSettings() {
        const data = getUserData();
        const s = data.settings;

        document.getElementById('calcAge').value = s.age || 28;
        document.getElementById('calcSex').value = s.sex || 'male';
        document.getElementById('calcHeight').value = s.height || 173;
        document.getElementById('calcWeight').value = s.weight || 70;
        document.getElementById('calcActivity').value = String(s.activity || 1.55);
        document.getElementById('calcGoal').value = s.goal || 'maintain';
        document.getElementById('calcProteinPerKg').value = s.proteinPerKg ? String(s.proteinPerKg) : 'auto';
        document.getElementById('targetCalInput').value = s.calorieTarget || 2000;
        document.getElementById('targetProInput').value = s.proteinTarget || 130;
        document.getElementById('targetCarbInput').value = s.carbsTarget || 220;
        document.getElementById('targetFatInput').value = s.fatTarget || 65;
        document.getElementById('targetWaterInput').value = s.waterTarget || 8;
        updateProteinPerKgBadge(s.proteinTarget || 130, s.weight || 70);
        document.querySelectorAll('.preset-btn').forEach(btn => {
          const active = btn.dataset.preset === (s.macroPreset || 'balanced');
          btn.className = active
            ? 'preset-btn px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-700 text-white'
            : 'preset-btn px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-700';
        });
        renderWeightGoalCard();
      }

      // ==================== ADMIN PANEL ====================
      function renderColorPicker() {
        const row = document.getElementById('colorPickerRow');
        row.innerHTML = AVATAR_COLORS.map(c => `
          <button type="button" data-pick-color="${c}" class="w-6 h-6 rounded-full transition-transform ${selectedAvatarColor === c ? 'ring-2 ring-offset-2 ring-slate-900 scale-110' : ''}" style="background:${c}"></button>
        `).join('');
        row.querySelectorAll('[data-pick-color]').forEach(btn => {
          btn.addEventListener('click', () => {
            selectedAvatarColor = btn.dataset.pickColor;
            renderColorPicker();
          });
        });
      }

      async function renderAdminPanel() {
        if (!isAdminSession()) return;
        const superAdmin = isSuperAdmin();
        const canApi = hasAdminPerm('manage_api');
        const canControls = hasAdminPerm('manage_controls');
        const canCreate = hasAdminPerm('create_users');
        const canManage = hasAdminPerm('manage_users');
        const canInspect = hasAdminPerm('inspect_users');
        const canExport = hasAdminPerm('export_data');

        document.getElementById('adminApiBox')?.classList.toggle('hidden', !canApi);
        document.getElementById('adminControlsCard')?.classList.toggle('hidden', !canControls);
        document.getElementById('adminBarcodeCard')?.classList.toggle('hidden', !canControls);
        if (canControls) renderAdminBarcodes();
        document.getElementById('adminCreateUserCard')?.classList.toggle('hidden', !canCreate);
        document.getElementById('adminExportAllBtn')?.classList.toggle('hidden', !canExport);
        document.getElementById('newUserRoleWrap')?.classList.toggle('hidden', !superAdmin);
        const listCard = document.getElementById('adminUsersListCard');
        if (listCard) {
          listCard.classList.toggle('lg:col-span-7', canCreate);
          listCard.classList.toggle('lg:col-span-12', !canCreate);
        }

        const apiInp = document.getElementById('apiKeyInput');
        const modSel = document.getElementById('modelSelect');
        if (apiInp) apiInp.value = db.sharedApi?.apiKey || '';
        if (modSel) modSel.value = db.sharedApi?.model || 'gemini-3.8-flash';
        const annInp = document.getElementById('adminAnnouncementInput');
        const limSel = document.getElementById('adminScanLimitSelect');
        if (annInp) annInp.value = CLOUD_ENABLED ? globalAnnouncementText : (db.sharedApi?.announcement || '');
        if (limSel) limSel.value = String(getDailyScanLimit());
        renderColorPicker();
        if (CLOUD_ENABLED && cloudToken) {
          try {
            cloudAdminUsers = await sbRpc('nl_admin_list_users', { p_token: cloudToken }) || [];
          } catch (err) {
            showToast(`Could not load users: ${err.message}`, 'error');
          }
        }
        const usersArr = CLOUD_ENABLED ? cloudAdminUsers : db.users;
        document.getElementById('adminSlotCounter').textContent = `${usersArr.length} / ${MAX_USERS} Users`;
        document.getElementById('createUserBtn').disabled = usersArr.length >= MAX_USERS;

        const todayKey = getTodayKey();
        const weekAgoKey = shiftDate(todayKey, -6);
        const list = document.getElementById('adminUsersList');
        list.innerHTML = usersArr.map(u => {
          const isSusp = !!u.suspended;
          const logCount = CLOUD_ENABLED ? (u.log_count || 0) : (u.data?.logs || []).length;
          const calTarget = CLOUD_ENABLED ? (u.calorie_target || 2000) : (u.data?.settings?.calorieTarget || 2000);
          const loggedDays = CLOUD_ENABLED
            ? (u.logged_days ?? 0)
            : new Set((u.data?.logs || []).map(l => l.date)).size;
          const scansToday = CLOUD_ENABLED
            ? (u.scans_today ?? 0)
            : (Number((u.data?.scanUsage || {})[todayKey]) || 0);
          const scansWeek = CLOUD_ENABLED
            ? (u.scans_week ?? 0)
            : Object.entries(u.data?.scanUsage || {}).reduce((s, [k, v]) => k >= weekAgoKey ? s + (Number(v) || 0) : s, 0);
          const activeSessions = CLOUD_ENABLED ? (u.active_sessions ?? null) : null;
          const lastActive = formatRelativeTime(u.updated_at || u.created_at);
          const initial = (u.name || 'U').trim().charAt(0).toUpperCase();
          return `
            <div class="rounded-2xl border ${isSusp ? 'border-rose-200 bg-rose-50/40' : 'border-slate-200 bg-slate-50/70'} p-3.5 space-y-2.5">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div class="flex items-center gap-3 min-w-0">
                  <div class="w-10 h-10 rounded-xl text-white font-extrabold text-sm flex items-center justify-center shrink-0 ${isSusp ? 'opacity-60' : ''}" style="background:${escapeHtml(u.color || '#059669')}">
                    ${escapeHtml(initial)}
                  </div>
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-sm font-bold text-slate-900 truncate">${escapeHtml(u.name)}</span>
                      ${u.role === 'admin' ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">SUPER ADMIN</span>' : ''}
                      ${u.role === 'subadmin' ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-violet-100 text-violet-800">SUB-ADMIN</span>' : ''}
                      ${isSusp ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">SUSPENDED</span>' : ''}
                    </div>
                    <div class="text-xs text-slate-500">${calTarget} kcal target • ${logCount} meals • ${loggedDays} active days</div>
                    ${u.role === 'subadmin' ? `<div class="flex flex-wrap gap-1 mt-1">${ADMIN_PERM_META.filter(p => u.permissions && u.permissions[p.key]).map(p => `<span class="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-200/80">${p.label}</span>`).join('') || '<span class="text-[10px] text-slate-400">View-only access</span>'}</div>` : ''}
                  </div>
                </div>
                <div class="flex flex-wrap items-center gap-1.5 shrink-0">
                  ${canInspect && u.id !== loggedInUserId && (superAdmin || u.role === 'user') ? `<button data-admin-inspect="${u.id}" class="px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-bold">Open</button>` : ''}
                  ${canManage && (superAdmin || u.role === 'user') ? `<button data-admin-edit="${u.id}" class="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-slate-700 text-xs font-semibold">Edit</button>` : ''}
                  ${canManage && u.role !== 'admin' && (superAdmin || u.role === 'user') ? `<button data-admin-signout="${u.id}" class="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:bg-amber-50 hover:text-amber-700 text-slate-700 text-xs font-semibold" title="Revoke active login sessions">Sign Out</button>` : ''}
                  ${canManage && u.role !== 'admin' && (superAdmin || u.role === 'user') ? `<button data-admin-suspend="${u.id}" data-suspended="${isSusp ? '1' : '0'}" class="px-2.5 py-1.5 rounded-lg ${isSusp ? 'bg-emerald-50 hover:bg-emerald-100 text-emerald-800' : 'bg-amber-50 hover:bg-amber-100 text-amber-800'} text-xs font-semibold">${isSusp ? 'Unsuspend' : 'Suspend'}</button>` : ''}
                  ${canManage && u.role !== 'admin' && (superAdmin || u.role === 'user') ? `<button data-admin-del="${u.id}" class="px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold">Delete</button>` : ''}
                </div>
              </div>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 pt-1.5 border-t border-slate-200/70">
                <span>Active: <strong class="text-slate-700">${escapeHtml(lastActive)}</strong></span>
                <span>Scans: <strong class="text-slate-700">${scansToday} today</strong> (${scansWeek}/7d)</span>
                ${activeSessions !== null ? `<span>Sessions: <strong class="text-slate-700">${activeSessions}</strong></span>` : ''}
              </div>
            </div>
          `;
        }).join('');

        list.querySelectorAll('[data-admin-inspect]').forEach(btn => {
          btn.addEventListener('click', async () => {
            if (CLOUD_ENABLED && cloudToken) {
              try {
                const res = await sbRpc('nl_get_session_data', { p_token: cloudToken, p_target_user_id: btn.dataset.adminInspect });
                cloudAuthUser = res.auth_user;
                cloudViewUser = res.view_user;
                cloudUserData = { ...createFreshUserData(), ...(res.data || {}) };
              } catch (err) {
                showToast(err.message, 'error');
                return;
              }
            }
            viewingUserId = btn.dataset.adminInspect;
            const target = getViewingUser();
            mountActiveUser();
            switchTab('today');
            showToast(`Viewing ${target?.name || 'user'}'s profile`, 'info');
          });
        });

        list.querySelectorAll('[data-admin-edit]').forEach(btn => {
          btn.addEventListener('click', () => {
            const u = (CLOUD_ENABLED ? cloudAdminUsers : db.users).find(x => x.id === btn.dataset.adminEdit);
            if (!u) return;
            document.getElementById('adminEditUserId').value = u.id;
            document.getElementById('adminEditTitle').textContent = `Manage ${u.name}`;
            document.getElementById('adminEditName').value = u.name;
            document.getElementById('adminEditPass').value = '';
            const roleWrap = document.getElementById('editUserRoleWrap');
            const roleSel = document.getElementById('adminEditRole');
            const permsWrap = document.getElementById('editUserPermsWrap');
            const canEditRole = isSuperAdmin() && u.role !== 'admin';
            if (roleWrap) roleWrap.classList.toggle('hidden', !canEditRole);
            if (canEditRole && roleSel) {
              roleSel.value = u.role === 'subadmin' ? 'subadmin' : 'user';
              writePermCheckboxes('editPerm_', u.permissions || {});
              if (permsWrap) permsWrap.classList.toggle('hidden', roleSel.value !== 'subadmin');
            }
            document.getElementById('adminEditModal').classList.remove('hidden');
          });
        });

        list.querySelectorAll('[data-admin-del]').forEach(btn => {
          btn.addEventListener('click', () => {
            const u = (CLOUD_ENABLED ? cloudAdminUsers : db.users).find(x => x.id === btn.dataset.adminDel);
            if (!u || u.role === 'admin') return;
            pendingDeleteUserId = u.id;
            document.getElementById('deleteUserTargetName').textContent = u.name;
            document.getElementById('confirmDeleteModal').classList.remove('hidden');
          });
        });

        list.querySelectorAll('[data-admin-suspend]').forEach(btn => {
          btn.addEventListener('click', async () => {
            const targetId = btn.dataset.adminSuspend;
            const nextState = btn.dataset.suspended !== '1';
            if (CLOUD_ENABLED && cloudToken) {
              try {
                await sbRpc('nl_admin_set_suspended', { p_token: cloudToken, p_target_id: targetId, p_suspended: nextState });
              } catch (err) {
                showToast(`Run admin_controls_upgrade.sql in Supabase first (${err.message})`, 'error');
                return;
              }
            } else {
              const u = db.users.find(x => x.id === targetId);
              if (u) u.suspended = nextState;
              saveDB();
            }
            showToast(nextState ? 'User suspended & signed out' : 'User unsuspended');
            renderAdminPanel();
          });
        });

        list.querySelectorAll('[data-admin-signout]').forEach(btn => {
          btn.addEventListener('click', async () => {
            const targetId = btn.dataset.adminSignout;
            if (CLOUD_ENABLED && cloudToken) {
              try {
                await sbRpc('nl_admin_force_logout', { p_token: cloudToken, p_target_id: targetId });
                showToast('User signed out from all devices');
                renderAdminPanel();
              } catch (err) {
                showToast(`Run admin_controls_upgrade.sql in Supabase first (${err.message})`, 'error');
              }
            } else {
              showToast('Force sign-out applies to Supabase cloud sessions', 'info');
            }
          });
        });
      }

      // ==================== MEAL MODAL ====================
      // ---- Dedicated Auto-Calc Recipe Modal ----
      let recipeCalcItems = [];

      function initRecipeCalcPicker() {
        const sel = document.getElementById('rcIngSelect');
        if (!sel || sel.options.length > 0) return;
        sel.innerHTML = HOME_INGREDIENT_DB.map((it, idx) =>
          `<option value="${idx}">${escapeHtml(it.name)} — ${it.cal} kcal / ${it.base}${it.unit}</option>`
        ).join('');
        const syncUnit = () => {
          const item = HOME_INGREDIENT_DB[Number(sel.value) || 0];
          if (!item) return;
          document.getElementById('rcIngAmt').value = item.base;
          document.getElementById('rcIngUnit').textContent = item.unit;
        };
        sel.addEventListener('change', syncUnit);
        syncUnit();
      }

      function renderRecipeCalcList() {
        const list = document.getElementById('rcItemsList');
        document.getElementById('rcCountBadge').textContent = `${recipeCalcItems.length} item${recipeCalcItems.length === 1 ? '' : 's'}`;
        if (!recipeCalcItems.length) {
          list.innerHTML = `<div class="text-center py-4 text-xs text-slate-400 rounded-xl border border-dashed border-slate-200">No ingredients added yet. Pick one above and tap "+ Add Ingredient".</div>`;
        } else {
          list.innerHTML = recipeCalcItems.map((it, i) => `
            <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="text-xs font-bold text-slate-900 truncate">${escapeHtml(it.name)}</span>
                  <span class="text-[11px] text-emerald-700 font-semibold">(${escapeHtml(it.qtyLabel)})</span>
                  <span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-slate-200/80 text-slate-700">${escapeHtml(it.cat || 'Pantry & Spices')}</span>
                </div>
                <div class="text-[11px] text-slate-500">${it.cal} kcal · P ${it.p}g · C ${it.c}g · F ${it.f}g · Fib ${it.fib || 0}g</div>
              </div>
              <button type="button" data-rc-del="${i}" class="p-1 text-slate-400 hover:text-rose-600 shrink-0" title="Remove">
                <i data-lucide="x" class="w-3.5 h-3.5"></i>
              </button>
            </div>
          `).join('');
          list.querySelectorAll('[data-rc-del]').forEach(btn => {
            btn.addEventListener('click', () => {
              recipeCalcItems.splice(Number(btn.dataset.rcDel), 1);
              renderRecipeCalcList();
            });
          });
        }
        const tot = recipeCalcItems.reduce((a, b) => ({
          cal: a.cal + b.cal, p: a.p + b.p, c: a.c + b.c, f: a.f + b.f, fib: a.fib + b.fib
        }), { cal: 0, p: 0, c: 0, f: 0, fib: 0 });
        document.getElementById('rcTotalCal').textContent = `${Math.round(tot.cal)} kcal`;
        document.getElementById('rcTotalPro').textContent = Math.round(tot.p);
        document.getElementById('rcTotalCarb').textContent = Math.round(tot.c);
        document.getElementById('rcTotalFat').textContent = Math.round(tot.f);
        document.getElementById('rcTotalFib').textContent = Math.round(tot.fib);
        if (window.lucide) lucide.createIcons();
      }

      function openRecipeCalcModal() {
        initRecipeCalcPicker();
        recipeCalcItems = [];
        document.getElementById('rcMealName').value = '';
        document.getElementById('rcMealSlot').value = 'lunch';
        document.getElementById('rcMealCategory').value = 'auto';
        renderRecipeCalcList();
        document.getElementById('recipeCalcModal').classList.remove('hidden');
        if (window.lucide) lucide.createIcons();
      }
      function closeRecipeCalcModal() { document.getElementById('recipeCalcModal').classList.add('hidden'); }

      function detectIngredientGroceryCat(name) {
        const s = String(name || '').toLowerCase();
        if (/paneer|egg|chicken|fish|mutton|tofu|soya|milk|curd|dahi|yogurt|cheese|butter|ghee|whey|protein|cream|buttermilk|lassi/.test(s)) return 'Dairy & Protein';
        if (/oats|rice|chawal|roti|chapati|atta|wheat|bread|poha|dal|lentil|chana|rajma|chole|quinoa|pasta|noodle|maida|suji|rava|besan|muesli|cornflakes|barley|millet|ragi/.test(s)) return 'Grains & Pulses';
        if (/onion|tomato|potato|cucumber|spinach|palak|carrot|capsicum|pepper|broccoli|cabbage|banana|apple|mango|orange|berry|lemon|garlic|ginger|chili|coriander|sprout|salad|peas|beans|veggie|fruit|avocado/.test(s)) return 'Produce';
        return 'Pantry & Spices';
      }

      async function autoLookupCustomIngredient(rawText) {
        const text = String(rawText || '').trim();
        if (!text) return;
        const btn = document.getElementById('rcCustomAddBtn');
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Analyzing...';

        const validCats = ['Produce', 'Dairy & Protein', 'Grains & Pulses', 'Pantry & Spices'];
        let parsedItems = [];
        let lastErr = '';

        const normalizeItem = (r, fallbackName) => {
          const cleanName = String(r?.name || fallbackName || text).trim();
          const cat = validCats.includes(r?.category) ? r.category : detectIngredientGroceryCat(cleanName);
          return {
            name: cleanName,
            qtyLabel: String(r?.qty || r?.serving || '1 portion').trim(),
            cat,
            cal: Math.round(Number(r?.calories) || 0),
            p: Math.round((Number(r?.protein) || 0) * 10) / 10,
            c: Math.round((Number(r?.carbs) || 0) * 10) / 10,
            f: Math.round((Number(r?.fat) || 0) * 10) / 10,
            fib: Math.round((Number(r?.fiber) || 0) * 10) / 10
          };
        };

        try {
          if (CLOUD_ENABLED && PROXY_URL && cloudToken) {
            const resp = await fetch(PROXY_URL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(SB_KEY ? { 'apikey': SB_KEY, 'Authorization': `Bearer ${SB_KEY}` } : {})
              },
              body: JSON.stringify({
                sessionToken: cloudToken,
                mode: 'ingredient',
                textDescription: text
              })
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || data?.error) {
              throw new Error(data?.error || `Analysis failed (${resp.status})`);
            }
            if (Array.isArray(data?.ingredients) && data.ingredients.length) {
              parsedItems = data.ingredients.map(r => normalizeItem(r));
            } else if (data?.meal) {
              const m = data.meal;
              if (Array.isArray(m.items) && m.items.length > 1) {
                parsedItems = m.items.map(it => normalizeItem({ ...it, qty: it.qty || '1 portion', fiber: 0 }));
              } else {
                parsedItems = [normalizeItem({
                  name: m.name || text,
                  qty: m.serving || '1 portion',
                  calories: m.calories,
                  protein: m.protein,
                  carbs: m.carbs,
                  fat: m.fat,
                  fiber: m.fiber
                })];
              }
            }
          } else if (db.sharedApi?.apiKey && db.sharedApi.apiKey.trim().length > 10) {
            const model = db.sharedApi.model || 'gemini-3.8-flash';
            const prompt = `Analyze the following ingredient or comma-separated list of ingredients and calculate accurate nutrition values for EACH ingredient: "${text}". Return strict JSON only: { "ingredients": [ { "name": "Clean ingredient name without quantity", "qty": "100g", "category": "Produce | Dairy & Protein | Grains & Pulses | Pantry & Spices", "calories": 145, "protein": 15, "carbs": 3, "fat": 8, "fiber": 1 } ] }`;
            const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(db.sharedApi.apiKey.trim())}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0.1, responseMimeType: 'application/json' }
              })
            });
            const json = await resp.json().catch(() => ({}));
            if (!resp.ok || json?.error) {
              throw new Error(json?.error?.message || `Analysis failed (${resp.status})`);
            }
            const rawStr = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            if (rawStr) {
              const parsed = JSON.parse(rawStr.replace(/```json|```/g, '').trim());
              const arr = Array.isArray(parsed?.ingredients) ? parsed.ingredients : [parsed];
              parsedItems = arr.map(r => normalizeItem(r));
            }
          } else {
            throw new Error('Live meal analysis is not connected. Sign in or check Admin settings.');
          }
        } catch (err) {
          lastErr = err?.message || 'Could not analyze ingredient.';
        } finally {
          btn.disabled = false;
          btn.textContent = orig;
        }

        if (!parsedItems.length) {
          showToast(lastErr || 'Could not analyze ingredient — please try again.', 'error');
          return;
        }

        parsedItems.forEach(it => recipeCalcItems.push(it));
        renderRecipeCalcList();
        document.getElementById('rcCustomIngInput').value = '';
        if (parsedItems.length === 1) {
          const it = parsedItems[0];
          showToast(`Added ${it.name} (${it.cal} kcal · ${it.p}g P)`);
        } else {
          const totCal = parsedItems.reduce((s, i) => s + i.cal, 0);
          const totP = Math.round(parsedItems.reduce((s, i) => s + i.p, 0) * 10) / 10;
          showToast(`Added ${parsedItems.length} ingredients (${totCal} kcal · ${totP}g P)`);
        }
      }

      // ---- Clean Manual Quick Add / Custom Meal Modal ----
      function openMealModal(mode = 'log', slot = 'lunch', existing = null) {
        document.getElementById('modalMode').value = mode;
        document.getElementById('modalEditId').value = existing ? existing.id : '';
        document.getElementById('mealModalTitle').textContent =
          mode === 'edit' ? 'Edit Logged Meal' : mode === 'library' ? 'Manual Custom Meal' : 'Quick Add Meal';
        document.getElementById('modalMealName').value = existing ? existing.name : '';
        document.getElementById('modalMealSlot').value = existing ? existing.slot : slot;
        document.getElementById('modalMealServing').value = existing ? (existing.serving || '1 serving') : '1 serving';
        document.getElementById('modalMealCal').value = existing ? existing.calories : '';
        document.getElementById('modalMealPro').value = existing ? existing.protein : 0;
        document.getElementById('modalMealCarb').value = existing ? existing.carbs : 0;
        document.getElementById('modalMealFat').value = existing ? existing.fat : 0;
        document.getElementById('modalMealFiber').value = existing ? (existing.fiber || 0) : 0;
        const ingSec = document.getElementById('modalIngredientsSection');
        const catWrap = document.getElementById('modalCategoryWrap');
        const ingRows = document.getElementById('modalIngredientsRows');
        ingRows.innerHTML = '';
        if (mode === 'library') {
          ingSec.classList.remove('hidden');
          if (catWrap) catWrap.classList.remove('hidden');
          document.getElementById('modalMealCategory').value = existing?.category || 'auto';
          const list = Array.isArray(existing?.ingredients) && existing.ingredients.length ? existing.ingredients : [['', '', 'Produce']];
          list.forEach(([n, q, c]) => addIngredientRow(n, q, c));
        } else {
          ingSec.classList.add('hidden');
          if (catWrap) catWrap.classList.add('hidden');
        }
        document.getElementById('mealModal').classList.remove('hidden');
        if (window.lucide) lucide.createIcons();
      }

      function addIngredientRow(name = '', qty = '', cat = 'Produce') {
        const wrap = document.getElementById('modalIngredientsRows');
        const row = document.createElement('div');
        row.className = 'ing-row grid grid-cols-12 gap-1.5 items-center';
        row.innerHTML = `
          <input type="text" placeholder="Ingredient" value="${escapeHtml(name)}" class="ing-name col-span-5 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs" />
          <input type="text" placeholder="Qty (e.g. 100g)" value="${escapeHtml(qty)}" class="ing-qty col-span-3 px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs" />
          <select class="ing-cat col-span-3 px-1.5 py-1.5 rounded-lg border border-slate-200 text-[11px] bg-white">
            <option value="Produce" ${cat === 'Produce' ? 'selected' : ''}>Produce</option>
            <option value="Dairy & Protein" ${cat === 'Dairy & Protein' ? 'selected' : ''}>Dairy/Protein</option>
            <option value="Grains & Pulses" ${cat === 'Grains & Pulses' ? 'selected' : ''}>Grains</option>
            <option value="Pantry & Spices" ${cat === 'Pantry & Spices' ? 'selected' : ''}>Pantry</option>
          </select>
          <button type="button" class="ing-del col-span-1 text-slate-400 hover:text-rose-600 flex items-center justify-center" title="Remove">
            <i data-lucide="x" class="w-3.5 h-3.5"></i>
          </button>
        `;
        row.querySelector('.ing-del').addEventListener('click', () => row.remove());
        wrap.appendChild(row);
        if (window.lucide) lucide.createIcons();
      }
      function closeMealModal() { document.getElementById('mealModal').classList.add('hidden'); }

      // ==================== EVENTS ====================
      // First-time Admin Setup
      document.getElementById('adminSetupForm').addEventListener('submit', async e => {
        e.preventDefault();
        const name = document.getElementById('setupAdminName').value.trim() || 'Admin';
        const pass = document.getElementById('setupAdminPass').value;
        const pass2 = document.getElementById('setupAdminPass2').value;
        const err = document.getElementById('setupErrorBox');
        if (pass.length < 4) {
          err.textContent = 'Password must be at least 4 characters.';
          err.classList.remove('hidden');
          return;
        }
        if (pass !== pass2) {
          err.textContent = 'Passwords do not match.';
          err.classList.remove('hidden');
          return;
        }
        err.classList.add('hidden');
        const salt = randomSalt();
        const passwordHash = await hashPassword(pass, salt);
        const adminData = createFreshUserData(2000);

        // Migrate any existing single-user targets/logs into Admin seamlessly
        if (db.legacyImport && db.legacyImport.settings) {
          adminData.settings = { ...adminData.settings, ...db.legacyImport.settings };
          delete adminData.settings.apiKey;
          delete adminData.settings.model;
          if (Array.isArray(db.legacyImport.logs)) adminData.logs = db.legacyImport.logs;
          if (db.legacyImport.waterByDate) adminData.waterByDate = db.legacyImport.waterByDate;
          if (db.legacyImport.planner) adminData.planner = db.legacyImport.planner;
        }

        if (CLOUD_ENABLED) {
          try {
            const res = await sbRpc('nl_create_initial_admin', {
              p_name: name,
              p_password: pass,
              p_initial_data: adminData
            });
            cloudToken = res.token;
            cloudAuthUser = res.user;
            cloudViewUser = res.user;
            cloudUserData = { ...createFreshUserData(), ...(res.data || {}) };
            try { localStorage.setItem(SESSION_TOKEN_KEY, cloudToken); } catch (e) {}
            loggedInUserId = res.user.id;
            viewingUserId = res.user.id;
            mountActiveUser();
            showToast(`Welcome, ${name}! Cloud Admin created.`);
          } catch (err2) {
            err.textContent = err2.message;
            err.classList.remove('hidden');
          }
          return;
        }
        const adminUser = {
          id: uid('user'),
          name,
          role: 'admin',
          color: '#059669',
          salt,
          passwordHash,
          createdAt: new Date().toISOString(),
          data: adminData
        };
        db.users.push(adminUser);
        enterAppAs(adminUser.id, true);
        showToast(`Welcome, ${name}! Admin profile created.`);
      });

      // Auth screen theme toggle & Header streak click
      document.getElementById('authThemeToggleBtn')?.addEventListener('click', () => {
        const next = document.documentElement.classList.contains('dark') ? 'light' : 'dark';
        applyTheme(next, false);
      });
      document.getElementById('headerStreakPill')?.addEventListener('click', () => switchTab('insights'));

      function triggerLoginShake() {
        const card = document.getElementById('usernameLoginCard');
        if (!card) return;
        card.classList.remove('auth-shake');
        void card.offsetWidth;
        card.classList.add('auth-shake');
      }

      // Private Username Login
      function bindPasswordToggle(btnId, inputId, showLabel, hideLabel) {
        const btn = document.getElementById(btnId);
        const inp = document.getElementById(inputId);
        if (!btn || !inp) return;
        // Keep focus on the password field so mobile keyboards/autofill don't swallow the tap
        btn.addEventListener('mousedown', e => e.preventDefault());
        btn.addEventListener('click', e => {
          e.preventDefault();
          const wasFocused = document.activeElement === inp;
          const pos = inp.selectionStart;
          const showing = inp.type === 'password';
          inp.type = showing ? 'text' : 'password';
          btn.innerHTML = `<i data-lucide="${showing ? 'eye-off' : 'eye'}" class="w-4 h-4 pointer-events-none"></i>`;
          btn.setAttribute('aria-label', showing ? hideLabel : showLabel);
          if (window.lucide) lucide.createIcons();
          if (wasFocused) {
            inp.focus();
            try { if (pos !== null) inp.setSelectionRange(pos, pos); } catch (_) {}
          }
        });
      }
      bindPasswordToggle('toggleLoginPassBtn', 'loginPassInput', 'Show password', 'Hide password');
      document.getElementById('usernameLoginForm').addEventListener('submit', async e => {
        e.preventDefault();
        const err = document.getElementById('loginErrorBox');
        const username = document.getElementById('loginUsernameInput').value.trim();
        const pass = document.getElementById('loginPassInput').value;
        if (!username || !pass) {
          err.textContent = 'Please enter both username and password.';
          err.classList.remove('hidden');
          triggerLoginShake();
          return;
        }

        const key = username.toLowerCase();
        const now = Date.now();
        const tracker = failedLoginAttempts[key] || { count: 0, lockUntil: 0 };
        if (tracker.lockUntil > now) {
          const secs = Math.ceil((tracker.lockUntil - now) / 1000);
          err.textContent = `Too many failed attempts. Try again in ${secs}s.`;
          err.classList.remove('hidden');
          triggerLoginShake();
          return;
        }

        const btn = document.getElementById('loginSubmitBtn');
        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<span class="btn-spinner"></span><span>Signing in...</span>';

        if (CLOUD_ENABLED) {
          try {
            let res;
            try {
              res = await sbRpc('nl_login_by_username', { p_username: username, p_password: pass });
            } catch (rpcErr) {
              const msg = String(rpcErr.message || '');
              if (msg.includes('nl_login_by_username') && (msg.includes('Could not find') || msg.includes('does not exist'))) {
                const matched = cloudProfiles.find(x => (x.name || '').trim().toLowerCase() === key);
                if (!matched) throw new Error('Invalid username or password.');
                res = await sbRpc('nl_login', { p_user_id: matched.id, p_password: pass });
              } else {
                throw rpcErr;
              }
            }
            cloudToken = res.token;
            cloudAuthUser = res.user;
            cloudViewUser = res.user;
            cloudUserData = sanitizeUserDataBlobs({ ...createFreshUserData(), ...(res.data || {}) });
            const hadPendingOnLogin = applyPendingCloudSaveIfAny(res.user.id);
            if (res.gemini_model) db.sharedApi.model = res.gemini_model;
              if (typeof res.announcement === 'string') globalAnnouncementText = res.announcement;
              if (res.daily_scan_limit !== undefined) globalDailyScanLimit = Number(res.daily_scan_limit) || 0;
            const stay = document.getElementById('staySignedInCheck').checked;
            try {
              if (stay) localStorage.setItem(SESSION_TOKEN_KEY, cloudToken);
              else localStorage.removeItem(SESSION_TOKEN_KEY);
            } catch (e) {}
            failedLoginAttempts[key] = { count: 0, lockUntil: 0 };
            loggedInUserId = res.user.id;
            viewingUserId = res.user.id;
            selectedLoginUserId = null;
            err.classList.add('hidden');
            mountActiveUser();
            if (hadPendingOnLogin) scheduleCloudSave();
            showToast(`Signed in as ${res.user.name}`);
          } catch (err2) {
            tracker.count += 1;
            if (tracker.count >= 5) {
              tracker.lockUntil = now + 30000;
              tracker.count = 0;
            }
            failedLoginAttempts[key] = tracker;
            err.textContent = 'Invalid username or password.';
            err.classList.remove('hidden');
            triggerLoginShake();
          } finally {
            btn.disabled = false;
            btn.innerHTML = origHtml;
            if (window.lucide) lucide.createIcons();
          }
          return;
        }

        const u = db.users.find(x => (x.name || '').trim().toLowerCase() === key);
        const hash = u ? await hashPassword(pass, u.salt) : '';
        btn.disabled = false;
        btn.innerHTML = origHtml;
        if (window.lucide) lucide.createIcons();

        if (!u || hash !== u.passwordHash) {
          tracker.count += 1;
          if (tracker.count >= 5) {
            tracker.lockUntil = now + 30000;
            tracker.count = 0;
          }
          failedLoginAttempts[key] = tracker;
          err.textContent = 'Invalid username or password.';
          err.classList.remove('hidden');
          return;
        }

        failedLoginAttempts[key] = { count: 0, lockUntil: 0 };
        err.classList.add('hidden');
        const stay = document.getElementById('staySignedInCheck').checked;
        selectedLoginUserId = null;
        enterAppAs(u.id, stay);
        showToast(`Signed in as ${u.name}`);
      });

      // Sign Out & Exit Impersonation
      async function performSignOut() {
        if (CLOUD_ENABLED && cloudToken) {
          try { await sbRpc('nl_logout', { p_token: cloudToken }); } catch (e) {}
          cloudToken = null;
          cloudAuthUser = null;
          cloudViewUser = null;
          cloudUserData = null;
          try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch (e) {}
        }
        loggedInUserId = null;
        viewingUserId = null;
        selectedLoginUserId = null;
        db.session = { loggedInUserId: null, staySignedIn: false };
        saveDB();
        showAuthScreen();
      }
      document.getElementById('exitImpersonateBtn').addEventListener('click', async () => {
        if (CLOUD_ENABLED && cloudToken) {
          try {
            const res = await sbRpc('nl_get_session_data', { p_token: cloudToken });
            cloudAuthUser = res.auth_user;
            cloudViewUser = res.view_user;
            cloudUserData = { ...createFreshUserData(), ...(res.data || {}) };
          } catch (e) {}
        }
        viewingUserId = loggedInUserId;
        mountActiveUser();
        switchTab('admin');
        showToast('Returned to Admin profile');
      });

      // Nav & Today controls
      document.querySelectorAll('.nav-btn').forEach(btn => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
      });
      document.getElementById('heroScanBtn').addEventListener('click', () => switchTab('scan'));
      document.getElementById('calorieRingToggle').addEventListener('click', () => {
        ringShowEaten = !ringShowEaten;
        renderToday();
      });
      document.getElementById('stickyQuickAddBtn').addEventListener('click', () => openMealModal('log', 'lunch'));

      let stickyBarLastShown = null;
      let stickyBarRaf = 0;
      const stickyBarEl = document.getElementById('stickyMacroBar');
      function updateStickyMacroBarVisibility() {
        if (!stickyBarEl) return;
        const show = (activeTab === 'today' || activeTab === 'planner') && window.scrollY > 200;
        if (show === stickyBarLastShown) return;
        stickyBarLastShown = show;
        stickyBarEl.classList.toggle('bar-visible', show);
        stickyBarEl.classList.toggle('bar-hidden', !show);
      }
      window.addEventListener('scroll', () => {
        if (stickyBarRaf) return;
        stickyBarRaf = requestAnimationFrame(() => {
          stickyBarRaf = 0;
          updateStickyMacroBarVisibility();
        });
      }, { passive: true });
      document.getElementById('goToApiBtn').addEventListener('click', () => switchTab(isAdminSession() ? 'admin' : 'settings'));
      document.getElementById('themeToggleBtn').addEventListener('click', () => {
        applyTheme(document.documentElement.classList.contains('dark') ? 'light' : 'dark', true);
      });
      document.getElementById('customAccentColorInput')?.addEventListener('input', e => {
        applyAccentTheme(e.target.value, false);
      });
      document.getElementById('customAccentColorInput')?.addEventListener('change', e => {
        applyAccentTheme(e.target.value, true);
        showToast('Custom theme color saved');
      });
      document.querySelectorAll('.card-style-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          applyCardStyle(btn.dataset.cardStyle, true);
          showToast(`Card style: ${btn.textContent.trim()}`);
        });
      });
      document.querySelectorAll('.font-size-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          applyFontSize(btn.dataset.fontSize, true);
          showToast(`Text size: ${btn.textContent.trim()}`);
        });
      });
      document.getElementById('accountThemeToggleBtn').addEventListener('click', () => {
        applyTheme(document.documentElement.classList.contains('dark') ? 'light' : 'dark', true);
      });
      document.getElementById('accountSignOutBtn').addEventListener('click', performSignOut);
      document.getElementById('openRecipeCalcModalBtn').addEventListener('click', openRecipeCalcModal);
      document.getElementById('closeRecipeCalcBtn').addEventListener('click', closeRecipeCalcModal);
      document.getElementById('cancelRecipeCalcBtn').addEventListener('click', closeRecipeCalcModal);
      document.getElementById('recipeCalcModal').addEventListener('click', e => {
        if (e.target.id === 'recipeCalcModal') closeRecipeCalcModal();
      });
      document.getElementById('rcAddIngBtn').addEventListener('click', () => {
        const sel = document.getElementById('rcIngSelect');
        const dbItem = HOME_INGREDIENT_DB[Number(sel.value) || 0];
        if (!dbItem) return;
        const amt = Number(document.getElementById('rcIngAmt').value) || dbItem.base;
        const mult = amt / (dbItem.base || 1);
        recipeCalcItems.push({
          name: dbItem.name,
          qtyLabel: `${amt}${dbItem.unit}`,
          cat: dbItem.cat,
          cal: Math.round(dbItem.cal * mult),
          p: Math.round(dbItem.p * mult * 10) / 10,
          c: Math.round(dbItem.c * mult * 10) / 10,
          f: Math.round(dbItem.f * mult * 10) / 10,
          fib: Math.round(dbItem.fib * mult * 10) / 10
        });
        renderRecipeCalcList();
      });
      document.getElementById('rcCustomAddBtn').addEventListener('click', () => {
        autoLookupCustomIngredient(document.getElementById('rcCustomIngInput').value);
      });
      document.getElementById('rcCustomIngInput').addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          autoLookupCustomIngredient(e.target.value);
        }
      });
      document.getElementById('recipeCalcForm').addEventListener('submit', e => {
        e.preventDefault();
        if (!recipeCalcItems.length) {
          showToast('Add at least one ingredient first', 'error');
          return;
        }
        const name = document.getElementById('rcMealName').value.trim();
        const slot = document.getElementById('rcMealSlot').value;
        const chosenCat = document.getElementById('rcMealCategory').value || 'auto';
        const tot = recipeCalcItems.reduce((a, b) => ({
          cal: a.cal + b.cal, p: a.p + b.p, c: a.c + b.c, f: a.f + b.f, fib: a.fib + b.fib
        }), { cal: 0, p: 0, c: 0, f: 0, fib: 0 });
        const payload = {
          name,
          slot,
          serving: recipeCalcItems.map(i => `${i.qtyLabel} ${i.name}`).join(' + '),
          calories: Math.round(tot.cal),
          protein: Math.round(tot.p),
          carbs: Math.round(tot.c),
          fat: Math.round(tot.f),
          fiber: Math.round(tot.fib)
        };
        const ingredients = recipeCalcItems.map(i => [i.name, i.qtyLabel, i.cat]);
        const data = getUserData();
        data.library.unshift({
          id: uid('lib'),
          ...payload,
          category: chosenCat === 'auto' ? classifyMealCategory(payload) : chosenCat,
          veg: !recipeCalcItems.some(i => /egg|chicken/i.test(i.name)),
          highProtein: payload.protein >= 24,
          ingredients
        });
        saveDB();
        renderPlanner();
        closeRecipeCalcModal();
        showToast(`Saved "${name}" (${payload.calories} kcal) to Meal Library!`);
      });

      document.getElementById('prevDayBtn').addEventListener('click', () => {
        selectedDate = shiftDate(selectedDate, -1);
        renderToday();
      });
      document.getElementById('nextDayBtn').addEventListener('click', () => {
        selectedDate = shiftDate(selectedDate, 1);
        renderToday();
      });
      document.getElementById('waterPlusBtn').addEventListener('click', () => {
        const data = getUserData();
        data.waterByDate[selectedDate] = Math.min(20, (data.waterByDate[selectedDate] || 0) + 1);
        saveDB();
        renderToday();
      });
      document.getElementById('waterMinusBtn').addEventListener('click', () => {
        const data = getUserData();
        data.waterByDate[selectedDate] = Math.max(0, (data.waterByDate[selectedDate] || 0) - 1);
        saveDB();
        renderToday();
      });
      document.getElementById('quickAddOpenBtn').addEventListener('click', () => openMealModal('log', 'snack'));
      document.getElementById('logFromTodayPlanBtn').addEventListener('click', () => {
        const data = getUserData();
        const dKey = DAYS.includes(getDayAbbrev(selectedDate)) ? getDayAbbrev(selectedDate) : selectedPlanDay;
        const dp = data.planner[dKey] || {};
        let count = 0;
        SLOTS.forEach(s => {
          const m = dp[s.key];
          if (!m) return;
          data.logs.push({
            id: uid('log'), date: selectedDate, slot: s.key,
            name: m.name, serving: m.serving || '1 serving', calories: m.calories,
            protein: m.protein, carbs: m.carbs, fat: m.fat, fiber: m.fiber || 0,
            source: 'planner', image: m.image
          });
          count++;
        });
        saveDB();
        renderToday();
        showToast(count ? `Logged ${count} meals from ${DAY_NAMES[dKey]}'s plan` : 'No planned meals for today');
      });

      // Live Camera Modal Controls
      document.getElementById('openCameraBtn').addEventListener('click', e => {
        e.stopPropagation();
        openLiveCamera();
      });
      document.getElementById('closeCameraModalBtn').addEventListener('click', () => {
        stopCameraStream();
        document.getElementById('cameraModal').classList.add('hidden');
      });
      document.getElementById('flipCameraBtn').addEventListener('click', () => {
        cameraFacingMode = cameraFacingMode === 'environment' ? 'user' : 'environment';
        openLiveCamera();
      });
      document.getElementById('capturePhotoBtn').addEventListener('click', captureFromCamera);
      document.getElementById('fallbackFileCamBtn').addEventListener('click', () => {
        stopCameraStream();
        document.getElementById('cameraModal').classList.add('hidden');
        document.getElementById('mealGalleryInput').click();
      });

      // AI Scan Controls
      document.getElementById('openInsightsFromTodayBtn').addEventListener('click', () => switchTab('insights'));
      document.querySelectorAll('.ins-range-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          insightsRangeDays = Number(btn.dataset.range) || 7;
          renderInsights();
        });
      });

      document.getElementById('modePhotoBtn').addEventListener('click', () => setScanMode('photo'));
      document.getElementById('modeTextBtn').addEventListener('click', () => {
        setScanMode('text');
        setTimeout(() => document.getElementById('textMealInput').focus(), 50);
      });
      document.getElementById('modeBarcodeBtn').addEventListener('click', () => setScanMode('barcode'));
      document.getElementById('startBarcodeBtn').addEventListener('click', startBarcodeScanner);
      document.getElementById('stopBarcodeBtn').addEventListener('click', stopBarcodeScanner);
      document.getElementById('lookupBarcodeBtn').addEventListener('click', () => {
        lookupBarcodeProduct(document.getElementById('manualBarcodeInput').value);
      });
      document.getElementById('manualBarcodeInput').addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          lookupBarcodeProduct(e.target.value);
        }
      });
      document.getElementById('clearTextMealBtn').addEventListener('click', () => {
        document.getElementById('textMealInput').value = '';
        document.getElementById('textMealInput').focus();
      });

      document.getElementById('textMealInput').addEventListener('keydown', e => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          runGeminiAnalysis();
        }
      });

      const dropZone = document.getElementById('dropZone');
      const photoInput = document.getElementById('mealPhotoInput');
      const galleryInput = document.getElementById('mealGalleryInput');
      document.getElementById('openGalleryBtn').addEventListener('click', e => {
        e.stopPropagation();
        galleryInput.click();
      });
      dropZone.addEventListener('click', e => {
        if (e.target.closest('#clearImageBtn') || e.target.closest('#openCameraBtn') || e.target.closest('#openGalleryBtn')) return;
        galleryInput.click();
      });
      photoInput.addEventListener('change', e => {
        if (e.target.files && e.target.files[0]) handleFileSelected(e.target.files[0]);
      });
      galleryInput.addEventListener('change', e => {
        if (e.target.files && e.target.files[0]) handleFileSelected(e.target.files[0]);
      });
      dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('border-emerald-500', 'bg-emerald-50/40'); });
      dropZone.addEventListener('dragleave', () => { dropZone.classList.remove('border-emerald-500', 'bg-emerald-50/40'); });
      dropZone.addEventListener('drop', e => {
        e.preventDefault();
        dropZone.classList.remove('border-emerald-500', 'bg-emerald-50/40');
        if (e.dataTransfer.files && e.dataTransfer.files[0]) handleFileSelected(e.dataTransfer.files[0]);
      });
      document.getElementById('clearImageBtn').addEventListener('click', e => {
        e.stopPropagation();
        clearPreviewImage();
      });
      document.getElementById('analyzeMealBtn').addEventListener('click', runGeminiAnalysis);



      document.querySelectorAll('.portion-btn').forEach(btn => {
        btn.addEventListener('click', () => updatePortionMultiplier(Number(btn.dataset.mult)));
      });

      document.getElementById('resSlotSelect').addEventListener('change', e => {
        const data = getUserData();
        if (!data.ui) data.ui = {};
        data.ui.lastScanSlot = e.target.value;
        saveDB();
      });

      document.getElementById('logScannedMealBtn').addEventListener('click', () => {
        const data = getUserData();
        const meal = {
          id: uid('log'),
          date: selectedDate,
          slot: document.getElementById('resSlotSelect').value,
          name: document.getElementById('resMealName').value.trim() || 'Scanned Meal',
          serving: `${currentMultiplier}× ${document.getElementById('resServingText').textContent}`,
          calories: Number(document.getElementById('resCaloriesBig').textContent) || 0,
          protein: Number(document.getElementById('resProtein').value) || 0,
          carbs: Number(document.getElementById('resCarbs').value) || 0,
          fat: Number(document.getElementById('resFat').value) || 0,
          fiber: Number(document.getElementById('resFiber').value) || 0,
          source: 'ai',
          image: (scanMode === 'photo' && currentImageThumbUrl) ? currentImageThumbUrl : undefined
        };
        data.logs.push(meal);
        saveDB();
        showToast(`Logged ${meal.name} (${meal.calories} kcal)`);
        switchTab('today');
      });

      document.getElementById('saveScannedToLibraryBtn').addEventListener('click', () => {
        const data = getUserData();
        const newMeal = {
          id: uid('lib'),
          name: document.getElementById('resMealName').value.trim() || 'Scanned Meal',
          slot: document.getElementById('resSlotSelect').value,
          veg: false,
          highProtein: (Number(document.getElementById('resProtein').value) || 0) >= 18,
          calories: Number(document.getElementById('resCaloriesBig').textContent) || 0,
          protein: Number(document.getElementById('resProtein').value) || 0,
          carbs: Number(document.getElementById('resCarbs').value) || 0,
          fat: Number(document.getElementById('resFat').value) || 0,
          fiber: Number(document.getElementById('resFiber').value) || 0,
          serving: document.getElementById('resServingText').textContent,
          image: (scanMode === 'photo' && currentImageThumbUrl) ? currentImageThumbUrl : undefined,
          ingredients: (Array.isArray(baseScanResult?.items) ? baseScanResult.items.map(it => [it.name, '', 'Produce']) : [])
        };
        data.library.unshift(newMeal);
        saveDB();
        showToast(`Saved "${newMeal.name}" to Meal Library`);
      });

      // Planner events
      function syncLibraryFilterButtons() {
        document.querySelectorAll('.lib-filter').forEach(b => {
          b.className = b.dataset.filter === libraryFilter
            ? 'lib-filter px-3 py-1.5 rounded-full text-xs font-semibold bg-emerald-700 text-white shrink-0'
            : 'lib-filter px-3 py-1.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-700 hover:bg-slate-200 shrink-0';
        });
      }
      document.getElementById('toggleWeekViewBtn').addEventListener('click', () => {
        showWeekOverview = !showWeekOverview;
        const data = getUserData();
        if (!data.ui) data.ui = {};
        data.ui.showWeekOverview = showWeekOverview;
        saveDB();
        renderPlanner();
      });
      document.getElementById('autoFillDayBtn').addEventListener('click', () => {
        if (!autoFillDay(selectedPlanDay)) {
          showToast('Create custom meals in your Meal Library first', 'info');
          return;
        }
        saveDB();
        renderPlanner();
        showToast(`Auto-filled ${DAY_NAMES[selectedPlanDay]}'s plan`);
      });
      document.getElementById('autoFillWeekBtn').addEventListener('click', () => {
        if (!getAllLibraryMeals().length) {
          showToast('Create custom meals in your Meal Library first', 'info');
          return;
        }
        DAYS.forEach(autoFillDay);
        saveDB();
        renderPlanner();
        showToast('Auto-filled full week meal plan!');
      });
      document.getElementById('clearPlanDayBtn').addEventListener('click', () => {
        getUserData().planner[selectedPlanDay] = { breakfast: null, lunch: null, dinner: null, snack: null };
        saveDB();
        renderPlanner();
        showToast(`Cleared ${DAY_NAMES[selectedPlanDay]}`);
      });
      document.getElementById('logPlannerDayBtn').addEventListener('click', () => {
        const data = getUserData();
        const dp = data.planner[selectedPlanDay] || {};
        let c = 0;
        SLOTS.forEach(s => {
          const m = dp[s.key];
          if (!m) return;
          data.logs.push({
            id: uid('log'), date: selectedDate, slot: s.key,
            name: m.name, serving: m.serving || '1 serving', calories: m.calories,
            protein: m.protein, carbs: m.carbs, fat: m.fat, fiber: m.fiber || 0,
            source: 'planner', image: m.image
          });
          c++;
        });
        saveDB();
        showToast(`Copied ${c} meals to Today's log`);
      });
      document.getElementById('openCustomMealModalBtn').addEventListener('click', () => openMealModal('library', 'lunch'));
      document.getElementById('librarySearchInput').addEventListener('input', renderLibrary);
      document.querySelectorAll('.lib-filter').forEach(btn => {
        btn.addEventListener('click', () => {
          libraryFilter = btn.dataset.filter;
          const data = getUserData();
          if (!data.ui) data.ui = {};
          data.ui.libraryFilter = libraryFilter;
          saveDB();
          syncLibraryFilterButtons();
          renderLibrary();
        });
      });


      // Habits & Hydration events
      document.getElementById('habitsPrevDateBtn').addEventListener('click', () => {
        selectedDate = shiftDate(selectedDate, -1);
        renderHabits();
      });
      document.getElementById('habitsNextDateBtn').addEventListener('click', () => {
        selectedDate = shiftDate(selectedDate, 1);
        renderHabits();
      });
      document.getElementById('habitsDateLabel').addEventListener('click', () => {
        selectedDate = getTodayKey();
        renderHabits();
      });
      const curDateLbl = document.getElementById('currentDateLabel');
      if (curDateLbl) {
        curDateLbl.style.cursor = 'pointer';
        curDateLbl.title = 'Tap to jump to Today';
        curDateLbl.addEventListener('click', () => {
          selectedDate = getTodayKey();
          renderToday();
        });
      }
      function adjustHabitsWater(delta) {
        const data = getUserData();
        if (!data.waterByDate) data.waterByDate = {};
        data.waterByDate[selectedDate] = Math.max(0, Math.min(20, (data.waterByDate[selectedDate] || 0) + delta));
        saveDB();
        renderHabits();
      }
      document.getElementById('habitsWaterMinusBtn').addEventListener('click', () => adjustHabitsWater(-1));
      document.getElementById('habitsWaterPlus1Btn').addEventListener('click', () => adjustHabitsWater(1));
      document.getElementById('habitsWaterPlus2Btn').addEventListener('click', () => adjustHabitsWater(2));
      document.getElementById('habitsWaterPlus4Btn').addEventListener('click', () => adjustHabitsWater(4));
      document.getElementById('habitsWaterGoalMinus').addEventListener('click', () => {
        const data = getUserData();
        data.settings.waterTarget = Math.max(4, (Number(data.settings.waterTarget) || 8) - 1);
        saveDB();
        renderHabits();
      });
      document.getElementById('habitsWaterGoalPlus').addEventListener('click', () => {
        const data = getUserData();
        data.settings.waterTarget = Math.min(16, (Number(data.settings.waterTarget) || 8) + 1);
        saveDB();
        renderHabits();
      });

      function setHabitsSleep(val) {
        const data = getUserData();
        const day = getHabitDayEntry(data, selectedDate);
        day.sleep = Math.max(0, Math.min(18, Math.round(val * 2) / 2));
        saveDB();
        renderHabits();
      }
      document.getElementById('habitsSleepMinusBtn').addEventListener('click', () => {
        const day = getHabitDayEntry(getUserData(), selectedDate);
        setHabitsSleep((Number(day.sleep) || 0) - 0.5);
      });
      document.getElementById('habitsSleepPlusBtn').addEventListener('click', () => {
        const day = getHabitDayEntry(getUserData(), selectedDate);
        setHabitsSleep((Number(day.sleep) || 0) + 0.5);
      });
      document.getElementById('habitsSleepInput').addEventListener('change', e => {
        setHabitsSleep(Number(e.target.value) || 0);
      });
      document.getElementById('habitsSleepGoalInput').addEventListener('change', e => {
        const h = ensureHabitsData(getUserData());
        h.sleepTarget = Math.max(4, Math.min(12, Number(e.target.value) || 8));
        saveDB();
        renderHabits();
      });
      document.querySelectorAll('[data-sleep-preset]').forEach(btn => {
        btn.addEventListener('click', () => setHabitsSleep(Number(btn.dataset.sleepPreset) || 0));
      });

      function setHabitsSteps(val) {
        const data = getUserData();
        const day = getHabitDayEntry(data, selectedDate);
        day.steps = Math.max(0, Math.min(100000, Math.round(val)));
        saveDB();
        renderHabits();
      }
      document.getElementById('habitsStepsInput').addEventListener('change', e => {
        setHabitsSteps(Number(e.target.value) || 0);
      });
      document.getElementById('habitsStepsResetBtn').addEventListener('click', () => setHabitsSteps(0));
      document.getElementById('habitsStepsGoalInput').addEventListener('change', e => {
        const h = ensureHabitsData(getUserData());
        h.stepsTarget = Math.max(1000, Math.min(50000, Number(e.target.value) || 8000));
        saveDB();
        renderHabits();
      });
      document.querySelectorAll('[data-steps-add]').forEach(btn => {
        btn.addEventListener('click', () => {
          const day = getHabitDayEntry(getUserData(), selectedDate);
          setHabitsSteps((Number(day.steps) || 0) + (Number(btn.dataset.stepsAdd) || 0));
        });
      });

      document.getElementById('addHabitForm').addEventListener('submit', e => {
        e.preventDefault();
        const nameEl = document.getElementById('newHabitNameInput');
        const name = nameEl.value.trim();
        if (!name) return;
        const h = ensureHabitsData(getUserData());
        h.items.push({
          id: uid('hab'),
          name,
          category: document.getElementById('newHabitCatSelect').value || 'Custom'
        });
        nameEl.value = '';
        saveDB();
        renderHabits();
        showToast('Habit added');
      });

      // Settings & Shared API events
      function persistApiFields(silent = false) {
        if (!isAdminSession()) return;
        db.sharedApi.apiKey = document.getElementById('apiKeyInput').value.trim();
        db.sharedApi.model = document.getElementById('modelSelect').value;
        saveDB();
        updateApiStatusBadge();
        if (!silent) showToast(db.sharedApi.apiKey ? 'Shared Gemini API saved for all users!' : 'Switched to Demo Mode');
      }
      bindPasswordToggle('toggleKeyVisBtn', 'apiKeyInput', 'Show key', 'Hide key');
      document.getElementById('saveApiBtn').addEventListener('click', () => persistApiFields(false));
      document.getElementById('apiKeyInput').addEventListener('change', () => persistApiFields(true));
      document.getElementById('modelSelect').addEventListener('change', async () => {
        persistApiFields(true);
        if (CLOUD_ENABLED && isAdminSession()) {
          try { await sbRpc('nl_admin_set_model', { p_token: cloudToken, p_model: db.sharedApi.model }); } catch (e) {}
        }
        showToast(`Model set to ${db.sharedApi.model}`);
      });
      document.getElementById('dismissAnnouncementBtn')?.addEventListener('click', () => {
        const msg = (CLOUD_ENABLED ? globalAnnouncementText : (db.sharedApi?.announcement || '')).trim();
        try { if (msg) localStorage.setItem(DISMISSED_ANN_KEY, msg); } catch (e) {}
        document.getElementById('globalAnnouncementBanner')?.classList.add('hidden');
      });

      async function saveAdminControls(annVal, limVal) {
        const cleanAnn = String(annVal || '').trim().slice(0, 240);
        const cleanLim = Math.max(0, Math.min(100, Number(limVal) || 0));
        if (CLOUD_ENABLED && cloudToken) {
          try {
            await sbRpc('nl_admin_set_controls', { p_token: cloudToken, p_announcement: cleanAnn, p_daily_scan_limit: cleanLim });
            globalAnnouncementText = cleanAnn;
            globalDailyScanLimit = cleanLim;
          } catch (err) {
            showToast(`Run admin_controls_upgrade.sql in Supabase first (${err.message})`, 'error');
            return;
          }
        } else {
          db.sharedApi.announcement = cleanAnn;
          db.sharedApi.dailyScanLimit = cleanLim;
          saveDB();
        }
        try { localStorage.removeItem(DISMISSED_ANN_KEY); } catch (e) {}
        renderGlobalAnnouncement();
        showToast('Admin controls saved!');
      }

      document.getElementById('saveAdminControlsBtn')?.addEventListener('click', () => {
        saveAdminControls(
          document.getElementById('adminAnnouncementInput')?.value || '',
          document.getElementById('adminScanLimitSelect')?.value || 0
        );
      });
      document.getElementById('adminClearAnnBtn')?.addEventListener('click', () => {
        const inp = document.getElementById('adminAnnouncementInput');
        if (inp) inp.value = '';
        saveAdminControls('', document.getElementById('adminScanLimitSelect')?.value || 0);
      });

      document.getElementById('clearApiBtn').addEventListener('click', () => {
        if (!isAdminSession()) return;
        db.sharedApi.apiKey = '';
        document.getElementById('apiKeyInput').value = '';
        saveDB();
        updateApiStatusBadge();
        showToast('Shared API key removed');
      });

      // Self Password Change
      document.getElementById('selfPassForm').addEventListener('submit', async e => {
        e.preventDefault();
        const u = getViewingUser();
        if (!u) return;
        const curr = document.getElementById('selfCurrentPass').value;
        const next1 = document.getElementById('selfNewPass').value;
        const next2 = document.getElementById('selfNewPass2').value;
        if (CLOUD_ENABLED) {
          if (next1.length < 4 || next1 !== next2) {
            showToast('New passwords must match and be at least 4 characters', 'error');
            return;
          }
          try {
            await sbRpc('nl_change_own_password', { p_token: cloudToken, p_current_pass: curr, p_new_pass: next1 });
            document.getElementById('selfPassForm').reset();
            showToast('Password updated in Cloud DB!');
          } catch (err) {
            showToast(err.message, 'error');
          }
          return;
        }
        const currHash = await hashPassword(curr, u.salt);
        if (currHash !== u.passwordHash) {
          showToast('Current password is incorrect', 'error');
          return;
        }
        if (next1.length < 4 || next1 !== next2) {
          showToast('New passwords must match and be at least 4 characters', 'error');
          return;
        }
        const newSalt = randomSalt();
        u.salt = newSalt;
        u.passwordHash = await hashPassword(next1, newSalt);
        saveDB();
        document.getElementById('selfPassForm').reset();
        showToast('Password updated!');
      });

      // Calculator & Targets auto-save
      ['calcAge', 'calcSex', 'calcHeight', 'calcWeight', 'calcActivity', 'calcGoal'].forEach(id => {
        document.getElementById(id).addEventListener('change', () => {
          const s = getUserData().settings;
          s.age = Number(document.getElementById('calcAge').value) || 28;
          s.sex = document.getElementById('calcSex').value;
          s.height = Number(document.getElementById('calcHeight').value) || 173;
          s.weight = Number(document.getElementById('calcWeight').value) || 70;
          s.activity = Number(document.getElementById('calcActivity').value) || 1.55;
          s.goal = document.getElementById('calcGoal').value;
          saveDB();
        });
      });

      ['targetCalInput', 'targetProInput', 'targetCarbInput', 'targetFatInput', 'targetWaterInput'].forEach(id => {
        document.getElementById(id).addEventListener('change', () => {
          const s = getUserData().settings;
          s.calorieTarget = Math.max(1000, Number(document.getElementById('targetCalInput').value) || 2000);
          s.proteinTarget = Math.max(20, Number(document.getElementById('targetProInput').value) || 130);
          s.carbsTarget = Math.max(20, Number(document.getElementById('targetCarbInput').value) || 220);
          s.fatTarget = Math.max(15, Number(document.getElementById('targetFatInput').value) || 65);
          s.waterTarget = Math.max(4, Math.min(16, Number(document.getElementById('targetWaterInput').value) || 8));
          saveDB();
        });
      });

      document.querySelectorAll('.preset-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          getUserData().settings.macroPreset = btn.dataset.preset;
          saveDB();
          renderSettings();
        });
      });

      document.getElementById('calcProteinPerKg').addEventListener('change', e => {
        getUserData().settings.proteinPerKg = e.target.value || 'auto';
        saveDB();
      });
      document.getElementById('targetProInput').addEventListener('input', e => {
        updateProteinPerKgBadge(e.target.value, document.getElementById('calcWeight').value);
      });

      document.getElementById('calcApplyBtn').addEventListener('click', () => {
        const s = getUserData().settings;
        const age = Number(document.getElementById('calcAge').value) || 28;
        const sex = document.getElementById('calcSex').value;
        const height = Number(document.getElementById('calcHeight').value) || 173;
        const weight = Number(document.getElementById('calcWeight').value) || 70;
        const activity = Number(document.getElementById('calcActivity').value) || 1.55;
        const goal = document.getElementById('calcGoal').value;
        const proteinPerKg = document.getElementById('calcProteinPerKg').value || 'auto';

        const bmr = (10 * weight) + (6.25 * height) - (5 * age) + (sex === 'male' ? 5 : -161);
        let tdee = Math.round(bmr * activity);
        if (goal === 'lose') tdee -= 400;
        if (goal === 'gain') tdee += 300;
        tdee = Math.max(1200, Math.round(tdee / 10) * 10);

        Object.assign(s, { age, sex, height, weight, activity, goal, proteinPerKg });
        const macros = computeBodyweightMacros(tdee, s);
        Object.assign(s, {
          calorieTarget: tdee,
          proteinTarget: macros.proteinTarget,
          carbsTarget: macros.carbsTarget,
          fatTarget: macros.fatTarget
        });
        saveDB();
        renderSettings();
        showToast(`Targets updated: ${tdee} kcal • ${macros.proteinTarget}g P (${macros.gPerKg} g/kg)`);
      });

      document.getElementById('saveTargetsBtn').addEventListener('click', () => {
        const s = getUserData().settings;
        s.calorieTarget = Math.max(1000, Number(document.getElementById('targetCalInput').value) || 2000);
        s.proteinTarget = Math.max(20, Number(document.getElementById('targetProInput').value) || 130);
        s.carbsTarget = Math.max(20, Number(document.getElementById('targetCarbInput').value) || 220);
        s.fatTarget = Math.max(15, Number(document.getElementById('targetFatInput').value) || 65);
        s.waterTarget = Math.max(4, Math.min(16, Number(document.getElementById('targetWaterInput').value) || 8));
        saveDB();
        updateProteinPerKgBadge(s.proteinTarget, s.weight);
        showToast('Manual targets saved!');
      });

      function persistWeightGoalFields(silent = false) {
        const s = getUserData().settings;
        const startW = Number(document.getElementById('goalStartWeight').value);
        const currW = Number(document.getElementById('goalCurrentWeight').value);
        const targW = Number(document.getElementById('goalTargetWeight').value);
        const targDate = document.getElementById('goalTargetDate').value;
        if (startW > 0) s.startWeight = startW;
        if (currW > 0) {
          s.weight = currW;
          document.getElementById('calcWeight').value = currW;
        }
        if (targW > 0) s.targetWeight = targW;
        if (targDate) s.targetDate = targDate;
        saveDB();
        renderWeightGoalCard();
        renderTodayWeightGoal();
        if (!silent) showToast('Body weight goal saved!');
      }

      ['goalStartWeight', 'goalCurrentWeight', 'goalTargetWeight', 'goalTargetDate'].forEach(id => {
        document.getElementById(id).addEventListener('change', () => persistWeightGoalFields(true));
      });
      document.getElementById('saveWeightGoalBtn').addEventListener('click', () => persistWeightGoalFields(false));
      document.getElementById('applyWeightGoalCalBtn').addEventListener('click', () => {
        persistWeightGoalFields(true);
        const s = getUserData().settings;
        const g = computeWeightGoalStats(s);
        const macros = computeBodyweightMacros(g.recommendedCal, s);
        s.calorieTarget = g.recommendedCal;
        s.proteinTarget = macros.proteinTarget;
        s.carbsTarget = macros.carbsTarget;
        s.fatTarget = macros.fatTarget;
        saveDB();
        renderSettings();
        showToast(`Daily target set to ${g.recommendedCal.toLocaleString()} kcal • ${macros.proteinTarget}g P (${macros.gPerKg} g/kg)`);
      });
      document.getElementById('todayWeightEditBtn').addEventListener('click', () => {
        switchTab('settings');
        setTimeout(() => document.getElementById('goalTargetWeight').scrollIntoView({ behavior: 'smooth', block: 'center' }), 100);
      });

      // Profile Export / Import / Clear
      document.getElementById('exportJsonBtn').addEventListener('click', () => {
        const u = getViewingUser();
        const blob = new Blob([JSON.stringify(getUserData(), null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `nutrilens-${(u?.name || 'profile').toLowerCase().replace(/\s+/g, '-')}-${getTodayKey()}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('Profile backup exported');
      });

      document.getElementById('importJsonInput').addEventListener('change', e => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const r = new FileReader();
        r.onload = () => {
          try {
            const parsed = JSON.parse(r.result);
            if (!parsed || !parsed.settings) throw new Error('Invalid backup');
            const u = getViewingUser();
            if (!u) return;
            u.data = { ...createFreshUserData(), ...parsed };
            saveDB();
            renderSettings();
            renderToday();
            showToast('Profile data imported!');
          } catch (err) {
            showToast('Invalid JSON backup file', 'error');
          }
        };
        r.readAsText(file);
      });

      document.getElementById('resetDemoDataBtn').addEventListener('click', () => {
        const data = getUserData();
        data.logs = [];
        data.waterByDate = {};
        saveDB();
        renderToday();
        showToast('Cleared logged meals & water');
      });

      // Admin CRUD events — Live Calorie, Pace & Macro Builder for New Users
      let newUserCalManualOverride = false;
      function computeNewUserOnboardingPlan() {
        const age = Math.max(13, Math.min(95, Number(document.getElementById('newUserAge')?.value) || 25));
        const sex = document.getElementById('newUserSex')?.value === 'female' ? 'female' : 'male';
        const height = Math.max(110, Math.min(230, Number(document.getElementById('newUserHeight')?.value) || 173));
        const weight = Math.max(30, Math.min(250, Number(document.getElementById('newUserWeight')?.value) || 70));
        const targetWeight = Math.max(30, Math.min(250, Number(document.getElementById('newUserTargetWeight')?.value) || weight));
        const pace = Math.max(0, Math.min(1.5, Number(document.getElementById('newUserPace')?.value) || 0));
        const activity = Number(document.getElementById('newUserActivity')?.value) || 1.55;
        const proteinPerKg = document.getElementById('newUserProteinPerKg')?.value || 'auto';
        const macroPreset = document.getElementById('newUserMacroPreset')?.value || 'balanced';

        const diff = Number((targetWeight - weight).toFixed(1));
        const goal = (pace === 0 || Math.abs(diff) < 0.2) ? 'maintain' : (diff < 0 ? 'lose' : 'gain');
        const bmr = (10 * weight) + (6.25 * height) - (5 * age) + (sex === 'female' ? -161 : 5);
        const tdee = Math.round(bmr * activity);
        const dailyDelta = goal === 'maintain' ? 0 : Math.round((diff < 0 ? -1 : 1) * (pace * 7700) / 7);
        const minSafe = sex === 'female' ? 1200 : 1400;
        const autoCal = Math.max(minSafe, Math.min(5000, Math.round((tdee + dailyDelta) / 10) * 10));

        const calInput = document.getElementById('newUserCal');
        const cal = newUserCalManualOverride && calInput
          ? Math.max(1000, Math.min(6000, Number(calInput.value) || autoCal))
          : autoCal;

        const estWeeks = (goal === 'maintain' || pace <= 0) ? 12 : Math.max(1, Math.ceil(Math.abs(diff) / pace));
        const targetDate = shiftDate(getTodayKey(), estWeeks * 7);
        const waterTarget = Math.max(8, Math.min(14, Math.round((weight * 35) / 250)));

        const tempSettings = { age, sex, height, weight, startWeight: weight, targetWeight, targetDate, activity, goal, macroPreset, proteinPerKg, waterTarget };
        const macros = computeBodyweightMacros(cal, tempSettings);
        return {
          ...tempSettings,
          calorieTarget: cal,
          proteinTarget: macros.proteinTarget,
          carbsTarget: macros.carbsTarget,
          fatTarget: macros.fatTarget,
          gPerKg: macros.gPerKg,
          tdee,
          estWeeks,
          pace
        };
      }

      function updateNewUserPreview(resetManual = false) {
        if (resetManual) newUserCalManualOverride = false;
        const plan = computeNewUserOnboardingPlan();
        const calInput = document.getElementById('newUserCal');
        if (calInput && !newUserCalManualOverride) calInput.value = String(plan.calorieTarget);
        const prev = document.getElementById('newUserMacroPreview');
        if (prev) {
          const goalTxt = plan.goal === 'lose'
            ? `Cut (${plan.pace} kg/wk · ~${plan.estWeeks} wks)`
            : plan.goal === 'gain'
              ? `Bulk (${plan.pace} kg/wk · ~${plan.estWeeks} wks)`
              : 'Maintain';
          prev.textContent = `${plan.proteinTarget}g P (${plan.gPerKg} g/kg) · ${plan.carbsTarget}g C · ${plan.fatTarget}g F · ${plan.waterTarget} glasses · ${goalTxt}`;
        }
      }

      ['newUserAge', 'newUserSex', 'newUserHeight', 'newUserWeight', 'newUserTargetWeight', 'newUserPace', 'newUserActivity', 'newUserProteinPerKg', 'newUserMacroPreset'].forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', () => updateNewUserPreview(true));
        el.addEventListener('change', () => updateNewUserPreview(true));
      });
      document.getElementById('newUserCal')?.addEventListener('input', () => {
        newUserCalManualOverride = true;
        updateNewUserPreview(false);
      });
      updateNewUserPreview(true);

      document.getElementById('newUserRole')?.addEventListener('change', e => {
        document.getElementById('newUserPermsWrap')?.classList.toggle('hidden', e.target.value !== 'subadmin');
      });
      document.getElementById('adminEditRole')?.addEventListener('change', e => {
        document.getElementById('editUserPermsWrap')?.classList.toggle('hidden', e.target.value !== 'subadmin');
      });

      document.getElementById('createUserForm').addEventListener('submit', async e => {
        e.preventDefault();
        if (!hasAdminPerm('create_users')) {
          showToast('You do not have permission to create accounts', 'error');
          return;
        }
        if (db.users.length >= MAX_USERS) {
          showToast(`Maximum of ${MAX_USERS} users reached`, 'error');
          return;
        }
        const name = document.getElementById('newUserName').value.trim();
        const pass = document.getElementById('newUserPass').value;
        if (!name || pass.length < 4) {
          showToast('Enter a name and a password of at least 4 characters', 'error');
          return;
        }
        if (db.users.some(u => u.name.toLowerCase() === name.toLowerCase())) {
          showToast('A profile with that name already exists', 'error');
          return;
        }
        const plan = computeNewUserOnboardingPlan();
        const initialData = createFreshUserData(plan.calorieTarget);
        Object.assign(initialData.settings, {
          calorieTarget: plan.calorieTarget,
          proteinTarget: plan.proteinTarget,
          carbsTarget: plan.carbsTarget,
          fatTarget: plan.fatTarget,
          waterTarget: plan.waterTarget,
          age: plan.age,
          sex: plan.sex,
          height: plan.height,
          weight: plan.weight,
          startWeight: plan.startWeight,
          targetWeight: plan.targetWeight,
          targetDate: plan.targetDate,
          activity: plan.activity,
          goal: plan.goal,
          macroPreset: plan.macroPreset,
          proteinPerKg: plan.proteinPerKg
        });

        const chosenRole = isSuperAdmin() && document.getElementById('newUserRole')?.value === 'subadmin' ? 'subadmin' : 'user';
        const chosenPerms = chosenRole === 'subadmin' ? readPermCheckboxes('newPerm_') : {};

        if (CLOUD_ENABLED) {
          try {
            await sbRpc('nl_admin_create_user', {
              p_token: cloudToken,
              p_name: name,
              p_password: pass,
              p_color: selectedAvatarColor,
              p_initial_data: initialData,
              p_role: chosenRole,
              p_permissions: chosenPerms
            });
            document.getElementById('createUserForm').reset();
            document.getElementById('newUserPermsWrap')?.classList.add('hidden');
            updateNewUserPreview(true);
            renderAdminPanel();
            showToast(`Created ${chosenRole === 'subadmin' ? 'Sub-Admin ' : ''}"${name}" (${plan.calorieTarget} kcal · ${plan.proteinTarget}g P)`);
          } catch (err) {
            showToast(err.message, 'error');
          }
          return;
        }
        const salt = randomSalt();
        const passwordHash = await hashPassword(pass, salt);
        db.users.push({
          id: uid('user'),
          name,
          role: chosenRole,
          permissions: chosenPerms,
          color: selectedAvatarColor,
          salt,
          passwordHash,
          createdAt: new Date().toISOString(),
          data: initialData
        });
        saveDB();
        document.getElementById('createUserForm').reset();
        document.getElementById('newUserPermsWrap')?.classList.add('hidden');
        updateNewUserPreview(true);
        renderAdminPanel();
        showToast(`Created ${chosenRole === 'subadmin' ? 'Sub-Admin ' : ''}"${name}" (${plan.calorieTarget} kcal · ${plan.proteinTarget}g P)`);
      });

      // Admin Custom Barcode Database CRUD + Camera Barcode & Nutrition Label Auto-Fill
      let cloudBarcodes = [];
      let adminBcScanner = null;
      let adminBcCamRunning = false;

      async function stopAdminBarcodeCam() {
        const box = document.getElementById('adminBcCamBox');
        if (box) box.classList.add('hidden');
        if (adminBcScanner && adminBcCamRunning) {
          try { await adminBcScanner.stop(); } catch (e) {}
          try { adminBcScanner.clear(); } catch (e) {}
        }
        adminBcScanner = null;
        adminBcCamRunning = false;
      }

      async function startAdminBarcodeCam() {
        if (typeof Html5Qrcode === 'undefined') {
          showToast('Barcode camera library not loaded', 'error');
          return;
        }
        await stopBarcodeScanner();
        await stopAdminBarcodeCam();
        const box = document.getElementById('adminBcCamBox');
        if (box) box.classList.remove('hidden');
        try {
          adminBcScanner = new Html5Qrcode('adminBcReader');
          adminBcCamRunning = true;
          await adminBcScanner.start(
            { facingMode: 'environment' },
            { fps: 10, qrbox: { width: 240, height: 120 } },
            async decodedText => {
              const code = String(decodedText || '').replace(/[^0-9]/g, '');
              if (code.length < 6) return;
              document.getElementById('bcCodeInput').value = code;
              await stopAdminBarcodeCam();
              showToast(`Scanned barcode: ${code}`);
            },
            () => {}
          );
        } catch (err) {
          await stopAdminBarcodeCam();
          showToast('Camera unavailable — enter barcode digits manually', 'error');
        }
      }

      function compressLabelPhoto(file) {
        return new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error('Could not read image file'));
          reader.onload = () => {
            const img = new Image();
            img.onerror = () => reject(new Error('Invalid image'));
            img.onload = () => {
              const maxDim = 1400;
              const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
              const canvas = document.createElement('canvas');
              canvas.width = Math.round(img.width * scale);
              canvas.height = Math.round(img.height * scale);
              canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
              const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
              resolve({ base64: dataUrl.split(',')[1], mime: 'image/jpeg' });
            };
            img.src = reader.result;
          };
          reader.readAsDataURL(file);
        });
      }

      async function scanNutritionLabelForAdmin(file) {
        if (!file) return;
        const statusEl = document.getElementById('bcScanStatusText');
        const scanBtn = document.getElementById('bcScanLabelBtn');
        if (scanBtn) scanBtn.disabled = true;
        if (statusEl) statusEl.textContent = 'Reading nutrition label...';
        try {
          const { base64, mime } = await compressLabelPhoto(file);
          const labelInstruction = 'IMPORTANT: This is a packaged food Nutrition Facts label. Read the exact printed PER 100g values (NOT per serving) for calories (kcal), protein (g), carbs (g), fat (g), and fiber (g). If only per-serving is printed, convert mathematically to per 100g. Put the brand + product name in "name", and put the printed serving size in "serving" (for example "1 bowl (50g)" or "40g").';
          let parsed = null;

          if (CLOUD_ENABLED && PROXY_URL && cloudToken) {
            const resp = await fetch(PROXY_URL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'apikey': SB_KEY,
                'Authorization': `Bearer ${SB_KEY}`
              },
              body: JSON.stringify({
                sessionToken: cloudToken,
                mode: 'photo',
                photoNote: labelInstruction,
                imageBase64: base64,
                imageMime: mime
              })
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || data.error) throw new Error(data.error || `Scan failed (${resp.status})`);
            parsed = data.result || data;
          } else if (db.sharedApi?.apiKey && db.sharedApi.apiKey.trim().length > 10) {
            const model = db.sharedApi.model || 'gemini-3.8-flash';
            const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(db.sharedApi.apiKey.trim())}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [{
                  parts: [
                    { text: `${labelInstruction} Return ONLY valid JSON: {"name":"Product Name","serving":"1 bowl (50g)","calories":400,"protein":20,"carbs":55,"fat":8,"fiber":6}` },
                    { inline_data: { mime_type: mime, data: base64 } }
                  ]
                }],
                generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
              })
            });
            const j = await resp.json();
            const txt = j?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            const m = txt.match(/\{[\s\S]*\}/);
            if (!m) throw new Error('Could not parse label response');
            parsed = JSON.parse(m[0]);
          } else {
            throw new Error('Connect Cloud or set a Gemini API key to scan labels.');
          }

          if (!parsed) throw new Error('Could not read nutrition values from photo.');
          if (parsed.name && !document.getElementById('bcNameInput').value.trim()) {
            document.getElementById('bcNameInput').value = String(parsed.name).trim();
          }
          if (parsed.serving) {
            const sStr = String(parsed.serving).trim();
            document.getElementById('bcServingLabelInput').value = sStr;
            const gMatch = sStr.match(/(\d+(?:\.\d+)?)\s*(?:g|gm|gms|grams|ml)/i);
            if (gMatch) document.getElementById('bcServingGInput').value = String(Math.round(Number(gMatch[1])));
          }
          if (parsed.calories != null) document.getElementById('bcKcalInput').value = String(Math.round(Number(parsed.calories) * 10) / 10);
          if (parsed.protein != null) document.getElementById('bcProInput').value = String(Math.round(Number(parsed.protein) * 10) / 10);
          if (parsed.carbs != null) document.getElementById('bcCarbInput').value = String(Math.round(Number(parsed.carbs) * 10) / 10);
          if (parsed.fat != null) document.getElementById('bcFatInput').value = String(Math.round(Number(parsed.fat) * 10) / 10);
          if (parsed.fiber != null) document.getElementById('bcFibInput').value = String(Math.round(Number(parsed.fiber) * 10) / 10);
          updateBarcodeServingPreview();
          if (statusEl) statusEl.textContent = 'Auto-filled from label — review & tap Save!';
          showToast('Nutrition label scanned! Review values & save.');
        } catch (err) {
          if (statusEl) statusEl.textContent = '';
          showToast(err.message || 'Could not read nutrition label', 'error');
        } finally {
          if (scanBtn) scanBtn.disabled = false;
          const fi = document.getElementById('bcLabelFileInput');
          if (fi) fi.value = '';
        }
      }

      document.getElementById('bcScanBarcodeBtn')?.addEventListener('click', startAdminBarcodeCam);
      document.getElementById('bcStopCamBtn')?.addEventListener('click', stopAdminBarcodeCam);
      document.getElementById('bcScanLabelBtn')?.addEventListener('click', () => {
        document.getElementById('bcLabelFileInput')?.click();
      });
      document.getElementById('bcLabelFileInput')?.addEventListener('change', e => {
        const f = e.target.files?.[0];
        if (f) scanNutritionLabelForAdmin(f);
      });


      function updateBarcodeServingPreview() {
        const el = document.getElementById('bcServingPreview');
        if (!el) return;
        const g = Math.max(1, Number(document.getElementById('bcServingGInput')?.value) || 100);
        const kcal = Number(document.getElementById('bcKcalInput')?.value) || 0;
        const pro = Number(document.getElementById('bcProInput')?.value) || 0;
        const carb = Number(document.getElementById('bcCarbInput')?.value) || 0;
        const fat = Number(document.getElementById('bcFatInput')?.value) || 0;
        const fib = Number(document.getElementById('bcFibInput')?.value) || 0;
        if (kcal <= 0 && pro <= 0 && carb <= 0 && fat <= 0) {
          el.textContent = 'Enter per-100g label values to preview 1 serving.';
          return;
        }
        const s = g / 100;
        el.textContent = `Per ${g}g serving: ${Math.round(kcal * s)} kcal · ${(pro * s).toFixed(1)}g P · ${(carb * s).toFixed(1)}g C · ${(fat * s).toFixed(1)}g F · ${(fib * s).toFixed(1)}g Fib`;
      }
      ['bcServingGInput', 'bcKcalInput', 'bcProInput', 'bcCarbInput', 'bcFatInput', 'bcFibInput'].forEach(id => {
        document.getElementById(id)?.addEventListener('input', updateBarcodeServingPreview);
      });

      function renderAdminBarcodeList() {
        const listEl = document.getElementById('adminBarcodeList');
        const countEl = document.getElementById('adminBarcodeCount');
        if (!listEl) return;
        const all = CLOUD_ENABLED ? cloudBarcodes : (db.customBarcodes || []);
        if (countEl) countEl.textContent = `${all.length} product${all.length === 1 ? '' : 's'}`;
        const q = (document.getElementById('adminBarcodeSearch')?.value || '').trim().toLowerCase();
        const filtered = q
          ? all.filter(b => `${b.barcode} ${b.name} ${b.brand || ''}`.toLowerCase().includes(q))
          : all;
        if (!filtered.length) {
          listEl.innerHTML = `<p class="text-xs text-slate-400 text-center py-4">${all.length ? 'No matching products.' : 'No custom barcodes added yet. Add your first Indian product above!'}</p>`;
          return;
        }
        listEl.innerHTML = filtered.map(b => `
          <div class="rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-xs font-bold text-slate-900 truncate">${escapeHtml(b.brand ? `${b.brand} ${b.name}` : b.name)}</span>
                <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">${escapeHtml(b.barcode)}</span>
              </div>
              <div class="text-[11px] text-slate-500 mt-0.5">
                Per 100g: <strong>${Math.round(Number(b.kcal_100g) || 0)} kcal</strong> · ${b.protein_100g}g P · ${b.carbs_100g}g C · ${b.fat_100g}g F · ${b.fiber_100g || 0}g Fib • Serving: ${escapeHtml(b.serving_label || `${b.serving_g}g`)}
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" data-bc-edit="${escapeHtml(b.barcode)}" class="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-semibold">Edit</button>
              <button type="button" data-bc-del="${escapeHtml(b.barcode)}" class="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-semibold">Delete</button>
            </div>
          </div>
        `).join('');

        listEl.querySelectorAll('[data-bc-edit]').forEach(btn => {
          btn.addEventListener('click', () => {
            const b = (CLOUD_ENABLED ? cloudBarcodes : (db.customBarcodes || [])).find(x => x.barcode === btn.dataset.bcEdit);
            if (!b) return;
            document.getElementById('bcCodeInput').value = b.barcode;
            document.getElementById('bcNameInput').value = b.name;
            document.getElementById('bcBrandInput').value = b.brand || '';
            document.getElementById('bcServingGInput').value = b.serving_g || 100;
            document.getElementById('bcServingLabelInput').value = b.serving_label || '';
            document.getElementById('bcKcalInput').value = b.kcal_100g;
            document.getElementById('bcProInput').value = b.protein_100g;
            document.getElementById('bcCarbInput').value = b.carbs_100g;
            document.getElementById('bcFatInput').value = b.fat_100g;
            document.getElementById('bcFibInput').value = b.fiber_100g || 0;
            updateBarcodeServingPreview();
            document.getElementById('adminBarcodeForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
        });

        listEl.querySelectorAll('[data-bc-del]').forEach(btn => {
          btn.addEventListener('click', async () => {
            const code = btn.dataset.bcDel;
            if (CLOUD_ENABLED && cloudToken) {
              try {
                await sbRpc('nl_admin_delete_barcode', { p_token: cloudToken, p_barcode: code });
                showToast(`Deleted barcode ${code}`);
                renderAdminBarcodes();
              } catch (err) {
                showToast(err.message, 'error');
              }
              return;
            }
            db.customBarcodes = (db.customBarcodes || []).filter(x => x.barcode !== code);
            saveDB();
            renderAdminBarcodeList();
            showToast(`Deleted barcode ${code}`);
          });
        });
      }

      async function renderAdminBarcodes() {
        if (!hasAdminPerm('manage_controls')) return;
        if (CLOUD_ENABLED && cloudToken) {
          try {
            cloudBarcodes = await sbRpc('nl_admin_list_barcodes', { p_token: cloudToken }) || [];
          } catch (err) {
            cloudBarcodes = [];
          }
        }
        renderAdminBarcodeList();
      }

      document.getElementById('adminBarcodeSearch')?.addEventListener('input', renderAdminBarcodeList);
      document.getElementById('bcClearBtn')?.addEventListener('click', () => {
        document.getElementById('adminBarcodeForm')?.reset();
        updateBarcodeServingPreview();
      });
      document.getElementById('adminBarcodeForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        if (!hasAdminPerm('manage_controls')) {
          showToast('Permission required to manage barcodes', 'error');
          return;
        }
        const barcode = document.getElementById('bcCodeInput').value.replace(/[^0-9]/g, '').trim();
        const name = document.getElementById('bcNameInput').value.trim();
        const brand = document.getElementById('bcBrandInput').value.trim();
        const serving_g = Math.max(1, Number(document.getElementById('bcServingGInput').value) || 100);
        const serving_label = document.getElementById('bcServingLabelInput').value.trim() || `${serving_g}g`;
        const kcal_100g = Math.max(0, Number(document.getElementById('bcKcalInput').value) || 0);
        const protein_100g = Math.max(0, Number(document.getElementById('bcProInput').value) || 0);
        const carbs_100g = Math.max(0, Number(document.getElementById('bcCarbInput').value) || 0);
        const fat_100g = Math.max(0, Number(document.getElementById('bcFatInput').value) || 0);
        const fiber_100g = Math.max(0, Number(document.getElementById('bcFibInput').value) || 0);
        if (barcode.length < 6 || !name) {
          showToast('Enter a valid barcode (6+ digits) and product name', 'error');
          return;
        }
        if (CLOUD_ENABLED && cloudToken) {
          try {
            await sbRpc('nl_admin_upsert_barcode', {
              p_token: cloudToken,
              p_barcode: barcode,
              p_name: name,
              p_brand: brand,
              p_serving_g: serving_g,
              p_serving_label: serving_label,
              p_kcal_100g: kcal_100g,
              p_protein_100g: protein_100g,
              p_carbs_100g: carbs_100g,
              p_fat_100g: fat_100g,
              p_fiber_100g: fiber_100g
            });
            document.getElementById('adminBarcodeForm').reset();
            updateBarcodeServingPreview();
            renderAdminBarcodes();
            showToast(`Saved "${name}" (${barcode})`);
          } catch (err) {
            showToast(err.message, 'error');
          }
          return;
        }
        if (!Array.isArray(db.customBarcodes)) db.customBarcodes = [];
        const entry = { barcode, name, brand, serving_g, serving_label, kcal_100g, protein_100g, carbs_100g, fat_100g, fiber_100g, updated_at: new Date().toISOString() };
        const idx = db.customBarcodes.findIndex(x => x.barcode === barcode);
        if (idx >= 0) db.customBarcodes[idx] = entry;
        else db.customBarcodes.unshift(entry);
        saveDB();
        document.getElementById('adminBarcodeForm').reset();
        updateBarcodeServingPreview();
        renderAdminBarcodeList();
        showToast(`Saved "${name}" (${barcode})`);
      });

      document.getElementById('closeAdminEditBtn').addEventListener('click', () => document.getElementById('adminEditModal').classList.add('hidden'));
      document.getElementById('cancelAdminEditBtn').addEventListener('click', () => document.getElementById('adminEditModal').classList.add('hidden'));
      document.getElementById('adminEditForm').addEventListener('submit', async e => {
        e.preventDefault();
        if (!hasAdminPerm('manage_users')) {
          showToast('You do not have permission to edit users', 'error');
          return;
        }
        const targetId = document.getElementById('adminEditUserId').value;
        const newNameQuick = document.getElementById('adminEditName').value.trim();
        const newPassQuick = document.getElementById('adminEditPass').value;
        const roleWrapVisible = !document.getElementById('editUserRoleWrap')?.classList.contains('hidden');
        const nextRole = (isSuperAdmin() && roleWrapVisible) ? (document.getElementById('adminEditRole')?.value || null) : null;
        const nextPerms = nextRole === 'subadmin' ? readPermCheckboxes('editPerm_') : (nextRole === 'user' ? {} : null);

        if (CLOUD_ENABLED) {
          try {
            await sbRpc('nl_admin_update_user', {
              p_token: cloudToken,
              p_target_id: targetId,
              p_name: newNameQuick,
              p_new_password: newPassQuick || null,
              p_role: nextRole,
              p_permissions: nextPerms
            });
            document.getElementById('adminEditModal').classList.add('hidden');
            renderAdminPanel();
            showToast(`Updated ${newNameQuick}`);
          } catch (err) {
            showToast(err.message, 'error');
          }
          return;
        }
        const u = db.users.find(x => x.id === targetId);
        if (!u) return;
        if (newNameQuick) u.name = newNameQuick;
        if (newPassQuick) {
          if (newPassQuick.length < 4) {
            showToast('Password must be at least 4 characters', 'error');
            return;
          }
          const salt = randomSalt();
          u.salt = salt;
          u.passwordHash = await hashPassword(newPassQuick, salt);
        }
        if (isSuperAdmin() && u.role !== 'admin' && nextRole) {
          u.role = nextRole;
          u.permissions = nextRole === 'subadmin' ? (nextPerms || {}) : {};
        }
        saveDB();
        document.getElementById('adminEditModal').classList.add('hidden');
        renderAdminPanel();
        showToast(`Updated ${u.name}`);
      });

      document.getElementById('cancelDeleteUserBtn').addEventListener('click', () => {
        pendingDeleteUserId = null;
        document.getElementById('confirmDeleteModal').classList.add('hidden');
      });
      document.getElementById('confirmDeleteUserBtn').addEventListener('click', async () => {
        if (!isAdminSession() || !pendingDeleteUserId) return;
        if (CLOUD_ENABLED) {
          try {
            await sbRpc('nl_admin_delete_user', { p_token: cloudToken, p_target_id: pendingDeleteUserId });
            document.getElementById('confirmDeleteModal').classList.add('hidden');
            pendingDeleteUserId = null;
            renderAdminPanel();
            showToast('User deleted from Cloud DB');
          } catch (err) {
            showToast(err.message, 'error');
          }
          return;
        }
        const u = db.users.find(x => x.id === pendingDeleteUserId);
        if (u && u.role !== 'admin') {
          db.users = db.users.filter(x => x.id !== pendingDeleteUserId);
          if (viewingUserId === pendingDeleteUserId) viewingUserId = loggedInUserId;
          saveDB();
          renderAdminPanel();
          showToast(`Deleted "${u.name}"`);
        }
        pendingDeleteUserId = null;
        document.getElementById('confirmDeleteModal').classList.add('hidden');
      });

      document.getElementById('adminExportAllBtn').addEventListener('click', () => {
        if (!isAdminSession()) return;
        const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `nutrilens-all-users-${getTodayKey()}.json`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast('Full multi-user backup exported');
      });

      // Meal Modal events
      document.getElementById('addIngredientRowBtn').addEventListener('click', () => addIngredientRow());
      document.getElementById('closeMealModalBtn').addEventListener('click', closeMealModal);
      document.getElementById('cancelMealModalBtn').addEventListener('click', closeMealModal);
      document.getElementById('mealModal').addEventListener('click', e => {
        if (e.target.id === 'mealModal') closeMealModal();
      });
      document.getElementById('mealModalForm').addEventListener('submit', e => {
        e.preventDefault();
        const data = getUserData();
        const mode = document.getElementById('modalMode').value;
        const editId = document.getElementById('modalEditId').value;
        const payload = {
          name: document.getElementById('modalMealName').value.trim(),
          slot: document.getElementById('modalMealSlot').value,
          serving: document.getElementById('modalMealServing').value.trim() || '1 serving',
          calories: Number(document.getElementById('modalMealCal').value) || 0,
          protein: Number(document.getElementById('modalMealPro').value) || 0,
          carbs: Number(document.getElementById('modalMealCarb').value) || 0,
          fat: Number(document.getElementById('modalMealFat').value) || 0,
          fiber: Number(document.getElementById('modalMealFiber').value) || 0
        };

        if (mode === 'edit' && editId) {
          const idx = data.logs.findIndex(m => m.id === editId);
          if (idx >= 0) data.logs[idx] = { ...data.logs[idx], ...payload };
          showToast('Meal updated');
          renderToday();
        } else if (mode === 'library') {
          const ingredients = Array.from(document.querySelectorAll('#modalIngredientsRows .ing-row')).map(row => [
            row.querySelector('.ing-name').value.trim(),
            row.querySelector('.ing-qty').value.trim(),
            row.querySelector('.ing-cat').value
          ]).filter(item => item[0].length > 0);
          const chosenCat = document.getElementById('modalMealCategory')?.value || 'auto';
          data.library.unshift({ id: uid('lib'), ...payload, category: chosenCat === 'auto' ? classifyMealCategory(payload) : chosenCat, veg: true, highProtein: payload.protein >= 24, ingredients });
          showToast(`Saved "${payload.name}" with ${ingredients.length} ingredient${ingredients.length === 1 ? '' : 's'}`);
          renderPlanner();
        } else {
          data.logs.push({ id: uid('log'), date: selectedDate, ...payload, source: 'manual' });
          showToast(`Logged ${payload.name}`);
          renderToday();
        }
        saveDB();
        closeMealModal();
      });

      // ==================== BOOT ====================
      (async function boot() {
        if (CLOUD_ENABLED) {
          if (cloudToken) {
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const res = await sbRpc('nl_get_session_data', { p_token: cloudToken });
                cloudAuthUser = res.auth_user;
                cloudViewUser = res.view_user;
                cloudUserData = sanitizeUserDataBlobs({ ...createFreshUserData(), ...(res.data || {}) });
                const hadUnsavedLocal = applyPendingCloudSaveIfAny(res.view_user.id);
                if (res.gemini_model) db.sharedApi.model = res.gemini_model;
                if (typeof res.announcement === 'string') globalAnnouncementText = res.announcement;
                if (res.daily_scan_limit !== undefined) globalDailyScanLimit = Number(res.daily_scan_limit) || 0;
                loggedInUserId = res.auth_user.id;
                viewingUserId = res.view_user.id;
                mountActiveUser();
                if (hadUnsavedLocal) scheduleCloudSave();
                return;
              } catch (e) {
                const msg = String(e?.message || '');
                const isAuthDead = /expired|invalid|unauthorized|suspended|not found/i.test(msg);
                if (isAuthDead) {
                  cloudToken = null;
                  try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch (err) {}
                  break;
                }
                if (attempt === 0) {
                  await new Promise(r => setTimeout(r, 900));
                  continue;
                }
                console.warn('Session restore failed (network/timeout):', msg);
                showToast('Connection slow — refresh to reconnect', 'error');
              }
            }
          }
          showAuthScreen();
          return;
        }

        if (db.users.length > 0 && db.session?.staySignedIn && db.session?.loggedInUserId) {
          const found = db.users.find(u => u.id === db.session.loggedInUserId);
          if (found) {
            loggedInUserId = found.id;
            viewingUserId = found.id;
            mountActiveUser();
          } else {
            showAuthScreen();
          }
        } else {
          showAuthScreen();
        }
      })();
    
      // Clean up any previously registered push service worker
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.getRegistrations().then(regs => regs.forEach(r => r.unregister())).catch(() => {});
      }

})();