# VC Connect — Production Deployment & Cloudflare Go-Live Guide

## Active Live Production Setup (100% Cloudflare — `https://velourcareortho.online`)
VC Connect runs natively inside a single Cloudflare account using:
- **Cloudflare Workers Static Assets (`./public`):** Serves edge CDN bundles (`/assets/*`, SPA HTML, legal pages) with CSP/HSTS headers, while `run_worker_first: true` protects `/uploads/*` and `/simulation*`.
- **Cloudflare R2 Object Storage (`vc-connect-uploads`, binding `UPLOADS_BUCKET`):** Stores all clinical `.stl`, `.ply`, `.obj`, `.o3c`, `.zip`, `.pdf`, and photo uploads under `uploads/<filename>` plus AES-256-GCM encrypted backups under `backups/<filename>`, streamed privately after session/BOLA authorization (`X-VC-Serve-R2`).
- **Cloudflare D1 Managed SQL Database (`vc-connect-db`, binding `D1_DB`, ID `5a29705c-1e69-4144-bf03-926c43c1d001`) + Durable Objects SQLite (`VcConnectDurableObject`):** Express 5 runs ACID transactions locally in `ctx.storage.sql` and asynchronously replicates committed relational writes to managed Cloudflare D1 (inspectable directly in the Cloudflare Dashboard with Time Travel PITR).
- **Custom Domains:** `velourcareortho.online` (canonical) and `www.velourcareortho.online` (`301` redirect to root).

### Redeploying Live Updates to Cloudflare
```powershell
npx wrangler deploy
```
Secrets (`SEED_DEFAULT_PASSWORD`, `BACKUP_ENCRYPTION_KEY`) live encrypted in Cloudflare Workers (`npx wrangler secret put <KEY>`) and are never committed to Git.

---

## Alternative Self-Hosted / Container Architecture (Railway, Render, Docker)
Because local Node mode (`node server.js`) persists clinical state in `node:sqlite`, uploaded scans in `uploads/`, and encrypted backups in `backups/`, you can also run VC Connect in any Docker/Node 22 container behind Cloudflare:

1. **Cloudflare Edge (Front Door):** Wholesale domain registration via Cloudflare Registrar, DNSSEC, **Full (Strict)** TLS, DDoS/WAF protection, HTTP/3, and Edge CDN caching for `/assets/*` (while bypassing `/api/*` and `/uploads/*`).
2. **Persistent Node 22 Container (Origin):** Either **Option A (Managed PaaS — Railway or Render)** auto-deploying from `github.com/zuzzuuzz/vc-connect` with a `/data` volume, or **Option B (Your Own VPS)** running `Dockerfile` + `cloudflared` Zero-Trust Tunnel with zero open inbound firewall ports.

---

## Phase 1: Purchase & Prepare Your Domain on Cloudflare
1. Sign in to **Cloudflare Dashboard** -> **Domain Registration** -> **Register Domain** (wholesale at-cost pricing with free WHOIS privacy & DNSSEC).
2. Enable **SSL/TLS -> Overview -> Full (Strict)** and **SSL/TLS -> Edge Certificates -> Always Use HTTPS = On**.
3. Under **Caching -> Cache Rules**, create a bypass rule so medical APIs and authenticated downloads are never cached at Cloudflare edge:
   - Expression: `(starts_with(http.request.uri.path, "/api/")) or (starts_with(http.request.uri.path, "/uploads/")) or (starts_with(http.request.uri.path, "/sanctum/")) or (starts_with(http.request.uri.path, "/simulation"))`
   - Cache eligibility: **Bypass cache**
4. Keep Cloudflare's default **100 MB** upload body limit (matches the portal's `50 MB` per-file Multer limit).

---

## Phase 2A (Fastest): Deploy on Railway or Render + Connect Cloudflare Domain
### Option 1 — Railway (Auto-detects `Dockerfile` & `railway.json`)
1. Open **Railway** -> **New Project -> Deploy from GitHub repo** -> select **`zuzzuuzz/vc-connect`**.
2. Add a **Persistent Volume** mounted at **`/data`**.
3. Set Environment Variables (from `.env.production.example`):
   - `NODE_ENV=production`
   - `DATA_DIR=/data`
   - `TRUST_CLOUDFLARE=true`
   - `PUBLIC_HOST=portal.yourdomain.com` (use your purchased domain, or leave unset temporarily while testing the `*.up.railway.app` URL)
   - `ALLOWED_ORIGINS=https://portal.yourdomain.com`
   - `SEED_DEFAULT_PASSWORD=<your-strong-initial-password>` (required on first boot!)
   - `BACKUP_ENCRYPTION_KEY=<your-random-32+char-secret>`
4. Copy Railway's generated target hostname, then in **Cloudflare DNS** add a **Proxied (`Orange Cloud`) `CNAME`** record pointing `portal` (or `@`) to that hostname and attach the custom domain inside Railway **Settings -> Networking**.

### Option 2 — Render (Blueprint `render.yaml`)
1. Open **Render -> New -> Blueprint** and connect **`zuzzuuzz/vc-connect`**.
2. Review `render.yaml` (creates the Docker service with a 10 GB persistent disk at `/data`, health check `/api/health`, and auto-generated `SEED_DEFAULT_PASSWORD` & `BACKUP_ENCRYPTION_KEY`).
3. Set `PUBLIC_HOST` and `ALLOWED_ORIGINS` to your domain, then add a **Proxied `CNAME`** in **Cloudflare DNS** to Render's hostname.

---

## Phase 2B (Maximum Privacy / Zero Open Ports): Any VPS + Cloudflare Tunnel
1. Provision an Ubuntu/Debian VM with Docker + Docker Compose.
2. Clone the repository and configure secrets:
   ```bash
   git clone https://github.com/zuzzuuzz/vc-connect.git
   cd vc-connect
   cp .env.production.example .env
   nano .env   # Set PUBLIC_HOST, SEED_DEFAULT_PASSWORD, BACKUP_ENCRYPTION_KEY, CLOUDFLARE_TUNNEL_TOKEN
   ```
3. In **Cloudflare Zero Trust -> Networks -> Tunnels -> Create a tunnel (Cloudflared)**, copy the tunnel token into `.env` (`CLOUDFLARE_TUNNEL_TOKEN`) and configure the tunnel's **Public Hostname** (`portal.yourdomain.com`) -> **`HTTP://vc-connect:8000`**.
4. Start both containers:
   ```bash
   docker compose --profile tunnel up -d --build
   ```
   *(Because `vc-connect` binds only to `127.0.0.1:8000`, your server has zero public HTTP/HTTPS ports exposed; all traffic flows through Cloudflare Zero Trust.)*

---

## Phase 3: Mandatory First-Boot Go-Live Checklist
1. Verify `https://portal.yourdomain.com/api/health` returns `{"status":"healthy",...}` (`200 OK`).
2. Sign in as `admin` using your `SEED_DEFAULT_PASSWORD`, then open **`/users`** and **`/profile`** to set unique individual passwords and disable or remove any unused demo accounts (`new_user`, etc.).
3. Under **`/admin`** / Settings & Bank Accounts, verify clinic prefixes, currencies, and live bank account / Stripe credentials before onboarding real clinics.
4. Test an encrypted backup (`POST /api/admin/backups/create` from Super Admin session) and confirm `/data/backups/*.json` is created with `"encrypted": true`.
