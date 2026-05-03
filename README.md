# Video AI Agent

Backend service that turns a **niche/topic** into **short-form vertical videos**: LLM-written scripts (with hook variants), Text-to-Speech narration, stock visuals from Pexels, FFmpeg rendering with burn-in captions, and optional **YouTube Shorts** upload via OAuth.

The stack is **Fastify** (REST API), **PostgreSQL** + **Prisma**, **Redis** + **BullMQ** (job queue), and a separate **worker** process that runs the video pipeline.

---

## Table of contents

1. [Architecture](#architecture)
2. [Local setup (step by step)](#local-setup-step-by-step)
3. [Production deployment](#production-deployment)
4. [External APIs and credentials](#external-apis-and-credentials)
5. [REST API reference](#rest-api-reference)
6. [End-to-end application flow](#end-to-end-application-flow)
7. [Where to change things later](#where-to-change-things-later)

---

## Architecture

| Piece | Role |
|-------|------|
| **`npm run dev` / `npm start`** | HTTP API (`src/server.ts` → `src/app.ts`). Validates environment at startup (Zod). |
| **`npm run worker:dev` / `npm run worker:start`** | BullMQ consumers (`src/workers/worker.ts`) — script, voice, asset fetch, render, publish. |
| **PostgreSQL** | Users, videos, jobs, logs, YouTube tokens (encrypted). |
| **Redis** | BullMQ queues + optional caches (scripts, TTS, assets). |
| **FFmpeg** | Bundled via `ffmpeg-static` / `ffprobe-static` for vertical MP4 assembly. |

Typical production layout: **API + worker** share the same `.env`; Postgres and Redis are local or managed. See [DEPLOYMENT.md](./DEPLOYMENT.md) for systemd + Nginx.

---

## Local setup (step by step)

### 1. Prerequisites

- **Node.js 20+** (see `package.json` `engines`).
- **npm** (or compatible package manager).
- **Docker Desktop** (or Docker Engine) — recommended for Postgres + Redis only.

Optional but useful:

- **Google Cloud** project if you use **Cloud Text-to-Speech** (service account JSON).
- API keys for **Gemini** and/or **OpenAI**, **Pexels**, and (optional) **YouTube OAuth** credentials.

### 2. Clone and install dependencies

```bash
git clone <your-repo-url> video-ai-agent
cd video-ai-agent
npm ci
```

### 3. Start Postgres and Redis

From the repo root:

```bash
docker compose up -d
```

This uses [docker-compose.yml](./docker-compose.yml): Postgres `app/app/app` on port **5432**, Redis on **6379**.

### 4. Configure environment

```bash
copy .env.example .env   # Windows
# cp .env.example .env   # macOS / Linux
```

Edit `.env` at minimum:

| Variable | Purpose |
|----------|---------|
| `DATABASE_URL` | e.g. `postgresql://app:app@localhost:5432/app` (matches compose defaults). |
| `REDIS_HOST` / `REDIS_PORT` | Usually `localhost` / `6379`. |
| `JWT_SECRET` | **≥32 characters** if `ALLOW_LEGACY_USER_HEADER=false` (default). |

Add integration keys as needed (see [External APIs](#external-apis-and-credentials)).

### 5. Database schema

```bash
npx prisma migrate dev
```

For production-like deploys without prompts:

```bash
npx prisma migrate deploy
```

### 6. (Optional) Seed demo data

```bash
npm run prisma:seed
```

Creates sample users/videos/jobs. Demo passwords are documented in `prisma/seed.ts` (default includes **`changeme`** for seeded accounts).

### 7. Build

```bash
npm run build
```

Runs `prisma generate` and TypeScript compile to `dist/`.

### 8. Run API and worker

Two terminals:

```bash
npm run dev          # API — http://localhost:3000 (default)
npm run worker:dev   # BullMQ worker
```

Production-style:

```bash
npm start
npm run worker:start
```

### 9. Smoke check

```bash
curl http://localhost:3000/health
```

Expect JSON with `"status":"ok"`.

### 10. Common pitfalls

- **Worker not running**: jobs stay queued in Redis; pipeline never progresses.
- **`JWT_SECRET` too short** (with legacy header off): process exits on startup with env validation error.
- **Missing LLM key**: script generation fails unless `GEMINI_API_KEY` and/or `OPENAI_API_KEY` is set.
- **Missing `PEXELS_API_KEY`**: asset-fetch step fails (stock media).
- **Google TTS**: requires `GOOGLE_CLOUD_CREDENTIALS_JSON` or Application Default Credentials; see env example comments.
- **Hindi / Hinglish captions**: set **`CAPTION_FONT_PATH_DEVANAGARI`** to a Devanagari-capable font so FFmpeg `drawtext` does not show tofu boxes.

---

## Production deployment

Follow **[DEPLOYMENT.md](./DEPLOYMENT.md)** for:

- systemd units (API + worker)
- Nginx TLS reverse proxy
- `prisma migrate deploy`
- security checklist (JWT, rate limits, Sentry)

---

## External APIs and credentials

Pricing below is **approximate** and changes often — confirm on each vendor’s pricing page before budgeting.

### Required for a full pipeline (generate → watchable MP4)

| Service | Used for | How to obtain | Approx. pricing (indicative) |
|--------|-----------|----------------|-------------------------------|
| **Google Gemini API** | Script generation (preferred if key set); asset query refinement | [Google AI Studio](https://aistudio.google.com/apikey) → create API key | Often generous **free tier** for development; paid usage typically **low per 1M tokens** for Flash-class models. Check [Google AI pricing](https://ai.google.dev/pricing). |
| **OpenAI API** | Script generation fallback if Gemini fails (or primary if only OpenAI configured) | [platform.openai.com](https://platform.openai.com/) → API keys | **~$0.15 / 1M input** and **~$0.60 / 1M output** ballpark for **gpt-4o-mini**-class models (verify current rates). |
| **Pexels API** | Stock video/photos per scene | [pexels.com/api](https://www.pexels.com/api/) → free API key | **Free** with [license terms](https://www.pexels.com/license/) (attribution appreciated). |
| **Google Cloud Text-to-Speech** | MP3 narration (`hi-IN` / `en-IN` Neural2 by language) | [Google Cloud Console](https://console.cloud.google.com/) → enable **Cloud Text-to-Speech API** → create **service account** → JSON key → set `GOOGLE_CLOUD_CREDENTIALS_JSON` | Roughly **tens of USD per 1M characters** for Neural2-tier voices (see [Cloud TTS pricing](https://cloud.google.com/text-to-speech/pricing)); short scripts = low cost per video. |

**Minimum viable:** set at least **one** of `GEMINI_API_KEY` or `OPENAI_API_KEY`, plus **`PEXELS_API_KEY`**, plus **Google TTS** credentials.

### Strongly recommended for production / uploads

| Service | Used for | How to obtain | Approx. pricing |
|--------|-----------|----------------|-----------------|
| **Cloudflare R2** (S3-compatible) | Optional durable storage for rendered files / CDN URLs (`R2_*` env vars) | [Cloudflare Dashboard](https://dash.cloudflare.com/) → R2 | Storage + **egress often cheaper than major clouds**; see [R2 pricing](https://developers.cloudflare.com/r2/pricing/). |
| **YouTube Data API v3 + OAuth** | Upload Shorts after render | [Google Cloud Console](https://console.cloud.google.com/) → OAuth client (Web/Desktop) → enable **YouTube Data API v3** → redirect URI matches `YOUTUBE_OAUTH_REDIRECT_URI` | Default **free quota** (units/day); uploads consume quota — see [YouTube Data API quota](https://developers.google.com/youtube/v3/getting-started#quota). |

### Operations / quality

| Service | Used for | How to obtain | Approx. pricing |
|--------|-----------|----------------|-----------------|
| **Sentry** | Error monitoring (`SENTRY_DSN`) | [sentry.io](https://sentry.io/) | **Free tier** for small volume; paid plans scale with events. |

### Not a cloud “API”, but required on disk

| Component | Notes |
|-----------|--------|
| **Fonts** | `CAPTION_FONT_PATH` (Latin / English UI paths); `CAPTION_FONT_PATH_DEVANAGARI` for Hindi/Hinglish glyphs in burn-in captions. |

---

## REST API reference

Base URL: `http://localhost:3000` locally (or your deployed origin).

Unless noted, protected routes expect:

```http
Authorization: Bearer <accessToken>
```

### Health

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/health` | No | Liveness/readiness. |

### Authentication

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/auth/register` | No | Create user — **disabled** unless `AUTH_REGISTER_OPEN=true`. |
| POST | `/auth/login` | No | Returns JWT (`accessToken`). Stricter rate limit than global API. |

### Generation & scheduling

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/generate` | JWT | Body: `{ "niche": string, "language"?: "hi" \| "hinglish" \| "en" }`. Creates **5** pipeline videos per request (batch constant in code). Subject to `MAX_VIDEOS_PER_USER_PER_DAY` if set. |
| POST | `/schedule` | JWT | Body: `{ "videoId", "publishAt" }` ISO datetime. Validates scheduler slots (`SCHEDULER_TIMEZONE`, fixed hours 9/12/15/18/21). |

### Videos

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/videos` | JWT | Paginated list (`limit`, `offset`). |
| GET | `/videos/:id` | JWT | Video detail + jobs. |
| GET | `/videos/:id/export` | JWT | Instagram-oriented export (caption + signed download URL). Requires `VIDEO_EXPORT_SIGNING_SECRET` (16+ chars). |
| GET | `/videos/:id/download` | **Signed token** (`?token=`) | Streams MP4; **no JWT**. Token from export payload. |

### YouTube integration

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/integrations/youtube/auth-url` | JWT | OAuth URL for linking channel. |
| GET | `/integrations/youtube/oauth2/callback` | No | Google redirect; exchanges code, stores encrypted refresh token. |

---

## End-to-end application flow

### Roles

- **Operator / creator**: calls HTTP API with JWT (after login or seed user).
- **System**: API persists rows and enqueues work; **worker** drains queues.

### Typical creator journey

1. **Obtain credentials**  
   Configure `.env` with DB, Redis, JWT secret, LLM, Pexels, TTS (and optionally YouTube, R2, Sentry).

2. **Run infrastructure**  
   Postgres + Redis up; **API + worker** running.

3. **Authenticate**  
   `POST /auth/login` with email/password → receive **`accessToken`**.

4. **Link YouTube (optional)**  
   `GET /integrations/youtube/auth-url` → open URL as logged-in Google user → complete OAuth → callback stores tokens.

5. **Generate videos**  
   `POST /generate` with `niche` and optional `language` (`hi` | `hinglish` | `en`).  
   Response lists **5** new `video` IDs (each runs its own pipeline).

6. **Pipeline (automatic, worker)**  
   For each video, roughly:

   | Step | What happens |
   |------|----------------|
   | **Script** | LLM outputs hooks (ranked) + full script + scene beats; stored on `Video.script` and job logs. Language affects prompt + Redis cache key. |
   | **Voice** | Google TTS → MP3 path in job logs; locale from language (`hi`/`hinglish` → `hi-IN`, `en` → `en-IN`). |
   | **Asset fetch** | Gemini (optional) turns each scene into English Pexels query → video or image URL per scene. |
   | **Render** | FFmpeg: Ken Burns-style vertical 1080×1920 segments + caption text files + mux narration. Font picks Devanagari path when needed. |
   | **Publish** | If YouTube linked and OAuth configured, uploads Short; otherwise logs skip. Deferred if `publishAt` is far enough in the future. |

7. **Poll status**  
   `GET /videos` / `GET /videos/:id` until `status` and jobs show completion.

8. **Schedule wall-clock publish (optional)**  
   `POST /schedule` sets `publishAt` on an eligible slot; delayed BullMQ job triggers publish later.

9. **Instagram / manual Reels (optional)**  
   `GET /videos/:id/export` → HTML or JSON with caption + **time-limited** MP4 download link (`GET /videos/:id/download?token=...`).

### Flow diagram (high level)

```mermaid
sequenceDiagram
  participant Client
  participant API
  participant DB
  participant Redis
  participant Worker
  participant LLM
  participant TTS
  participant Pexels

  Client->>API: POST /auth/login
  API->>DB: verify user
  API-->>Client: JWT

  Client->>API: POST /generate (JWT)
  API->>DB: create Video + Jobs
  API->>Redis: enqueue pipeline
  API-->>Client: video IDs

  Worker->>Redis: claim jobs
  Worker->>LLM: script + hooks
  Worker->>DB: save script
  Worker->>TTS: synthesize MP3
  Worker->>Pexels: stock assets
  Worker->>Worker: FFmpeg render
  Worker->>DB: videoUrl, statuses
```

---

## Where to change things later

Use this as a map when extending the product.

### Configuration and environment

| File | Why touch it |
|------|----------------|
| [.env.example](./.env.example) | Document new secrets or tunables for teammates. |
| [src/config/env-schema.ts](./src/config/env-schema.ts) | Add/validate environment variables (Zod). |
| [src/config/env.ts](./src/config/env.ts) | Loads dotenv + parsed `env` object. |
| [src/config/constants.ts](./src/config/constants.ts) | Small shared constants (e.g. health path). |

### Data model

| File | Why touch it |
|------|----------------|
| [prisma/schema.prisma](./prisma/schema.prisma) | Tables, enums (`VideoLanguage`, `JobType`, …). |
| [prisma/migrations/](./prisma/migrations/) | Versioned SQL migrations — **never edit applied migrations**; add new folders instead. |
| [prisma/seed.ts](./prisma/seed.ts) | Local/demo data. |

### HTTP surface

| File | Why touch it |
|------|----------------|
| [src/modules/index.ts](./src/modules/index.ts) | Route registration and auth wrappers (`preValidation: authenticate`). |
| [src/modules/auth/auth.routes.ts](./src/modules/auth/auth.routes.ts) | Login/register behaviour. |
| [src/modules/generate/generate.routes.ts](./src/modules/generate/generate.routes.ts) | Batch generation + `language` body. |
| [src/modules/schedule/schedule.routes.ts](./src/modules/schedule/schedule.routes.ts) | Publish scheduling API. |
| [src/modules/videos/video.routes.ts](./src/modules/videos/video.routes.ts) | List/detail/export/download. |
| [src/modules/youtube/youtube.routes.ts](./src/modules/youtube/youtube.routes.ts) | OAuth entry + callback. |
| [src/app.ts](./src/app.ts) | Fastify plugins: JWT, rate limit, Winston logging, error handler → Sentry. |

### Core domain logic

| File / directory | Why touch it |
|------------------|----------------|
| [src/services/script-generation.service.ts](./src/services/script-generation.service.ts) | Prompts, hook ranking, Redis script cache. |
| [src/services/tts.service.ts](./src/services/tts.service.ts) | Voice locale mapping, MP3 cache. |
| [src/services/asset-fetch.service.ts](./src/services/asset-fetch.service.ts) | Gemini → Pexels pipeline. |
| [src/services/video-render.service.ts](./src/services/video-render.service.ts) | FFmpeg filters, fonts, vertical output. |
| [src/services/caption-generator.service.ts](./src/services/caption-generator.service.ts) | SRT/cue timing from scenes + audio length. |
| [src/services/video-pipeline.service.ts](./src/services/video-pipeline.service.ts) | Creating videos + initial enqueue. |
| [src/services/publish.service.ts](./src/services/publish.service.ts) | YouTube upload step. |
| [src/services/youtube-oauth.service.ts](./src/services/youtube-oauth.service.ts) | OAuth URL + token encryption. |
| [src/services/limits.service.ts](./src/services/limits.service.ts) | Per-user daily generation caps. |
| [src/services/scheduler.service.ts](./src/services/scheduler.service.ts) | Slot rules + delayed publish jobs. |

### Background processing

| File | Why touch it |
|------|----------------|
| [src/workers/worker.ts](./src/workers/worker.ts) | Worker boot, Redis connection, concurrency. |
| [src/workers/video-job.processor.ts](./src/workers/video-job.processor.ts) | Dispatches job name → handler. |
| [src/workers/steps/*.ts](./src/workers/steps/) | One file per pipeline stage (script, voice, asset_fetch, render, publishing). |
| [src/queues/job-names.ts](./src/queues/job-names.ts) | BullMQ job name constants. |
| [src/queues/video.payload.ts](./src/queues/video.payload.ts) | Job payload shape + `resolvePipelineLanguage`. |

### Auth / observability

| File | Why touch it |
|------|----------------|
| [src/auth/authenticate.ts](./src/auth/authenticate.ts) | JWT vs legacy header. |
| [src/types/fastify.d.ts](./src/types/fastify.d.ts) | Fastify `authenticate` + `user` typings. |
| [src/logging/logger.ts](./src/logging/logger.ts), [src/logging/fastify-winston.ts](./src/logging/fastify-winston.ts) | Winston setup. |
| [src/observability/sentry.ts](./src/observability/sentry.ts) | Sentry init/flushing. |

### Ops

| File | Why touch it |
|------|----------------|
| [docker-compose.yml](./docker-compose.yml) | Local Postgres/Redis versions and ports. |
| [DEPLOYMENT.md](./DEPLOYMENT.md) | Production systemd/Nginx checklist. |
| [package.json](./package.json) | Scripts (`build`, `start`, `worker:start`, Prisma). |

---

## License / compliance notes

- **Pexels**: respect their [license](https://www.pexels.com/license/).
- **YouTube**: uploads must comply with [YouTube Terms](https://www.youtube.com/static?template=terms) and API policies.
- **Instagram**: this repo supports **manual** Reels workflow via export links, not Meta Graph upload for Reels in all cases — see export route descriptions.

---

## Further reading

- [DEPLOYMENT.md](./DEPLOYMENT.md) — VPS/systemd/Nginx.
- [.env.example](./.env.example) — exhaustive env listing with comments.
