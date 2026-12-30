# Work Time: hide deleted and missing task/employee logs

## What caused it
Work sessions are intentionally retained when a task or employee is deleted. The old list only populated references and didn't require the referenced documents to still exist or be non-deleted. Hard-deleted records became “Unavailable task” or “Unavailable employee”; soft-deleted documents could also still appear.

## Fix
The Work Time repository now matches the selected scope and filters, then joins non-deleted tasks and employees and discards unmatched references **before** pagination, counts, or summary calculations. The table and all four summary cards come from the same filtered result. This also applies to personal work-time history. The manual recorder name and project name are populated on returned rows as before. Existing valid completed tasks and deactivated (but not deleted) employees keep their work history. No work session is deleted, and other historical reports are unchanged. The previous frontend empty-state protection remains in place.

## Verify in staging
1. Keep one valid running or ended session. Soft-delete an old task; separately soft-delete an old employee with work sessions.
2. Refresh /work-time and clear filters. The deleted and hard-missing task/employee rows must not appear. Counts, recorded time, manual entries, and running count should reflect only the remaining visible sessions.
3. Check a completed non-deleted task and a deactivated non-deleted employee: their valid work history remains visible.
4. Confirm pagination and filters return only eligible rows. A deleted entity selected directly gives no records for an administrator, and scoped roles retain their existing access limits.
5. No database cleanup script or migration is required.

## Verification
Backend build passed, all 44 earlier isolated checks, three new repository-contract groups, and three actual aggregation-pipeline fixture groups passed using Mingo. The test fixture matching the reported screenshot returned only the one valid running session and correct counts. The separate real MongoDB regression test uses a disposable instance (never the live ERP database); the cloud computer blocked MongoDB startup even after the temporary test dependency and binary were installed. Run on a review machine before production deployment:

- `npm run build`
- `node tests/work-time-visible.unit.cjs`
- With mingo installed: `node tests/work-time-visible.pipeline.cjs` (or set EMS_MINGO_MODULE).
- With mongodb-memory-server installed on a review machine: `node tests/work-time-visible.integration.cjs` (or set EMS_MONGO_MEMORY_MODULE to the installed package).

Only backend source changed for this fix; the cumulative frontend from the last release is unchanged.
