# BOQ WIZ — Backend

Node.js, TypeScript, Express, and MongoDB (Mongoose) API server for **BOQ WIZ** (*Measure Smart. Estimate Accurately. Manage Profitably.*).

## Tech Stack

- **Runtime & Framework:** Node.js, TypeScript, Express (`/api` and `/api/v1`)
- **Database:** MongoDB via Mongoose (`Decimal.js` precision, Zod validation)
- **Auth & RBAC:** Session tokens (`HMAC-SHA256`), Firebase Admin token verification, 9 RBAC roles

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables (`cp .env.example .env`):
   - `PORT=5000`
   - `MONGODB_URI` — MongoDB Atlas or local MongoDB connection URI
   - `SESSION_SECRET` — Signing secret (min 16 chars)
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
