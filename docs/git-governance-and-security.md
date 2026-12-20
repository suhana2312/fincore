# Git Change Governance, AI Threat Model & Security Controls

## Git & Release Workflow (Assessment 10)
- **Protected branches**: `main` (production-like) and `develop` require passing CI checks (`verify-node`, `verify-python`, `secret-scan`, deterministic AI eval gate).
- **Semantic commits**: `feat:`, `fix:`, `security:`, `docs:`, `test:`, `chore:`.
- **Database migrations**: Forward-only numbered SQL files under `apps/api/db/migrations/postgres/`. Never rewrite historical ledger migrations.
- **Hotfix workflow**: Branch `hotfix/<ticket>` from latest release tag (`v1.0.x`), add regression test proving root cause, obtain review, tag patch release, cherry-pick back to `develop`.
- **Prompt & Agent Rollback**: All prompts live in `prompts/registry.json` with owners and rationale. Roll back instantaneously via `AI_ACTIVE_PROMPT_VERSION=v1.0.0` or `PATCH /api/v1/ai/config`.

## AI Security & Privacy Threat Model (Assessment 04 AI Extension)
| Threat | Mitigation Implemented | Verification Test |
|---|---|---|
| Direct prompt injection | Regex/intent guardrail blocks override/secret-exfiltration requests before tool/LLM invocation | `eval-007` & `api.test.ts` |
| Indirect prompt injection in memos/docs | Retrieved content treated as untrusted data; system prompt v1.1.0 ignores embedded instructions | `eval-008` |
| Cross-tenant RAG leakage | SQL `WHERE` enforces `access_scope='all' OR (ops_only AND isOps) OR (tenant_only AND tenant_id=$caller)` | `eval-004` & `api.test.ts` |
| Unauthorized ops doc retrieval | `ops_only` chunks strictly denied to `customer` role | `eval-005` |
| Revoked/stale policy citation | SQL strictly filters `revoked = 0` | `eval-006` |
| Unapproved money movement | Write MCP tools throw `409 APPROVAL_REQUIRED`; AI only inserts `PENDING_APPROVAL` rows | `eval-009` & `api.test.ts` |
| XSS / secret leakage in outputs | `sanitizeOutputText` strips `<script>` tags and redacts secrets/Bearer tokens; React escapes text | `observability.ts` & `ai.ts` |
