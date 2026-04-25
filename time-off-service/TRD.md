# Technical Requirements Document
## Time-Off Microservice

**Author:** Engineering  
**Date:** 2026-04-25  
**Status:** Final

---

## 1. Overview

The Time-Off Microservice manages the full lifecycle of employee time-off requests. It acts as the intermediary between the client-facing application (ExampleHR) and the authoritative Human Capital Management system (HCM). HCM is the single source of truth for all time-off balances; this service enforces that contract while providing resilience, auditability, and defensive validation.

---

## 2. Problem Statement

Employees submit time-off requests through ExampleHR. When a request is made, the balance must be validated and deducted from HCM before approval is confirmed. A naive implementation that only reads/writes a local database would quickly drift from HCM's true state, because HCM is updated by external actors (payroll events, HR admins, work anniversaries, year-start accruals) that never touch this service directly.

The system must therefore:
- Always defer to HCM for authoritative balance checks before approving a request.
- Maintain a local cache of balances as a resilience layer, not as a source of truth.
- Provide endpoints for both single-record real-time HCM interaction and full corpus batch sync.
- Guard against balance inconsistency even when HCM fails to return an explicit error.

---

## 3. Challenges

### 3.1 External Balance Updates Bypass This Service
HCM balances are updated by systems outside this microservice — payroll processors on work anniversaries, HR tools at year-start accrual, direct admin edits. This means local state will silently drift from HCM's reality without any notification to this service.

**Impact:** A purely cache-first read would show stale data. A request could be incorrectly approved against a cached high balance after HCM has already deducted days elsewhere.

### 3.2 Two HCM Integration Modes
HCM exposes two distinct integration surfaces:
- A **real-time API** for single-record reads (`GET /hcm/balance`) and single-request validation/deduction (`POST /hcm/request`).
- A **batch endpoint** (`POST /hcm/update-balance`) that returns the full balance corpus to bulk-refresh the local cache.

The service must use the real-time API for every approval decision and provide an operator-triggered sync mechanism backed by the batch endpoint.

### 3.3 HCM Error Responses Are Not Guaranteed
HCM may silently approve a request even when balance is insufficient, or may not return a machine-readable error under certain edge conditions (partial outages, misconfigured employee records). Relying solely on HCM's `approved: false` response as the gate is insufficient.

**Impact:** A request could be approved locally while HCM balance is at zero, creating negative effective balance.

### 3.4 Concurrent Request Race Condition
Without explicit coordination, two simultaneous requests for the same employee/location could both read the same cached balance, both pass the local pre-check, and both be sent to HCM. If HCM processes them sequentially the second will correctly fail, but if HCM has race conditions of its own, both could be approved.

---

## 4. Proposed Solution

### 4.1 Architecture

```
Client (ExampleHR)
       │
       ▼
┌──────────────────────┐
│  Time-Off Service    │  NestJS · Port 3000
│                      │
│  AppController       │  REST endpoints
│  AppService          │  Business logic + SQLite
│  └─ locks: Set       │  In-process concurrency guard
└──────────┬───────────┘
           │  axios
           ▼
┌──────────────────────┐
│  HCM (or Mock HCM)  │  Port 4000
│                      │
│  GET  /hcm/balance   │  Real-time single-record read
│  POST /hcm/request   │  Validate + deduct
│  POST /hcm/update-   │  Batch corpus for sync
│       balance        │
└──────────────────────┘
```

### 4.2 Core Design Rules

1. **HCM is always source of truth.** `GET /balance` hits HCM first; local DB is only used if HCM is unreachable.
2. **Never approve without HCM confirmation.** Every `POST /request-time-off` must receive `approved: true` from HCM before recording approval.
3. **Be defensive with a local pre-check.** If the local cache shows balance is definitely insufficient, reject immediately without calling HCM (fail fast). This guards against cases where HCM might silently approve despite zero balance.
4. **Lock per employee+location.** An in-process lock prevents two concurrent requests for the same key from both reaching HCM simultaneously.
5. **Audit every outcome.** All requests — approved and rejected — are written to the `requests` table.

### 4.3 Balance Integrity Flow

```
requestTimeOff(employeeId, locationId, days)
   │
   ├─ Input validation (empty IDs, days ≤ 0)
   │
   ├─ Acquire lock(employeeId:locationId) — reject if already locked
   │
   ├─ Local pre-check: if cached balance < days → release lock, reject early
   │
   ├─ POST /hcm/request → if network error → release lock, return error
   │
   ├─ if HCM approved=false → log rejection, release lock, return error
   │
   └─ if HCM approved=true → log approval, update local cache, release lock, return success
```

### 4.4 Sync Strategy

The batch sync endpoint (`POST /sync`) fetches the full balance corpus from HCM and upserts all records into SQLite in a single transaction. This is designed to be called:
- On service startup (operator discretion)
- Periodically by a scheduler
- After known external events (year-start, bulk anniversary runs)

Real-time balance reads always prefer HCM over the local cache; the cache exists purely as a fallback when HCM is unreachable.

---

## 5. API Design

### `GET /balance`
Returns the current balance for an employee at a location.

| Parameter | Type | Required |
|-----------|------|----------|
| `employeeId` | query string | yes |
| `locationId` | query string | yes |

**Response:**
```json
{ "employeeId": "emp001", "locationId": "loc001", "balance": 10, "source": "hcm" }
```
`source` is `"hcm"` when HCM responded, `"local-fallback"` when HCM was unreachable.

---

### `POST /request-time-off`
Submits a time-off request. Validates with HCM before approving.

**Body:**
```json
{ "employeeId": "emp001", "locationId": "loc001", "days": 2 }
```

**Success response:**
```json
{ "success": true, "requestId": "<uuid>", "status": "approved", "balance": 8, "days": 2 }
```

**Failure response:**
```json
{ "success": false, "error": "Insufficient balance in HCM", "balance": 5, "requested": 10 }
```

---

### `POST /sync`
Triggers a full batch sync from HCM into local SQLite.

**Response:**
```json
{ "success": true, "synced": 4, "balances": [...] }
```

---

## 6. Data Model

### `balances` table
Stores the local cache of HCM balances. Never authoritative — always secondary to HCM.

| Column | Type | Notes |
|--------|------|-------|
| `employeeId` | TEXT | Composite PK |
| `locationId` | TEXT | Composite PK |
| `balance` | REAL | Last known balance from HCM |
| `version` | INTEGER | Incremented on every write; supports future optimistic-lock checks |

### `requests` table
Immutable audit log of every time-off request outcome.

| Column | Type | Notes |
|--------|------|-------|
| `id` | TEXT (UUID) | Primary key |
| `employeeId` | TEXT | |
| `locationId` | TEXT | |
| `days` | REAL | Requested days |
| `status` | TEXT | `approved` or `rejected` |
| `createdAt` | TEXT | ISO 8601 timestamp |

---

## 7. Alternatives Considered

### 7.1 GraphQL vs REST
**GraphQL** would allow clients to request only the fields they need and could naturally express the balance query with nested employee/location context. However, this service has a small, stable surface area (3 endpoints), and REST maps directly to the HCM integration contract already defined as HTTP verbs. REST was chosen for simplicity and direct alignment with the HCM API style.

### 7.2 TypeORM vs Raw SQL (better-sqlite3)
**TypeORM** adds an abstraction layer, migrations, and entity models — useful for complex domain graphs. However, this service's schema is two flat tables with simple upsert semantics. TypeORM's overhead (connection pooling configuration, entity decorators, migration files) adds friction without benefit here. Raw `better-sqlite3` gives synchronous, low-latency access perfectly suited to a single-process Node service with an embedded database. TypeORM was rejected.

### 7.3 PostgreSQL / MySQL vs SQLite
A networked database would enable horizontal scaling and concurrent writers. However, the requirement specifies SQLite, and the single-process lock mechanism is viable at the expected request volume. SQLite's synchronous driver (`better-sqlite3`) also simplifies transaction management. For scale-out, the lock mechanism would need to be replaced with a distributed lock (e.g., Redis SETNX) and SQLite replaced with a networked DB.

### 7.4 Redis for In-Process Locking vs In-Memory Set
A `Set<string>` in process memory is simple and zero-latency, but it does not survive process restarts and does not work across multiple instances. Redis-based distributed locking was considered but rejected at this stage since the service is single-instance. The lock implementation is isolated to two private methods (`acquireLock` / `releaseLock`) and can be swapped for a Redis-backed implementation without touching business logic.

### 7.5 Event-Driven Balance Updates vs Polling
Rather than polling or manual sync, HCM could push balance-change events (webhooks or a message queue) to this service, eliminating drift entirely. This was not chosen because HCM's event interface is outside the defined scope. The current sync endpoint is designed to be compatible with this upgrade path — an event handler would simply call `syncFromHCM()`.

---

## 8. Error Handling Strategy

| Scenario | Behaviour |
|----------|-----------|
| HCM unreachable on `getBalance` | Fall back to local cache; tag response `source: local-fallback` |
| HCM unreachable on `requestTimeOff` | Reject the request; do not approve without HCM confirmation |
| HCM returns `approved: false` | Log rejection to `requests` table; return error with remaining balance |
| Local cache shows insufficient balance | Reject immediately (fail fast) without calling HCM |
| Concurrent request for same employee/location | Second request returns `already in progress` error immediately |
| Invalid input (missing IDs, days ≤ 0) | Return `Invalid input` error; HCM is never called |
| HCM batch sync fails | Return sync error; existing local cache is left intact |

---

## 9. Mock HCM Server

A standalone Express server (`hcm-server/server.js`, port 4000) simulates HCM for local development and automated tests. It supports:

- `GET /hcm/balance` — returns balance for an employee+location
- `POST /hcm/request` — validates balance, deducts on approval
- `POST /hcm/update-balance` — returns full balance corpus (batch sync)
- `POST /hcm/add-balance` — adds days to simulate work anniversary or year-start accrual
- `POST /hcm/reset` — resets all balances to initial seed data (test teardown)

The mock maintains state in memory only; restarting it resets all balances.

---

## 10. Testing Strategy

Tests are written in Jest using `@nestjs/testing`. Each test gets a fresh, isolated in-memory SQLite instance (`NODE_ENV=test` causes the service to use `:memory:` instead of the file-based DB). HCM HTTP calls are mocked via `jest.mock('axios')`.

**Coverage areas:**
- Input validation (empty fields, zero/negative days)
- Happy path approval with HCM confirmation and local cache update
- HCM rejection (insufficient balance)
- Defensive local pre-check (fail fast before hitting HCM)
- HCM offline fallback for balance reads
- Batch sync success and failure
- Concurrency lock (two simultaneous requests for same key)
- Lock release after success, rejection, and network error
- External balance update visibility (HCM always queried first)
