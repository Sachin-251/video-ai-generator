# VPS deployment guide

This document describes a minimal production layout on a Linux VPS (Ubuntu 22.04 LTS or newer). Adjust paths, domains, and secrets for your environment.

## Overview

You typically run three processes:

1. **API** — `node dist/server.js` (Fastify, validates env at startup).
2. **Worker** — `node dist/workers/worker.js` (BullMQ consumers; same `.env` as the API).
3. **PostgreSQL** and **Redis** — local packages or managed services.

Put **Nginx** (or Caddy) in front of the API for TLS termination, buffering, and stable client IPs (`X-Forwarded-For` / `X-Forwarded-Proto`). The app sets `trustProxy: true` so rate limiting and `APP_PUBLIC_URL` behavior work behind a proxy.

## Prerequisites

- Node.js **20+** (matches `package.json` engines).
- PostgreSQL **14+** and Redis **6+** reachable from the VPS.
- Domain DNS pointing at the VPS if you use HTTPS.
- A strong **`JWT_SECRET`** (32+ characters). **`ALLOW_LEGACY_USER_HEADER`** must stay **`false`** in production (enforced by env validation).

## 1. Create system user and app directory

```bash
sudo adduser --disabled-password --gecos "" videoapp
sudo mkdir -p /opt/video-ai-agent
sudo chown videoapp:videoapp /opt/video-ai-agent
```

Deploy code here (git clone, CI artifact, or rsync). Example:

```bash
sudo -u videoapp -H bash -lc 'cd /opt/video-ai-agent && git pull && npm ci && npm run build && npx prisma migrate deploy'
```

## 2. Environment file

Create `/opt/video-ai-agent/.env` owned by `videoapp` with mode `600`:

```bash
sudo install -o videoapp -g videoapp -m 600 /dev/null /opt/video-ai-agent/.env
sudo -u videoapp nano /opt/video-ai-agent/.env
```

Copy from `.env.example` and set at least:

| Variable | Notes |
|----------|--------|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Postgres connection string |
| `REDIS_HOST` / `REDIS_PORT` | Redis |
| `JWT_SECRET` | 32+ random characters |
| `ALLOW_LEGACY_USER_HEADER` | `false` |
| `APP_PUBLIC_URL` | Public API origin, e.g. `https://api.example.com` |
| Optional integrations | Gemini/OpenAI, R2, YouTube OAuth keys, etc. |
| `SENTRY_DSN` | Optional; enables error reporting |
| `LOG_LEVEL` | e.g. `info` or `warn` |

Run migrations whenever the schema changes:

```bash
sudo -u videoapp -H bash -lc 'cd /opt/video-ai-agent && npx prisma migrate deploy'
```

Seed is for development/demo only; avoid running `prisma db seed` against production unless you intend to wipe demo data.

## 3. systemd units

### API (`/etc/systemd/system/video-ai-api.service`)

```ini
[Unit]
Description=Video AI Agent API
After=network.target postgresql.service redis-server.service

[Service]
Type=simple
User=videoapp
Group=videoapp
WorkingDirectory=/opt/video-ai-agent
EnvironmentFile=/opt/video-ai-agent/.env
ExecStart=/usr/bin/node dist/server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

### Worker (`/etc/systemd/system/video-ai-worker.service`)

```ini
[Unit]
Description=Video AI Agent Worker
After=network.target redis-server.service postgresql.service

[Service]
Type=simple
User=videoapp
Group=videoapp
WorkingDirectory=/opt/video-ai-agent
EnvironmentFile=/opt/video-ai-agent/.env
ExecStart=/usr/bin/node dist/workers/worker.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now video-ai-api video-ai-worker
sudo systemctl status video-ai-api video-ai-worker
```

Logs:

```bash
journalctl -u video-ai-api -f
journalctl -u video-ai-worker -f
```

## 4. Nginx reverse proxy

Example server block (replace `api.example.com` and upstream port `3000`):

```nginx
upstream video_ai_api {
    server 127.0.0.1:3000;
    keepalive 32;
}

server {
    listen 443 ssl http2;
    server_name api.example.com;

    ssl_certificate     /etc/letsencrypt/live/api.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;

    client_max_body_size 25m;

    location / {
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_pass http://video_ai_api;
    }
}
```

Obtain certificates with [Certbot](https://certbot.eff.org/) or your host’s TLS workflow.

## 5. Security checklist

- Firewall: allow **22** (or your SSH port), **80**, **443** only; bind Postgres/Redis to private interfaces or use managed DBs.
- Rotate **`JWT_SECRET`** only with a coordinated logout / token invalidation strategy (clients must re-login).
- Keep **`AUTH_REGISTER_OPEN=false`** in production unless you explicitly want public sign-ups.
- Configure **Sentry** for 500-class errors (already wired in `src/app.ts`).
- Global rate limiting is enabled in `src/app.ts`; tune `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` via env.

## 6. Health checks

Use **`GET /health`** for load balancers and uptime monitors. This route is excluded from global rate limiting.

## 7. Updates

```bash
sudo systemctl stop video-ai-worker
sudo systemctl stop video-ai-api
sudo -u videoapp -H bash -lc 'cd /opt/video-ai-agent && git pull && npm ci && npm run build && npx prisma migrate deploy'
sudo systemctl start video-ai-api
sudo systemctl start video-ai-worker
```

Starting the API before the worker reduces the window where jobs enqueue without consumers.
