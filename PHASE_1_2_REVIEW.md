# EMS Phase 1 &amp; 2 review branch

Base: ERP_Backend main commit 2ad779844c334c14ca23e12327397908ed9624d3. Frontend unchanged (prior build passed); invoice and payment history already render OMR amounts to three decimal places.

## Implemented
- EMS-01: pending approval can only transition using the independent decision endpoint; current status and updated timestamp are checked atomically. Employee and admin self-approval are prevented, including historic task workers. Independent approver resolution requires an active eligible reviewer. Assignment changes are blocked while pending or completed.
- EMS-04/11: scoped work-time queries, individual work-time, work summaries, project aggregate visibility and legacy report queries respect the corresponding employee/project/task scopes. Assigned task scope uses managed projects, not every project where a user is merely a member.
- EMS-12: role assignment on create cannot exceed the creator's permissions; system roles are restricted to Admin. Assigned-only creators may create employees in their own reporting scope.
- EMS-02/03: payment and balance updates commit in a single MongoDB transaction; rejected, duplicate or failed payments cannot persist independently. Concurrent payments update the invoice with the current balance and transaction retry semantics. Invoice issue, cancellation, editing and deletion are guarded by the observed status. OMR three-decimal precision is preserved.
- Added read-only payment ledger reconciliation script; never repairs historical data.

## Verification performed here
- Backend TypeScript production build passed.
- All 16 isolated service/repository regression checks passed, including the OMR 1.005 → 1.001 → 0.000 scenario.
- An actual disposable MongoDB replica set could not start on the cloud computer (MongoDB 7: OS operation not permitted; MongoDB 8: CPU information unavailable). The included HTTP/API integration suite was prepared but has not run successfully yet. Do not merge/deploy until it passes in your test environment.
- No deployed database, production records, or remote main branch were modified.

## Run locally (Windows)
1. Extract the review ZIP and open the backend directory (where package.json lives).
2. Install dependencies and run the isolated tests:
   ```powershell
   npm ci
   npm run test:phase12:unit
   ```
3. For full API/database integration, install the optional test-only launcher and run:
   ```powershell
   npm install --no-save --ignore-scripts mongodb-memory-server
   $env:MONGOMS_VERSION = "7.0.24"
   npm run test:phase12
   ```
   This suite always starts its own disposable MongoDB replica set and creates synthetic records. It does not use MONGODB_URI or connect to your deployed database. The first run downloads the MongoDB binary; use a compatible test-machine version if needed.
4. On your staging UI, verify:
   - Employee submission -> pending -> reviewer approval; repeated submission fails.
   - Assigned-only accounts cannot see other tasks, employees or work history through report endpoints.
   - On a synthetic OMR 1.005 invoice, payment of 0.004 leaves 1.001; payment of 1.001 closes it. Check the invoice list and payment history.
   - Cancelled and overstated payments show errors and do not appear in history.
   - Two simultaneous partial payments still give the exact paid/balance values.

## Deployment gate
MongoDB transactions require a replica set or sharded cluster (e.g. an appropriately configured Atlas cluster). A standalone local MongoDB is not sufficient. The app fails closed rather than accepting partial writes when transactions are unsupported. Check the staging/production database topology and the Render linked branch/auto-deploy setting before a later approved merge. Do not run test writes against production.

For existing discrepancies, run the reconciliation command only against a separately authorized read-only database account/snapshot:
```powershell
# Set EMS_AUDIT_MONGODB_URI securely to a read-only connection string, not in source control.
npm run audit:payments
```
Do not auto-correct any findings; reconcile them against actual payment evidence first.

Later phases remain open: all timer lifecycle and attendance concurrency/correction defects, leave overlap/balance, report range/aggregation consistency, and frontend loading/error states.
