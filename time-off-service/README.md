# Time-Off Microservice

A NestJS backend service that manages time-off requests while keeping HCM as the "Source of Truth".

## Architecture

```
┌─────────────────────┐      ┌─────────────────────┐
│  Main NestJS App    │      │  Mock HCM Server    │
│  (Port 3000)        │─────▶│  (Port 4000)        │
│                     │      │                     │
│  - GET /balance     │      │  - GET /hcm/balance │
│  - POST request     │      │  - POST /hcm/request│
│  - POST /sync       │      │  - POST /hcm/sync   │
└─────────────────────┘      └─────────────────────┘
```

## Core Rules

- **Never trust local DB** — always validate with HCM before approving
- **HCM is Source of Truth** — balance mismatches handled via sync
- **Be defensive** — handle cases where HCM errors aren't returned

## Setup

### 1. Install Dependencies

```bash
# Main service
cd time-off-service
npm install

# HCM mock server
cd hcm-server
npm install
```

### 2. Run Both Servers

**Terminal 1 - HCM Server:**
```bash
cd time-off-service/hcm-server
node server.js
```

**Terminal 2 - Main Service:**
```bash
cd time-off-service
npm run start:dev
```

## API Endpoints

### GET /balance?employeeId=&locationId=
Get employee balance (always validated with HCM)

```bash
curl "http://localhost:3000/balance?employeeId=emp001&locationId=loc001"
```

Response:
```json
{
  "employeeId": "emp001",
  "locationId": "loc001",
  "balance": 10,
  "source": "hcm"
}
```

### POST /request-time-off
Submit time-off request (validates with HCM first)

```bash
curl -X POST http://localhost:3000/request-time-off \
  -H "Content-Type: application/json" \
  -d '{"employeeId": "emp001", "locationId": "loc001", "days": 2}'
```

Success Response:
```json
{
  "success": true,
  "requestId": "1234567890",
  "status": "approved",
  "balance": 8,
  "days": 2
}
```

Failure Response:
```json
{
  "success": false,
  "error": "Insufficient balance in HCM",
  "balance": 10,
  "requested": 15
}
```

### POST /sync
Sync local DB from HCM (batch update)

```bash
curl -X POST http://localhost:3000/sync
```

Response:
```json
{
  "success": true,
  "synced": 4,
  "balances": [
    { "employeeId": "emp001", "locationId": "loc001", "balance": 10 },
    ...
  ]
}
```

## Testing Flow (Postman)

### Step 1: Check Initial Balance
```bash
GET http://localhost:3000/balance?employeeId=emp001&locationId=loc001
```
→ Should return `balance: 10`

### Step 2: Request Time Off (Success)
```bash
POST http://localhost:3000/request-time-off
Body: { "employeeId": "emp001", "locationId": "loc001", "days": 2 }
```
→ Should return `success: true`, balance now 8

### Step 3: Request Too Many Days (Fail)
```bash
POST http://localhost:3000/request-time-off
Body: { "employeeId": "emp001", "locationId": "loc001", "days": 15 }
```
→ Should return `success: false` (insufficient balance)

### Step 4: Simulate Work Anniversary (Update HCM)
```bash
POST http://localhost:4000/hcm/add-balance
Body: { "employeeId": "emp001", "locationId": "loc001", "days": 5 }
```
→ HCM balance now 13 (8 + 5)

### Step 5: Verify Local DB Still Has Old Balance
```bash
GET http://localhost:3000/balance?employeeId=emp001&locationId=loc001
```
→ Returns `balance: 13` from HCM (not local 8!)

### Step 6: Sync Local DB
```bash
POST http://localhost:3000/sync
```
→ Local DB now updated to match HCM

## Data Model

### Employee
- employeeId (string)
- name (string)

### Balance
- employeeId (string)
- locationId (string)
- balance (number)

### TimeOffRequest
- id (string)
- employeeId (string)
- locationId (string)
- days (number)
- status (pending/approved/rejected)
- createdAt (string)

## Error Handling

1. **HCM unavailable** → Fall back to local DB with warning
2. **Invalid input** → Return 400 with error message
3. **Insufficient balance** → Return 400 with balance info
4. **Sync failure** → Return 500 with error details