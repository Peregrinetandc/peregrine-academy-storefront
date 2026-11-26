# Reconciliation Report — Codex × Claude

## Method
1. Verified no agent was writing (no file changes in any repo for >30 min at 16:56 UTC).
2. **Recovery snapshots** of Codex's in-place work + owner's uncommitted work, created with a temporary git index (owner working trees and staged files untouched):
   | Repo | Snapshot branch | Commit |
   |---|---|---|
   | storefront | `codex/inplace-snapshot-20261126` | `413907c` |
   | reader | `codex/inplace-snapshot-20261126` | `673d185` |
   | lms | `codex/inplace-snapshot-20261126` | `e6abca0` (includes the owner's 28 staged files) |
   Earlier Claude snapshots of owner WIP (taken before Codex wrote): `claude/launch-readiness` first commits `3e8654e`, `74d9411`, `8d2a8f5`.
3. **Release branches** `release/launch-mvp` created from each Codex snapshot (worktree `<repo>/.claude-launch/release`). Codex = base; Claude's unique items ported by hand after code-level comparison — no blind merges.
4. Codex's six handover documents were **not available** to this session (`~/Peregrine-Launch-Handover` never existed in a connected location). Reconciliation is based on code.

## Storefront (`release/launch-mvp`: `9134c35`, `db6a45b`, `95cf45b`)
| Topic | Codex | Claude | Kept |
|---|---|---|---|
| Simulation in prod | `runtime.ts` guard: never in hosted runtime | env opt-in only | **Both** (Codex guard + Claude opt-in `STOREFRONT_SIMULATE_FULFILLMENT`) |
| LMS key | fails if missing, but accepted `LMS_SERVICE_ROLE_KEY` | dedicated key only | **Claude** |
| Reader secret | required | ≥32 chars | **Claude** |
| Retry default | `{ simulate: true }` | real options | **Claude** |
| Failed paid order | stuck (`failed → draft` only) | retry/refund with payment evidence | **Claude** |
| Client metadata | spread into order (could set flags) | allow-list attribution only | **Claude** |
| Quantity | client value × price | fixed 1 | **Claude** |
| Product copy | conservative, no NHEQF/certificate claims | — | **Codex** |
| CORS | origin allow-list | `*` | **Codex** |
| Tracker | `public/tracking.js`, build-time ID injection, consent revocation | inline script | **Codex (authoritative)** + Claude: fbp/fbc, UTM without consent, banner only with IDs |
| Purchase event | after `success` only | on verified payment | **Claude** (fires on any server-verified payment, once) |
| Meta CAPI | not wired | implemented | **Claude**, event_id aligned to Codex's (order number) |
| Fees / report | none | view + CSV | **Claude** |
| Email / recovery / admin retry | none | none | **New** |
| Product deep links | none | none | **New** `?product=` |

## Reader (`70af648`, `5477f92`)
| Topic | Codex | Claude | Kept |
|---|---|---|---|
| ₹499 INR, no GBP/subscriptions/cap | ✅ | ✅ | **Codex** (cleaner, api bundles regenerated) |
| ₹1 live diagnostic | behind 2 env flags | always off | **Claude** |
| Audio 955→950 | not done | done | **Claude** + served bundle patched + test |
| UI/SEO price copy | ✅ | ✅ | **Codex** |
| Direct checkout | live | live | **New**: redirect to storefront |
| `.env.example` secrets | present | present | **Removed** |

## LMS (`8850969`)
| Topic | Codex | Claude | Kept |
|---|---|---|---|
| Activation | `inviteUserByEmail` (learner sets password) | magic link | **Codex** |
| Grant | RPC: idempotent per order, 1-year expiry, renewal extends | direct insert | **Codex** — **with bug fix** (ambiguous `access_expires_at` made every call fail) |
| Expiry enforcement | RLS on content tables | none | **Codex** (verified in Postgres) |
| Price ₹1,499 | migration | none | **Codex** (verified) |
| Enroll auth | accepted service-role & handoff keys | dedicated ≥32 only | **Claude** |
| User lookup | first 250 | 50k | **Claude** |
| Error leakage | DB messages returned | generic | **Claude** |
| Direct course checkout | live | live | **New**: 409 → storefront |
| Lint | 20 errors | — | 14 fixed, 6 documented |

## Not integrated (deliberately)
- `claude/launch-readiness` inline tracker (superseded by Codex `tracking.js`).
- `arabic-academy-ai` (Lovable app): untouched; keep its checkout disabled.
- Owner's main working trees are unchanged; they still contain Codex's uncommitted edits. After merging the release branches, the owner can discard them in their own time (the snapshots preserve everything).
