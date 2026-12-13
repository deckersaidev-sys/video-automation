# CurioNila Remote Video Studio & 12-Channel Publisher

A complete, **zero-paid-AI-API** replacement for local Codex/Postiz workflows combining:
- **Upgraded Remote Python Studio Engine** (`studio/`): OpenCV camera rig + 2.5D depth parallax + whip-pan/light-leak transitions + color LUTs, PyCairo 0–2s Hook Catch templates & animated comparison charts, HarfBuzz multi-script kinetic captions (Latin, Hindi Devanagari, Malayalam), SciPy procedural SFX + sidechain-ducked music beds (`-14 LUFS`), automated 9:16 + 16:9 Long-Form rendering, 4-card Community Poll Packs, and strict automated QA gates.
- **Persistent Node.js 22 Postiz-Replacement & Growth Server** (`server/`): Built-in `node:sqlite`, transactional `SlotGuard` with audience-matched UTC clocks across all 12 channels, **"Verify First N -> Auto-Schedule"** approval ramp, anti-burst overdue catch-up, proactive OAuth expiry alerts, A/B experiment engine, YouTube Studio Collaboration triggers, Comment Inbox topic mining, TikTok manual 1/day drawer, and an editorial 6-tab web UI (`server/public/`).
- **Reusable Antigravity Skills** (`skills/`): `curionila-video-studio` and `curionila-social-media-manager` for daily trend research and automated `/schedule` execution.

---

## Quick Start (Local or Remote Linux)

### 1. Run the Python Studio CLI
```bash
PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli --help

# Render, generate cover (+ 0.7s hook bake if enabled), run QA, and submit to server:
PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli render outputs/my-job
PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli cover outputs/my-job --hook "WAIT FOR IT|LOOK CLOSELY" --bake-hook-secs 0.7
PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli qa outputs/my-job
PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli submit outputs/my-job --server http://127.0.0.1:4007
```

### 2. Run the Node.js Studio Server
```bash
cd server
npm run build
DRY_RUN=true node dist/index.js
# Open http://localhost:4007
```

### 3. Deploy to `https://studio.vantalume.com` (or Any Persistent Node Host)
This repo includes [DEPLOY_VANTALUME.md](./DEPLOY_VANTALUME.md), [Caddyfile](./Caddyfile), and [docker-compose.prod.yml](./docker-compose.prod.yml) pre-configured for **`https://studio.vantalume.com`** (automatic Let's Encrypt HTTPS) and **`https://media.vantalume.com`** (Cloudflare R2 public media):
1. Copy `.env.example` to `.env`, set strong `STUDIO_API_SECRET` and `TOKEN_ENCRYPTION_KEY`, and verify `PUBLIC_BASE_URL=https://studio.vantalume.com`.
2. Deploy with `docker compose -f docker-compose.prod.yml up -d --build` on any VPS (Hostinger KVM, $0 Oracle Always Free VM, Hetzner) — or deploy the root `Dockerfile` on **Railway**, **Render**, or **Fly.io** and point your `vantalume.com` DNS record in Hostinger.
3. **Cloudflare R2** (free tier): add your `curionila-media` bucket keys (`R2_PUBLIC_BASE_URL=https://media.vantalume.com`) so Instagram/Facebook/Threads can fetch public HTTPS MP4 URLs.
4. **Free Official OAuth Credentials**:
   - **YouTube (all 12 channels):** Create a free Google Cloud project, enable **YouTube Data API v3** & **YouTube Analytics API**, add `https://studio.vantalume.com/api/oauth/google/callback` (`${PUBLIC_BASE_URL}/api/oauth/google/callback`) as redirect URI, set `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET`, and click **Connect** in the Channels tab.
   - **Instagram, Facebook & Threads (own accounts):** Create a free Meta Business App in Standard Access (Development Mode — add `@curio_nila` as Tester), add tokens under Channels & OAuth.
   - **Bluesky:** Generate a free App Password for `@curio3dlab.bsky.social` and set `BLUESKY_HANDLE` + `BLUESKY_APP_PASSWORD`.
   - **TikTok:** Because unaudited TikTok developer apps are restricted to private/sandbox caps, TikTok items land in the **Polls & TikTok Drawer** tab paced at `1/day` with 1-click MP4 download & caption copy.
5. Start with `DRY_RUN=true` and `approval_mode: "ramp"` (`human_verify_first_n: 3`). Once 3 uploads per channel verify cleanly, switch `DRY_RUN=false` and subsequent QA-passed jobs will auto-schedule cleanly!

## Using `/schedule` in Antigravity
Once live, use Antigravity's `/schedule` command with prompts such as:
- *"Run `curionila-social-media-manager`: research today's trends for CurioNila Main + Pets, add top 2 verified topics to the queue, and generate the weekly Community Poll Pack."*
- *"Run `curionila-video-studio`: produce the next 'todo' Short from playbook-sprint for CurioNila Pets, run QA, inspect sheets, and submit to our Node studio server."*
