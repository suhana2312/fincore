# FinCore Prompt Registry & Change Governance

Prompts, tool schemas, agent graphs, and evaluation datasets are treated as **reviewed software artifacts**.

- **Active version**: `v1.1.0`
- **Rollback version**: `v1.0.0`
- **Environment override**: `AI_ACTIVE_PROMPT_VERSION` (do not hard-code secrets or tenant URLs in prompts).

## Version History
| Version | Date | Owner | Rationale | Status |
|---|---|---|---|---|
| `v1.0.0` | 2026-12-01 | `fincore-ai-platform-team` | Initial grounded wallet assistant | Deprecated (kept for rollback) |
| `v1.1.0` | 2026-12-15 | `fincore-ai-platform-team` | Added prompt-injection defense, risk decision-support disclaimer, missing-evidence refusal, and mandatory human-approval language | Active |

## Rollback Procedure
1. Set `AI_ACTIVE_PROMPT_VERSION=v1.0.0` in environment config.
2. Restart or reload the API service (`POST /api/v1/ops/ai/config/reload` or container rollout).
3. Run `npm run test:eval` to verify deterministic baseline metrics pass.
4. Record the rollback reason in the incident log.

## PR Review Checklist for Prompt Changes
- [ ] Version bumped in `prompts/registry.json`
- [ ] Before/after examples attached in PR description
- [ ] Security impact reviewed (prompt injection, exfiltration, RBAC)
- [ ] Cost/token estimate checked against `AI_COST_BUDGET_USD_PER_DAY`
- [ ] `npm run test:eval` passes all thresholds
