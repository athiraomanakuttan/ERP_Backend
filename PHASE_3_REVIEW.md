# EMS cumulative Phase 1–3 review

Phase 3 is built on the locally verified Phase 1/2 package, not on a fresh copy of main. Both updated backend and frontend are provided, as well as patches. Nothing has been merged or deployed.

## Fixed in Phase 3

- EMS-05: completing or submitting a shared task closes all its running timers, with a single effective cutoff. Approval, holding, cancelling, deleting and removing an assignee also close the relevant timers.
- EMS-06: partial unique MongoDB indexes enforce one running task per employee. Per-employee and per-task coordination records are updated inside a transaction to prevent cross-request races, including concurrent manual time entries. Task status and timer writes commit together.
- EMS-07: pause validates task ID and employee ID; a stale request from another tab cannot stop the wrong timer.
- EMS-08: forgotten checkout reconciles prior-day attendance, breaks, and relevant old timers at the branch's scheduled cutoff (never before known check-in/break/timer-start events). The recovery runs when attendance or the current timer is read. Today's unrelated timer is preserved.
- EMS-09: partial attendance correction validates the existing and proposed timestamps together, rejects future timestamps, out-of-bounds or overlapping breaks and overlapping attendance sessions, and preserves the original branch-local work date. A correction closing an open attendance session also closes the relevant timer.
- EMS-13: one open attendance session per employee, including simultaneous requests and multiple tabs. Break operations and checkout coordinate with timer mutations and share the same instant. Multiple completed attendance sessions on a day remain allowed.
- Logout continues **without** pausing work, and ending a break does not resume a task automatically. Starting a timer during an active break is blocked. The original ability to start a task timer independently of attendance (when not on a break) is preserved.
- Frontend refreshes related state after changes and conflicts, exposes task status errors, and recognizes the new end reasons.

## Test commands (Windows, from backend folder)

```powershell
npm ci
npm run test:phase3:unit
npm run test:phase12:unit
npm install --no-save --ignore-scripts mongodb-memory-server
$env:MONGOMS_VERSION = "7.0.24"
npm run test:phase3
npm run test:phase12
```

The two API/database suites create disposable MongoDB replica sets, synthetic accounts and temporary data; they never use the application's MONGODB_URI. Their intentional failure-path tests may print error stacks. Trust the PASS lines and final totals, not those expected error logs.

In the frontend folder:

```powershell
npm ci
npm run build
```

## Deployment requirements
- MongoDB replica set or sharded cluster (transactions required, as in Phase 2).
- Before deploying to existing data, run a **read-only** check using a separate read-only credential/snapshot:
  ```powershell
  # Supply EMS_AUDIT_MONGODB_URI securely, not inside source control.
  npm run audit:work-state
  ```
  The audit lists duplicate active records (must be zero before the new named partial unique indexes can be created), orphaned timers, and inverted dates. Do not automatically repair historical records, or assume a closed task's last edit timestamp is the actual finish time. Resolve issues using actual time records and explicit approval. The new unique indexes must be confirmed in staging before deploying. No production audit has been run here.
- The small WorkStateLock collection coordinates concurrent writes. It is created by the application as needed; no manual employee data migration is required for clean history.
- Confirm Render's deployment branch/settings and back up data before an approved release. Deploy matching backend first, then frontend. Do not merge until the actual database integration suite passes and the deployment preflight is reviewed.

## Verification
Backend and frontend build and isolated service regression results are summarized in the handoff. Real Phase 3 database integration still needs to be run on your Windows computer: the cloud computer could not start mongod in the prior phase. The provided test suite verifies actual indexes, concurrent API starts, task closure, breaks, missed checkout, correction validation, transactional rollback and manual overlap.

The following remain for Phase 4/5: leave overlap/balance, date-range aggregation, archived/running report semantics, generalized loading/error states and staging UI review.
