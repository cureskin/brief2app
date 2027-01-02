# Plan v1

## Summary and approved scope

Team Tasks lets small teams track tasks with assignees and due dates, with a paid monthly subscription.

Requirements: 5 (3 must)

## Stack and architecture

| Area | Choice | Origin | Reason |
|---|---|---|---|
| frameworks.backend | fastify | architect | small, fast, well supported |
| data.primary | postgres | architect | relational data, boring |

## Phases

### P1: MVP (MVP)

**Goal:** Teams can manage tasks

**Requirements in scope:**
- FR-001 Sign up and create a team (must)
- FR-002 Task CRUD with assignee and due date (must)
- FR-003 Email on assignment (must)

**Deliverables:**
- api
- web

**Exit criteria (testable):**
- All acceptance tests pass

**Preview environment:** yes

| Task | Owner | Depends on | Files | Est. tokens |
|---|---|---|---|---|
| T1 Scaffold | developer | - | package.json, src/app.ts | 80000 |
| T2 Auth + teams | developer | T1 | src/auth/** | 150000 |
| T3 Tasks | developer | T1 | src/tasks/** | 150000 |
| T4 CI | devops-release | - | .github/workflows/** | 60000 |

**Risks:**
- none

**Forecast:** 440000 tokens, ~$2.64

### P2: Admin

**Goal:** Admins and audit

**Requirements in scope:**
- FR-004 Team admin roles (should)
- NFR-001 Audit log (should)

**Deliverables:**
- roles

**Exit criteria (testable):**
- Non-admin cannot invite

**Preview environment:** no

| Task | Owner | Depends on | Files | Est. tokens |
|---|---|---|---|---|
| T5 Roles | developer | - | src/roles/** | 120000 |

**Risks:**
- none

**Forecast:** 120000 tokens, ~$0.72

## Risks, assumptions and open questions

**Assumptions:**
- Email via a transactional provider

**Open questions:**
- none

## Cost forecast

Tech lead forecast: $30. Computed: $3.36.
