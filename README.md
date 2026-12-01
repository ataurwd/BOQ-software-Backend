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

1. Set the Vercel project **Root Directory** cleanly to this backend repository root (already configured via `vercel.json` + `api/index.ts`).
2. Add environment variables in Vercel Project Settings:
   - `NODE_ENV=production`
   - `MONGODB_URI`
   - `JWT_SECRET` (or `SESSION_SECRET`)
   - `FRONTEND_URL` (and optional `CORS_ORIGINS` comma-separated URLs)
3. **Latency Optimization (`<= 80ms` target):**
   - Set **Vercel Function Region** (*Project Settings -> Functions -> Function Region*) to match your **MongoDB Atlas cluster region** (e.g., `sin1` Singapore for `ap-southeast-1`, `bom1` Mumbai for `ap-south-1`, `iad1` US East for `us-east-1`). In-region warm invocations reuse the pooled MongoDB socket, stateless JWT verification (`<1ms`), and warm TTL metadata cache without cold handshakes.
   - Note: First cold-start invocations initialize TLS/SCRAM connections and naturally exceed 80ms; keep `Fluid Compute` enabled on Vercel to maximize warm container reuse.
