# FinCore — Digital Wallet, Double-Entry Ledger & Payment Processing Platform

> **Educational Simulation Notice**: FinCore is a simulated FinTech & Digital Banking platform built for **Project 02**. No real funds, banking credentials, or PII are processed. All balances, transfers, payments, and risk scores use synthetic sandbox data.

## Live Demo & Public Links

- **Live Web Application:** [https://fincore-alpha.vercel.app](https://fincore-alpha.vercel.app)
- **Alternate Alias:** [https://fincore-suhana21.vercel.app](https://fincore-suhana21.vercel.app)
- **Live OpenAPI 3.1 Spec:** [https://fincore-alpha.vercel.app/api/v1/openapi.json](https://fincore-alpha.vercel.app/api/v1/openapi.json)
- **GitHub Repository:** [https://github.com/suhana2312/fincore](https://github.com/suhana2312/fincore)

> Use any of the **One-Click Demo Role** buttons on the sign-in page (`Customer (Alice)`, `Merchant (Bob)`, `Support Agent`, `Ops Analyst`, `Finance Admin`, or `Platform Admin`). Use simulated OTP **`123456`** for MFA step-up actions.

## Quick Start (Local Zero-Dependency Mode)

```bash
# 1. Install workspace dependencies
npm install

# 2. Build shared contracts, API & web
npm run build

# 3. Run automated verification suites
npm run test:api        # Vitest + Supertest (auth, RBAC, ledger, concurrency, webhooks, incidents, AI)
npm run test:web        # Web money & rounding utilities
npm run test:eval       # Deterministic 14-case AI evaluation harness
python -m unittest discover -s services/analytics/tests -v

# 4. Optional drills & contract exports
npm run openapi:export
npm --workspace @fincore/api run backup:drill

# 5. Start services (separate terminals)
npm run dev:api         # Express API on http://localhost:4000 (API docs: /api/docs)
npm run dev:web         # Next.js UI on http://localhost:3000
python -m uvicorn app.main:app --app-dir services/analytics --port 8001
```

## Full Docker Compose Stack (PostgreSQL 16 + pgvector + Redis + Nginx TLS)
```bash
cp .env.example .env
docker compose up --build
```
PostgreSQL, Redis, and the Python Analytics service run on an `internal: true` private Docker network unreachable from the host public interface.

## Seeded Synthetic Demo Accounts
| Role | Email | Password | Simulated MFA OTP |
|---|---|---|---|
| Customer | `alice@fincore.sim` | `FinCore!User2026` | `123456` |
| Customer / Merchant | `bob@fincore.sim` | `FinCore!User2026` | `123456` |
| Support Agent | `support@fincore.sim` | `FinCore!Ops2026` | `123456` |
| Operations Analyst | `analyst@fincore.sim` | `FinCore!Ops2026` | `123456` |
| Finance Admin | `finance@fincore.sim` | `FinCore!Admin2026` | `123456` |
| Platform Admin | `admin@fincore.sim` | `FinCore!Admin2026` | `123456` |

## Known Limitations & Mocked Integrations
- Payment provider (`sandbox_mock`), Email/SMS notifications (`sandbox_notifications` table), and local MFA OTP (`123456`) are intentionally simulated for safe educational assessment.
- Default AI mode (`AI_PROVIDER=mock`) uses deterministic hash embeddings (`fincore-hash-embed-v1`) and grounded extractive synthesis for reproducible CI testing. Set `AI_PROVIDER=openai_compatible`, `LLM_BASE_URL`, and `LLM_API_KEY` server-side to connect a live hosted/local model.
- See [docs/assessment-matrix.md](docs/assessment-matrix.md) and [docs/architecture.md](docs/architecture.md) for full documentation.
