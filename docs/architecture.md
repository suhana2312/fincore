# FinCore — Architecture, Data Model & Sequence Flows

## 1. System Architecture
```mermaid
flowchart LR
  User["Browser (Customer / Ops)"] -->|HTTPS TLS 1.3| Nginx["Nginx Reverse Proxy"]
  Nginx --> Web["Next.js App Router (apps/web)"]
  Nginx --> API["Express REST + AI API (apps/api)"]
  API -->|ACID Transactions| PG["PostgreSQL 16 + pgvector / Embedded SQLite"]
  API -->|Caching / Jobs| Redis["Redis / durable background_jobs"]
  API -->|Internal API Key| Py["Python FastAPI Analytics (services/analytics)"]
  API -->|Provider-Agnostic| LLM["Mock Deterministic / OpenAI-Compatible LLM"]
  Worker["Retry-Safe Worker (apps/api/src/worker.ts)"] --> PG
  Worker --> Redis
  Provider["Simulated Payment Provider"] -->|HMAC-SHA256 Signed Webhook| API
```

## 2. Core Database ER Diagram
```mermaid
erDiagram
  USERS ||--|| CUSTOMER_PROFILES : configures
  USERS ||--o{ SESSIONS : owns
  USERS ||--o{ ACCOUNTS : owns
  USERS ||--o{ BENEFICIARIES : saves
  USERS ||--o{ PAYMENT_INTENTS : creates
  USERS ||--o{ DISPUTES : opens
  ACCOUNTS ||--o{ LEDGER_ENTRIES : records
  ACCOUNTS ||--o{ HOLDS : reserves
  TRANSACTIONS ||--o| TRANSFERS : details
  TRANSACTIONS ||--o{ REFUNDS : reverses
  TRANSACTIONS ||--|{ LEDGER_ENTRIES : balances
  TRANSACTIONS ||--o{ DISPUTES : references
  TRANSACTIONS ||--o{ SETTLEMENTS : reconciles
  TRANSACTIONS ||--o{ RISK_ALERTS : triggers
  USERS ||--o{ AI_APPROVALS : requests
  USERS ||--o{ INCIDENTS : triggers
  AI_KNOWLEDGE_CHUNKS }o--|| USERS : "tenant/role filtered"
```

## 3. Atomic Transfer & Concurrency Control Sequence
```mermaid
sequenceDiagram
  participant C as Client
  participant A as Express API
  participant DB as PostgreSQL / SQLite
  C->>A: POST /api/v1/transfers (Idempotency-Key)
  A->>DB: BEGIN TRANSACTION
  A->>DB: Check idempotency_keys (replay or 409 conflict)
  A->>DB: Lock accounts ORDER BY id (FOR UPDATE / BEGIN IMMEDIATE)
  A->>A: Verify currency, ACTIVE status, available balance >= amount + fee
  A->>DB: Verify SUM(DEBIT) == SUM(CREDIT)
  A->>DB: INSERT transactions + immutable ledger_entries
  A->>DB: UPDATE accounts SET posted_balance_cents, version = version + 1 WHERE version = expected
  A->>DB: INSERT audit_logs + idempotency_keys + sandbox_notifications
  A->>DB: COMMIT
  A-->>C: 201 Created (SETTLED)
```

## 4. Bounded AI & Human-in-the-Loop Tool Sequence
```mermaid
sequenceDiagram
  participant U as User
  participant API as FinCore AI Orchestrator
  participant RAG as Tenant/Role Vector Store
  participant APR as ai_approvals Table
  U->>API: POST /api/v1/ai/chat/stream
  API->>API: Guardrail Check (prompt injection / exfiltration)
  API->>API: Classify Intent (bounded <= 4 transitions)
  alt Read-only Q&A
    API->>RAG: Retrieve authorized non-revoked chunks
    RAG-->>API: Cited chunks [ref:docKey]
    API-->>U: SSE progressive tokens + citations
  else Write Action (e.g. transfer draft)
    API->>APR: Insert PENDING_APPROVAL proposal (NO debit)
    API-->>U: SSE response asking explicit confirmation
    U->>API: POST /api/v1/ai/approvals/:id/decide (APPROVE)
    API->>API: Execute atomic transfer with approval idempotencyKey
    API-->>U: 200 EXECUTED
  end
```

## 5. Documented Engineering Trade-Offs
| Decision | Choice | Rationale |
|---|---|---|
| Dual DB adapter | PostgreSQL 16 + `pgvector` for Docker/prod, Node 24 built-in `node:sqlite` for local/CI | Allows real ACID transactions, `CHECK` constraints, and immutability triggers to run cleanly zero-dependency anywhere while shipping full PostgreSQL production migrations. |
| Money precision | Integer minor units (`amount_cents`) in TS/SQL + Python `Decimal` | Eliminates binary floating-point rounding drift completely. |
| Concurrency | Deterministic lock ordering (`ORDER BY id`) + optimistic `version` check + idempotency keys | Prevents deadlocks under cross-transfers, eliminates overdrafts under parallel requests, and guarantees safe client retries. |
| Deterministic AI Mock | Local hash-embedding + grounded extractive synthesis (`AI_PROVIDER=mock`) | Enables deterministic CI/CD eval gating with zero paid API dependency; swap via `AI_PROVIDER=openai_compatible` with server-side secrets. |
| Python Service ASGI | Starlette/Uvicorn-compatible app (`requirements.txt` includes FastAPI/Pydantic) | Ships standard FastAPI contract while running cleanly on lean Python 3.14 environments without optional native wheel blockers. |
