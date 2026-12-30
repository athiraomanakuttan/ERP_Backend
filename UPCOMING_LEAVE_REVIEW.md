# ERP upcoming leave and reminder feature

## Behavior
- Upcoming leave dashboard lists employees with APPROVED leave on tomorrow and the day after tomorrow, based on the employee's branch-local calendar. Leave start/end dates are inclusive, matching the existing calendar-day leave module.
- The new dashboard API is authenticated. Admins see all active employees. Non-admin reporting managers see only their own active non-admin direct reports; other employees get an empty array. Deleted/inactive employees and pending/rejected/cancelled/deleted requests are excluded.
- Only employee name, ID, branch name and date are returned; no leave type, reason, contact information or approval notes.
- Each employee appears once for each qualifying day even if legacy requests overlap. If no staff are on approved leave, frontend hides the entire new section (and hides individual empty day columns).
- An in-app notification is generated on the day before every approved leave day, including ongoing multi-day leave. Active admins plus the direct active reporting manager receive it; admin/manager overlap is deduplicated, self-notification is excluded, and ordinary employees cannot see other employees' reminders.
- The reminder worker checks at server startup and every five minutes. Late same-day approvals are picked up on the next scan, as long as the employee's tomorrow is the leave date. A partial unique index and set-on-insert upsert prevent duplicate notifications across workers/restarts and preserve read state. Existing notification bell behavior is unchanged.
- This predicts approved leave only, not unexpected absences. No email/SMS is sent.

## Deployment
Update backend and frontend together, with backend first. The backend creates the new partial unique notification index `unique_leave_reminder_key` on startup before sending reminders; existing notifications with no key are unaffected. The database user must be allowed to create indexes (as with existing model indexes).
The backend must stay running to guarantee reminders are generated the day before. On sleeping Render services the job runs when the server wakes, but if the service is asleep the entire prior day there is no way to guarantee a day-before reminder; use an always-on backend for that guarantee. No new external service or cost was added.
The scheduler starts in `src/server.ts`, not in test `createApp`, and stops its timer on shutdown.

## API
`GET /api/v1/dashboard/upcoming-leave` with normal Bearer auth:
```json
{
  "success": true,
  "data": [
    {"employeeId":"example-id","employeeName":"Maya Nair","branchName":"Muscat","date":"2027-01-02","dayOffset":1}
  ]
}
```
The frontend uses relative dayOffset 1/2 and formats the UTC-encoded date without converting to the browser timezone.

## Verification
Both production builds passed. Seven isolated upcoming-leave checks passed, plus all 31 existing isolated Phase 1–3 backend checks. Five upcoming-leave browser checks passed, plus all seven existing task UI and eight confirmation regression checks. Browser tests use synthetic local fixtures only.
The actual disposable MongoDB API/DB suite is included but cloud MongoDB 7.0.24 exited with code 100 before the suite ran. Run on your Windows review copy as before (not against the live database):
```powershell
cd backend
npm ci
npm install --no-save --ignore-scripts mongodb-memory-server
$env:MONGOMS_VERSION="7.0.24"
npm run test:upcoming-leave
```
This creates a disposable replica set; no production DB connection. Cases cover authenticated API visibility, pending/deleted exclusion, overlapping leave, parallel scans, mark-read persistence, late approvals and multi-day reminders.
Frontend check: build with `VITE_API_BASE_URL=/api/v1`, then run `node tests/upcoming-leave.smoke.cjs` with playwright-core and a compatible installed Chromium (set EMS_CHROMIUM_EXECUTABLE). The ZIP also includes the earlier confirmation-dialog fix.
