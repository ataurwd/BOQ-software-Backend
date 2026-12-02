# BOQ WIZ — Backend

Node.js, TypeScript, Express, and MongoDB (Mongoose) API server for **BOQ WIZ** (*Measure Smart. Estimate Accurately. Manage Profitably.*).

## Architecture

- **Runtime & Framework:** Node.js 24.x, TypeScript, Express (`/api` and `/api/v1`)
- **Database:** MongoDB via Mongoose (`Decimal.js` / BigInt precision, Zod validation, serverless global connection pool caching, compound indexes)
- **Auth & RBAC:** Standard HS256 **JWT** (`jsonwebtoken`), salted `scrypt` password hashing, Firebase Admin token verification, DB-backed 9 RBAC roles with warm TTL cache
- **Modular Structure:**
  - `api/index.ts` & `vercel.json` — Vercel serverless entrypoint & catch-all rewrite
  - `src/app.ts` & `src/server.ts` — Express app factory (`compression`, CORS, `Server-Timing`) & local runner
  - `src/config/env.ts` — Centralized typed environment configuration
  - `src/lib/cache.ts` — Bounded warm-isolate TTL cache with request coalescing
  - `src/modules/` — Domain routers & services (`auth`, `admin`, `crm`, `projects`, `boq`, `materials`, `quotations`, `procurement`, `accounting`)

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (`cp .env.example .env`):
   - `PORT=5000`
   - `MONGODB_URI` — MongoDB Atlas or local MongoDB connection URI
   - `JWT_SECRET` — JWT HS256 signing secret (min 32 chars recommended; `SESSION_SECRET` also accepted)
   - `FRONTEND_URL=http://localhost:5173`
3. Run development server:
   ```bash
   npm run dev
   ```
4. Type-check, build, and run unit tests:
   ```bash
   npm run lint
   npm run build
   npm test
   ```

## Deploying to Vercel

1. Import the `BOQ-software-Backend` repository into Vercel (keep **Root Directory** at the repository root — `vercel.json`, `api/index.ts`, `public/robots.txt`, and `.vercelignore` are pre-configured).
2. Add **Environment Variables** in **Vercel Project Settings → Environment Variables** (Production):
   - `NODE_ENV` = `production`
   - `MONGODB_URI` = Your MongoDB Atlas connection URI *(ensure MongoDB Atlas **Network Access** allows `0.0.0.0/0` for Vercel dynamic IPs)*
   - `JWT_SECRET` = Strong 64+ random hex string (generate via `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`)
   - `FRONTEND_URL` = Your deployed frontend URL (e.g. `https://your-frontend.vercel.app`, no trailing slash)
   - `APP_BASE_URL` = Same as `FRONTEND_URL`
   - `CORS_ORIGINS` = Exact comma-separated allowed frontend origins (e.g. `https://your-frontend.vercel.app`)
   - `COOKIE_SAME_SITE`:
     - Set `lax` if your frontend proxies `/api/*` via Vercel rewrites (recommended for first-party cookies)
     - Set `none` if your frontend calls the backend directly on a separate domain via `VITE_API_URL`
   - `ENABLE_DEMO_MODE` = `false`
   - Optional: `RESEND_API_KEY`, `EMAIL_FROM`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `FIREBASE_PROJECT_ID`, `GEMINI_API_KEY`
3. **Sync MongoDB indexes** once before production cutover (production runs with `autoIndex: false`):
   ```bash
   npm run db:sync-indexes
   ```
4. **Latency Optimization (`<= 80ms` target):**
   - Set **Vercel Function Region** (*Project Settings → Functions → Function Region*) to match your **MongoDB Atlas cluster region** (e.g., `sin1` Singapore for `ap-southeast-1`, `bom1` Mumbai for `ap-south-1`).
   - Keep **Fluid Compute** enabled on Vercel to maximize warm container reuse.
5. **Post-deploy verification:**
   - Open `https://<your-backend>.vercel.app/api/health` and confirm `{"status":"ok","database":"connected","timezone":"Asia/Dhaka","version":"2.0.0"}`.
