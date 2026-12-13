# Deploying CurioNila Studio on `vantalume.com` (Zero-Postiz Stack)

This codebase is ready to run **directly on your existing Hostinger Web Hosting plan** (using Hostinger's built-in Node.js 22 Web App runner + free SSL + Cron Jobs) with **$0 extra hosting cost** and **$0 Postiz fees** — or on a VPS with automatic Caddy HTTPS.

---

## Method 1 (Recommended — $0 Extra Cost): Hostinger Web Hosting Plan (`vantalume.com`)

Hostinger Web Hosting runs Node.js 22 + Fastify directly under hPanel, provisions free SSL automatically, and runs scheduled URL Cron Jobs in UTC. Our server automatically stores your SQLite database and media outside Hostinger's rotating `hbuilds/` directory (`~/domains/{domain}/curionila-data/curionila.sqlite`) so data persists across every redeploy and rollback.

### Step 1 — Open Node.js Web App Upload in Hostinger hPanel
1. Go to **hPanel → Websites → Add Website → Push your code, we host it → Upload your files**.
   - Target domain: `vantalume.com` *(if `vantalume.com` already shows a blank placeholder website on your plan, remove that empty placeholder slot first—or deploy onto subdomain `studio.vantalume.com`)*.
2. Upload **`curionila-hostinger-webapp.zip`** *(or generate a fresh one anytime with `python3 scripts/build-hostinger-zip.py`)*.

### Step 2 — Confirm Auto-Detected Build Settings
Confirm these settings before clicking Deploy:
- **Framework preset:** `Fastify` (or `Other`)
- **Runtime / Node.js version:** `Node.js` · `22`
- **Package manager:** `npm` *(auto-detected from `package-lock.json`)*
- **Build command:** `build` *(runs `npm run build` / `tsc -p tsconfig.json`)*
- **Output directory:** *(leave empty)*
- **Entry file:** `dist/index.js`

### Step 3 — Fill in the 4 Detected Environment Variables & Deploy
Hostinger detects `.env.example` automatically and prompts you for 4 starter keys:
- `DRY_RUN` = `true` *(keep `true` for initial tests; flip to `false` once OAuth is connected)*
- `PUBLIC_BASE_URL` = `https://vantalume.com` *(or `https://studio.vantalume.com` if you chose the subdomain)*
- `STUDIO_API_SECRET` = *(enter a strong random password — required to unlock the web dashboard & API)*
- `TOKEN_ENCRYPTION_KEY` = *(enter a random 32-character secret to encrypt stored OAuth tokens)*
- *(Optional recommended variable in Environment variables)*: `ENABLE_INTERNAL_CRON` = `false` *(since Step 4 uses Hostinger's reliable Cron Job)*

Click **Deploy**. Once green, visit your live domain and unlock with `STUDIO_API_SECRET` (or verify `GET https://vantalume.com/api/health` returns `ok: true`).

### Step 4 — Enable the 5-Minute Hostinger Queue & OAuth Cron Job
Because shared Web Hosting workers don't keep an infinite background daemon guarantees across idle sleeps, add one lightweight Hostinger Cron Job:
1. Open your Node.js website dashboard → **Advanced → Cron Jobs → Custom**.
2. Set schedule to **`*/5 * * * *`** (every 5 minutes).
3. Enter the command:
   ```bash
   curl -s "https://vantalume.com/api/cron/tick?key=YOUR_STUDIO_API_SECRET"
   ```
   *(Replace `vantalume.com` with `studio.vantalume.com` if deployed on a subdomain, and paste your actual `STUDIO_API_SECRET`.)*

Each cron tick checks overdue anti-burst rescheduling, processes up to 2 due posts cleanly inside Hostinger's 120s HTTP timeout, and proactively refreshes expiring OAuth tokens.

### Step 5 — Add Free Official OAuth & R2 Keys Anytime (No Extra Fees)
Open **Environment variables** in your Hostinger Node.js website dashboard when ready for live publishing:
1. **YouTube Data API v3 + Analytics API (all 12 channels):**
   - Google Cloud Authorized redirect URI: `https://vantalume.com/api/oauth/google/callback` *(or `https://studio.vantalume.com/api/oauth/google/callback`)*
   - Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, save (triggers quick redeploy), then click **Connect** in the **Channels & OAuth** tab.
2. **Cloudflare R2 Free Tier (Public Video URLs for IG / FB / Threads):**
   - Set `R2_ENDPOINT_URL`, `R2_BUCKET_NAME`, `R2_PUBLIC_BASE_URL=https://media.vantalume.com` (bind `media` `CNAME` in Hostinger DNS -> Cloudflare R2 Custom Domain), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.
3. **Meta Developer App (Instagram Reels, Facebook Reels, Threads & Polls):**
   - App Domain: `vantalume.com` (or `studio.vantalume.com`); add `META_APP_ID` and `META_APP_SECRET`.
4. **Bluesky (`@curio3dlab.bsky.social`):**
   - Set `BLUESKY_HANDLE` and `BLUESKY_APP_PASSWORD`.

Once verified in `DRY_RUN=true`, change `DRY_RUN=false` and **"Verify First 3 -> Auto-Schedule"** remains active per channel (`approval_mode: "ramp"`, `human_verify_first_n: 3`).

---

## Remote Video CLI -> Your Live Hostinger Server

Once your Hostinger site is up, Antigravity renders your upgraded MP4s remotely and submits them directly to your dashboard with:
```bash
STUDIO_API_SECRET="YOUR_STUDIO_API_SECRET" PYTHONPATH=studio \
  python3 -m curionila_engine.cli submit outputs/my-job --server https://vantalume.com
```
`curionila_engine` reads `STUDIO_API_SECRET` (or `--secret`) and authenticates automatically via the `x-studio-secret` header.

---

## Method 2 (Optional — If Upgrading to a VPS / Docker Later)

If you ever move to a Hostinger KVM VPS, Oracle Always Free ARM VM, Hetzner, or DigitalOcean:
1. Point `studio.vantalume.com` (`A` record) in **Hostinger hPanel → Domains → `vantalume.com` → DNS Management** to your server's IPv4.
2. Copy `.env.example` to `.env`, set `PUBLIC_BASE_URL=https://studio.vantalume.com`, and run:
   ```bash
   docker compose -f docker-compose.prod.yml up -d --build
   ```
Caddy (`Caddyfile`) automatically provisions Let's Encrypt HTTPS certificates and proxies uploads up to `1GB`.
