# Deploying CurioNila Studio on `vantalume.com` (Zero-Postiz Stack)

This codebase is pre-configured to run the custom Node.js 22 Postiz-replacement server and 12-channel dashboard at **`https://studio.vantalume.com`**, with public media served from **`https://media.vantalume.com`** (Cloudflare R2 free tier).

> **Important Note on Hostinger:** Registering `vantalume.com` on Hostinger gives you **DNS management** (and SSL via Caddy/Cloudflare/PaaS), while the persistent Node.js server + SQLite database runs in a container on a VPS, always-free cloud VM, or Node host.

---

## 1. Hostinger DNS Setup for `vantalume.com`

Open **Hostinger hPanel -> Domains -> `vantalume.com` -> DNS / Nameservers -> Manage DNS records**:

1. **`studio.vantalume.com` (Dashboard & OAuth Callbacks)**
   - **If using a VPS** (Hostinger KVM VPS, Oracle Cloud Always Free VM, Hetzner, DigitalOcean):
     - Type: `A` · Name: `studio` · Points to: `<YOUR_SERVER_PUBLIC_IPV4>` · TTL: `300` (or `14400`)
   - **If using Railway / Render / Fly.io or a Cloudflare Tunnel:**
     - Type: `CNAME` · Name: `studio` · Points to: `<YOUR_PAAS_OR_TUNNEL_HOSTNAME>`
2. **`media.vantalume.com` (Optional — Cloudflare R2 Public Media URL for IG / FB / Threads)**
   - In Cloudflare R2 -> bucket `curionila-media` -> **Settings -> Custom Domains -> Connect Domain** -> enter `media.vantalume.com`.
   - Copy the `CNAME` target Cloudflare shows into Hostinger DNS (Type: `CNAME`, Name: `media`).

---

## 2. Choose Your 24/7 Hosting Option

### Option A — Hostinger KVM VPS or any Ubuntu/Debian VPS (Automatic HTTPS with Caddy)
```bash
git clone https://github.com/deckersaidev-sys/video-automation.git
cd video-automation
cp .env.example .env
# Edit .env: set strong STUDIO_API_SECRET (32+ chars) and TOKEN_ENCRYPTION_KEY (32 chars)
# Verify STUDIO_DOMAIN=studio.vantalume.com and PUBLIC_BASE_URL=https://studio.vantalume.com

docker compose -f docker-compose.prod.yml up -d --build
```
Caddy (`caddy:2-alpine`) automatically provisions and renews Let's Encrypt HTTPS certificates for `https://studio.vantalume.com` and reverse-proxies requests up to `1GB` to the Node server.

### Option B — Free / Low-Cost Hosts (When You Only Have the Domain)
1. **Oracle Cloud Always Free ARM VM (`$0/mo`, 24 GB RAM):** Ubuntu VM + open ports `80`/`443` + run Option A above (`docker compose -f docker-compose.prod.yml up -d --build`).
2. **Cloudflare Tunnel (`$0/mo`):** Run the container locally or on any spare Linux box (`docker compose up -d`), point `cloudflared` to `http://localhost:4007`, and bind custom hostname `studio.vantalume.com`.
3. **Railway / Render / Fly.io:** Deploy directly from the root `Dockerfile`, attach a persistent volume to `/app/server/data`, add custom domain `studio.vantalume.com`, and point your Hostinger `CNAME` record to it.

---

## 3. Exact URLs to Paste into Free Official Developer Portals

Once **`https://studio.vantalume.com`** is live:

1. **Google Cloud Console (YouTube Data API v3 + YouTube Analytics API — all 12 channels):**
   - Authorized JavaScript origins: `https://studio.vantalume.com`
   - Authorized redirect URI: `https://studio.vantalume.com/api/oauth/google/callback`
2. **Meta Developer App (Instagram Reels, Facebook Reels, Threads & Native Threads Polls):**
   - App Domain: `studio.vantalume.com`
   - Public video fetch host (R2): `https://media.vantalume.com`
3. **Bluesky (`@curio3dlab.bsky.social`):**
   - Generate an App Password and set `BLUESKY_HANDLE` + `BLUESKY_APP_PASSWORD` in `.env` (no domain callback needed).

---

## 4. Production Security & Verify-First-3 Checklist

1. **Lock the public dashboard:** Always set a strong random `STUDIO_API_SECRET` and `TOKEN_ENCRYPTION_KEY` in `.env` before exposing `https://studio.vantalume.com` to the public internet. All `/api/*` routes (except `/api/health` and Google's `/api/oauth/google/callback`) require `x-studio-secret`, and opening the dashboard in a browser prompts for your unlock secret.
2. **Pass the secret from remote CLI submits:**
   ```bash
   STUDIO_API_SECRET="..." PYTHONPATH=studio python3 -m curionila_engine.cli submit outputs/my-job --server https://studio.vantalume.com
   ```
3. **Verify before auto-scheduling:** Start with `DRY_RUN=true`. Connect YouTube in **Channels & OAuth**, confirm `/api/health` returns `dry_run: true`, then set `DRY_RUN=false`. Each channel still enforces **"Verify First 3 -> Auto-Schedule"** (`approval_mode: "ramp"`, `human_verify_first_n: 3`) until 3 verified publishes complete cleanly.
