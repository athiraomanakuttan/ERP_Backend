# EMS: project creator self-assignment fix

## Root cause
The project team picker used the employee directory search. Assigned-only employee visibility returns reporting-manager/team-lead reports, and an employee without directory visibility cannot call that endpoint at all. The current employee therefore may not appear in the team search. Task creation requires membership in the selected project. Project list changes also did not invalidate the separate cached task project picker.

## Changes
- Projects > Team: search for your own name or click **Add myself**. Already-present members are excluded. Other users continue to follow the employee search's existing scope. Administrators are not suggested as team members and do not have the new Add myself button. The team search explicitly excludes all protected administrator accounts before pagination; ordinary admin directory search and existing project/task assignments are unchanged.
- A project creator with Task Create permission can add only their own account to a non-deleted project they created, even without Project Assign permission. This is enforced atomically on the backend. The creator still needs project visibility. No other employees can be assigned without Project Assign permission. Project editing, removals and full analytics permissions are unchanged.
- Team updates and project saves invalidate the task project picker. Task form state no longer resets on membership/network refetch; non-assigners still can only select themselves.
- No database migration or changes to existing data. The fix is cumulative with the previous upcoming-leave, confirmation-dialog and Work Time fixes.

## Review steps
1. Deploy the backend and frontend together after reviewing in staging.
2. Sign in as an employee whose role has Project View Assigned/Related, Project Create, Task View Assigned/Related, Task Create and Task Assign. Employee View All is not required.
3. Open Projects and create a project for an existing client company. Click Team.
4. Search for your own name. Select the result marked (You), or click Add myself. Confirm exactly one team member appears.
5. Open Tasks > Create Task, choose the project, select your own name and create the task. Verify it is visible in your task list.
6. Repeat with Project Assign and Task Assign disabled. On projects you created, only your own user can be added. Team membership changes on other projects and adding someone else must be denied without Project Assign.
7. Sign in as an administrator. Search for the admin name in the project team picker: it must not appear, and Add myself must not be shown. Search for and assign an ordinary employee. Existing authorized assignment behavior and admin directory access remain unchanged.

## Verification
Both TypeScript/production builds passed. All 38 earlier isolated backend checks passed, and six new backend test groups passed (self join + task creation, negative authorization cases, unchanged authorized assignment, admin exclusion, scoped search and unmodified admin directory access). These use synthetic model/repository stubs, not a live MongoDB database.
The production browser smoke test is included but couldn't run here: Chromium executable was absent and the cloud browser could not connect to the local test server. Run it on your review machine with a working Chromium/Playwright setup.

Backend: `npm run build && node tests/project-self-assignment.unit.cjs`
Frontend: `npm run build`, then `node tests/project-self-assignment.smoke.cjs` with playwright-core and Chromium installed. Set EMS_PLAYWRIGHT_MODULE and EMS_CHROMIUM_EXECUTABLE if needed.

Admin exclusion: `node tests/project-admin-exclusion.unit.cjs` after the backend build.
