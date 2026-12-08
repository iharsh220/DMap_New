// "What's new" changelog, shown in the admin panel (popup once per user per release, and the
// What's new page) and served by GET /datatable/admin/whats-new/data.
//
// HOW TO RELEASE: add a new object at the TOP of VERSIONS with a higher `version`
// (major.minor.patch), the release `date` (YYYY-MM-DD), a short `title` and the `changes`.
// Every logged-in user gets the popup once after the deploy.
//
// change.type:
//   'new'      new feature            (everyone)
//   'improved' better existing feature (everyone)
//   'fixed'    bug fix                (everyone)
//   'api'      API / integration note (Super Admin and managers only, roles 1, 2, 3)
// change.area: where it shows up (Admin panel, Tasks, Changes, Projects, Emails, ...).
// Write the 'new' / 'improved' / 'fixed' texts for end users (no code names); put endpoints,
// parameters and response fields in 'api' items.

const VERSIONS = [
    {
        version: '1.16.4',
        date: '2026-12-08',
        title: 'Daily Report: one date, compact entry form, duplicate',
        changes: [
            { type: 'improved', area: 'Daily Report', text: 'An entry now has one Date (today by default) instead of a start and an end date. Older entries that span several days still show their range; picking a new date makes them one day.' },
            { type: 'improved', area: 'Daily Report', text: 'Adding or editing an entry opens a compact form with every field on screen (two rows on a computer), so there is no sideways scrolling. The Created At and Updated At columns are no longer shown.' },
            { type: 'new', area: 'Daily Report', text: 'Duplicate: the new copy button on a row opens the same entry right below it with today\'s date, ready to change and save as a new entry (the original stays as it is).' },
            { type: 'api', area: 'API', text: 'No API or database change: the page sends the chosen date as both start_date and end_date to /datatable/admin/work-report/data (an edited multi-day entry keeps its start_date while its date is not changed). Filters on end_date, the export and the pivot report are unchanged.' }
        ]
    },
    {
        version: '1.16.3',
        date: '2026-12-04',
        title: 'A team member\'s changes show full details',
        changes: [
            { type: 'improved', area: 'Changes', text: 'The list of a team member\'s changes now shows the same details as the main changes list: project, client, managers, the task and its artists, change types, the client\'s files, assigned artists with their files, and the work counts.' },
            { type: 'api', area: 'API', text: 'GET /manager/assigned-work-requests/user/:user_id/issues now returns the same response as GET /manager/assigned-work-requests/issue-assignments: `data` is the array of change objects (same fields), plus `notification_alert_count`, `pagination` { page, limit, total, total_pages } and `user` { id, name, email }. Before: `data: { user, issues }` with fewer fields per change. Filters, search, sort_by / order and paging are unchanged (same rows in the same order).' },
            { type: 'improved', area: 'Changes', text: 'The managers shown on a change now also include the Creative Leads of the project\'s division.' },
            { type: 'api', area: 'API', text: 'GET /issue-assignments and /user/:user_id/issues: `managers` also lists the active Creative Leads (role 3) of the divisions that handle the request type, with `source: "division_lead"`, after the request managers and task managers (no duplicates). All other fields unchanged.' }
        ]
    },
    {
        version: '1.16.2',
        date: '2026-12-04',
        title: 'Search and sorting on a team member\'s tasks and changes',
        changes: [
            { type: 'fixed', area: 'Tasks', text: 'Searching a team member\'s tasks or changes now works: the text is matched against the task name, description, project name, brand, client, task type and request type (changes also: version, their task and change type). Results can now be sorted.' },
            { type: 'api', area: 'API', text: 'GET /manager/assigned-work-requests/user/:user_id/tasks and /issues: `search` alone now searches every field (before it needed `searchFields`); `searchFields` still narrows it and also accepts project_name, brand, user_name, task_type, request_type, task_name, change_type. A search that matches nothing returns no rows. New `sort_by` (deadline, id, status, created_at, updated_at, start_date, end_date, review_stage, task_name, project_name; issues also version, V2 < V10) with `order=asc|desc` (`sort` still sets the direction); invalid sort_by 400. Without sort_by / search the rows are exactly as before. `pagination` adds `total` and `total_pages`.' }
        ]
    },
    {
        version: '1.16.1',
        date: '2026-12-04',
        title: 'Creative Lead works exactly like a Creative Manager',
        changes: [
            { type: 'fixed', area: 'Projects', text: 'A Creative Lead now sees and handles every request of their division, also the ones raised before they became a lead (accept, create and assign tasks, review, share, changes). Before, those older requests were missing for the lead.' },
            { type: 'improved', area: 'Emails', text: 'The "New work request" and "Work request transferred" emails now go to every Creative Manager and Creative Lead of the division in To (before: leads only in copy, and a transfer went to one manager only).' },
            { type: 'improved', area: 'Admin panel', text: 'The Task Manager column on Tasks and Changes now also lists the Creative Leads, and changing a project\'s request type in the admin panel gives it to every Creative Manager and Creative Lead of the new division (before: one manager only).' },
            { type: 'api', area: 'API', text: 'Data: migrations/add_creative_leads_to_work_requests.sql adds every active Creative Lead (role 3) to work_request_managers of every non-deleted request handled by their division (work_request_history action lead_added_to_managers); re-runnable, run it again whenever someone becomes a lead. Change history: actor_type of a change raised by a Creative Manager / Lead is now "manager" (was always "user").' }
        ]
    },
    {
        version: '1.16.0',
        date: '2026-12-04',
        title: 'Leave emails and leave history',
        changes: [
            { type: 'new', area: 'Leaves', text: 'When a leave is added, an email "Leave applied" goes from D-Map Leave to the employee, with their managers and the leave administrator in copy. When a manager adds their own leave, only the leave administrator is in copy. After saving you see who the email went to.' },
            { type: 'new', area: 'Leaves', text: 'Every leave that is added, edited or deleted, and every leave email (queued, delivered or failed), is now recorded. The Super Admin sees it with the new History button on each leave.' },
            { type: 'api', area: 'API', text: 'POST /datatable/admin/leaves adds `email: { status: queued | failed, to, cc }` to the response. New GET /datatable/admin/leaves/:id/logs (Super Admin only): the leave_logs rows of a leave, newest first (created / updated / deleted with actor, on_behalf, previous_data / changes / next_data; email_queued / email_sent / email_failed with To, CC, subject, job id, message id, error). CC address: env LEAVE_CC_EMAIL (default sandesh.pujari@alembic.co.in). Needs migrations/create_leave_logs.sql. Edits, deletes and the Excel import send no email.' }
        ]
    },
    {
        version: '1.15.0',
        date: '2026-12-04',
        title: 'Leaves for everyone',
        changes: [
            { type: 'new', area: 'Leaves', text: 'Everyone can now open Leaves (sidebar → Reports) to add, edit and delete their own leaves.' },
            { type: 'new', area: 'Leaves', text: 'Managers get two tabs: "My leaves" (only their own) and "Team leaves" (their own and their team\'s). In Team leaves they can add a leave for a team member and edit or delete the team\'s leaves.' },
            { type: 'improved', area: 'Leaves', text: 'The Super Admin now sees the leaves of all users and can add a leave for any active user.' },
            { type: 'improved', area: 'Leaves', text: 'The optional "Reason" field was removed from the leave form and the table. The Leave reason list stays.' },
            { type: 'improved', area: 'Leaves', text: 'Days of a leave no longer count Saturdays and Sundays (e.g. a full-day leave from Friday 4 to Wednesday 9 December is 4 days). Short Hours and WFH now count 1 per day (before 0), Half day 0.5, Full day 1. Leaves saved earlier keep their old count until they are edited.' },
            { type: 'new', area: 'Leaves', text: 'New day type "Optional Leave": one day, counts 1 (leave reason Optional).' },
            { type: 'api', area: 'API', text: 'Leaves APIs (/datatable/admin/leaves/data, /users, /users/:id/division, GET/PUT/DELETE /leaves/:id, POST /leaves) are open to every logged-in user and scoped by role: Super Admin all users; managers (roles 2, 3) own leaves, or with ?view=team themselves + users sharing one of their divisions (add / edit / delete for that team); everyone else own leaves only (403 / 404 otherwise). POST without user_id = yourself; inactive employees 400; leave_day_type may be \'Optional Leave\' (one day; needs migrations/alter_leaves_optional_leave.sql), unknown day types 400; days_count is computed by the API (working days Monday–Friday, Half day × 0.5); summary adds `optional`. `reason` is no longer saved (kept unchanged on edit); checker_remark only by the Super Admin; the employee of a leave never changes on edit. KPIs, Excel/CSV export endpoints and upload stay Super Admin only.' }
        ]
    },
    {
        version: '1.14.3',
        date: '2026-12-03',
        title: 'Separate task and change lists per user',
        changes: [
            { type: 'api', area: 'API', text: 'GET /manager/assigned-work-requests/user/:user_id/tasks now returns only tasks: data = { user, tasks } (the `issues` list and each task\'s nested `issues` were removed). New GET /manager/assigned-work-requests/user/:user_id/issues returns the user\'s changes: data = { user, issues } (same issue fields as before, incl. task_id, dates, review, review_stage and `task`). Both take the same filters (status incl. overdue, review, review_stages, deadline, assigned_to=self, work_request_id), search, sort and page / limit.' }
        ]
    },
    {
        version: '1.14.2',
        date: '2026-12-03',
        title: 'Daily Report: pivot report for the Super Admin',
        changes: [
            { type: 'new', area: 'Admin panel', text: 'Daily Report → Export → "Pivot report (Excel)" (Super Admin): pick the End Date (or a range) and download the Daily work-report workbook with three sheets: Pivot (two real Excel pivot tables of pages per vertical and employee, by work type and by status, with the End Date filter, + / − to expand or collapse a vertical, sorting and refresh, exactly like the team\'s own pivot file), Format (the same, with every active team member, 0 for no entry and "Absent today" for a full-day leave) and Overall data (every entry of the current filters).' },
            { type: 'api', area: 'API', text: 'GET /datatable/admin/work-report/export-pivot?pivot_from=YYYY-MM-DD&pivot_to=YYYY-MM-DD (+ the grid filters): Super Admin only (403 otherwise), 400 for a missing / reversed period or more than a year; returns Daily work-report_<pivot_to>.xlsx.' }
        ]
    },
    {
        version: '1.14.1',
        date: '2026-12-03',
        title: 'Daily Report: Operational work',
        changes: [
            { type: 'new', area: 'Admin panel', text: 'Daily Report has a new work type "Operational" for everyone, next to Task and Changes. With Operational the Task Type list is Meeting, MIS Report Creation, PPT Creation, R&D and Coordination.' },
            { type: 'new', area: 'Admin panel', text: 'For the Super Admin a new entry starts on the vertical "Operational" with work type Operational (both can be changed). With the Operational vertical every active user can be picked as the employee; with work type Task or Changes every Digilabs task type can be picked.' },
            { type: 'api', area: 'API', text: 'Work report: work_type may be "Operational" (send `task_type` = one of options.operationalTaskTypes instead of task_type_id; task_type_id is saved as NULL). Super Admin may send division_id "operational" (saved as NULL, vertical "Operational"; user_id = any active user). Filters: col_exact division_id ["operational"] = no vertical; col_exact also accepts vertical / work_type / task_type names. GET options adds operationalWorkType, operationalTaskTypes and, for Super Admin, activeUsers. Needs migrations/alter_work_reports_operational.sql (division_id / task_type_id nullable).' }
        ]
    },
    {
        version: '1.14.0',
        date: '2026-12-02',
        title: 'Daily Report: add entries straight in the table, team view for managers',
        changes: [
            { type: 'improved', area: 'Admin panel', text: '"Generate Report" is now called "Daily Report" (Reports section). The old link still works.' },
            { type: 'improved', area: 'Admin panel', text: 'Add a report entry with the + button at the top of the Actions column: a new row opens right in the table where you fill in the work, task type, dates, pages, status and remark, then save with the tick (or Enter). Editing an entry also happens in its own row. Escape or the cross cancels.' },
            { type: 'new', area: 'Admin panel', text: 'Creative Managers and Leads have two tabs: "My entries" (add, edit and delete your own) and "Team entries" (your team\'s entries and your own, with a filter per person). In Team entries you can add an entry for a member of your team (it uses your vertical and its task types; pick the person in Employee Name) and edit or delete your team\'s entries.' },
            { type: 'improved', area: 'Admin panel', text: 'The Task Type field has a search box, so long lists are easy to pick from.' },
            { type: 'improved', area: 'Admin panel', text: 'Everyone can download their entries (and managers their team\'s) as Excel or CSV with the Export button.' },
            { type: 'improved', area: 'Admin panel', text: 'The Super Admin sees every entry, can edit or delete any of them, and can add an entry for anyone: pick the vertical first, then the employee and the task type of that vertical.' },
            { type: 'new', area: 'Admin panel', text: 'Every work report entry that is added, changed or deleted is logged: whose entry it is, who made the change (name and role), when, and what changed.' },
            { type: 'api', area: 'API', text: 'Work report endpoints moved from /datatable/admin/generate-report/* to /datatable/admin/work-report/* (options, data, data/:id, export; the old page URL redirects). GET data?view=team (roles 2, 3 only, 403 otherwise) lists the entries of the caller and of users sharing one of the caller\'s divisions, optional user_id of a team member. POST data: Super Admin must send user_id (an employee of the chosen division_id, any active Digilabs vertical); a manager may send user_id of a team member (400 outside the team); for everyone else user_id is ignored and the entry belongs to the caller. GET options adds `employees` [{ id, name, division_id }] for Super Admin. Every create / update (only when a field changed) / delete writes a row in work_report_history in the same transaction (migration create_work_report_history.sql). A manager\'s entry for a team member uses the manager\'s vertical (division_id) and its task types; the member must belong to that vertical (400 otherwise). GET options adds `verticalTeam` [{ id, name }] for managers (members of their vertical, without themselves). PUT / DELETE data/:id: own entries, a manager\'s team entries, any entry for Super Admin (on edit owner, vertical and employee name are kept). GET export (Excel) is open to everyone, scoped like data (also ?view=team). GET options adds `manager` and, for managers, `team` [{ id, name }] and `editTaskTypes`; `employees` was removed.' }
        ]
    },
    {
        version: '1.13.0',
        date: '2026-12-01',
        title: 'Mark as complete: only the manager, and only when every item is complete',
        changes: [
            { type: 'improved', area: 'Projects', text: 'Only the project\'s manager (Creative Manager or Lead) or the Super Admin can mark a project as complete. The requester (PMT) can no longer do it.' },
            { type: 'improved', area: 'Projects', text: 'A project can be marked as complete only when every task and every change request has its number of pages, a start date and an end date, the end date is not before the start date and no date is in the future. Otherwise nothing is changed and the message lists exactly which task or change is missing what. Dates are no longer filled in automatically with today.' },
            { type: 'improved', area: 'History', text: 'Marking a project as complete is recorded with the name of the person who did it, for the project and for every task and change (status, review and dates before and after). A refused attempt is recorded too, with the reasons.' },
            { type: 'api', area: 'API', text: 'PUT /manager/assigned-work-requests/complete: roles 1, 2, 3 only (route guard; was any logged-in user) and only a manager of the request (work_request_managers) or Super Admin (the creator is no longer allowed): 403 otherwise. 400 when the project is already completed / cancelled / rejected. 400 with `error` (first 10 problems) and `problems` (all) when any live task / change has task_count < 1, a missing start_date or end_date, end_date < start_date, or a date after today; work_request_history action `complete_refused` is written. On success the item dates are kept as they are; the response is unchanged; history: work request `completed` (previous/new status, changes.completed_by), task / issue `completed` with previous/new status, review and review_stage.' }
        ]
    },
    {
        version: '1.12.1',
        date: '2026-11-30',
        title: 'Creative Lead has the same rights as the Creative Manager',
        changes: [
            { type: 'improved', area: 'Roles', text: 'A Creative Lead can now do everything a Creative Manager does, so the lead can take over when the manager is not available: see the division\'s requests, accept them, create, assign and reassign tasks, see the team\'s tasks, open and approve submitted work, send it back, share it with the client and handle change requests. The weekly report in the admin panel is open to Creative Leads too.' },
            { type: 'api', area: 'API', text: 'Role 3 (Creative Lead) now passes the manager checks that were role 2 only: GET /users/tasks team view and manager alerts, GET /users/tasks/:id manager view, POST /users/assign-task (was 403), GET /manager/assigned-work-requests/issue-assignments manager view, GET /manager/assigned-work-requests/:id division-manager access, /datatable/admin/reports/* (was 403). Lists of a division\'s managers (issue register, dashboard stats, admin creative-manager lookup) include leads; a Creative Manager is preferred when both exist. GET /datatable/admin/edit/creative-manager adds job_role_id.' }
        ]
    },
    {
        version: '1.12.0',
        date: '2026-11-27',
        title: 'Fixes from the live test: projects, changes, delegation, search',
        changes: [
            { type: 'improved', area: 'Projects', text: 'A project now shows "In progress" as soon as the first task or change is started, instead of the next morning.' },
            { type: 'fixed', area: 'Changes', text: 'The file the client attaches to a change request stays the client\'s reference file. Before, once the change was assigned it showed up as the artist\'s output (twice) and could be shared back to the client.' },
            { type: 'fixed', area: 'Delegation', text: 'A manager who receives a delegated task now sees its project in their project list and can open its task list. The manager who delegated it still sees the task in their team list.' },
            { type: 'fixed', area: 'Search', text: 'Searching tasks together with the Overdue filter now returns only matching tasks. Searching changes now works.' },
            { type: 'fixed', area: 'Tasks', text: 'A new task cannot be created with a deadline in the past. The workload count in the assign list no longer counts deleted tasks.' },
            { type: 'fixed', area: 'Security', text: 'Logging out now also ends the session on refresh; the email verification code is no longer sent in the login answer.' },
            { type: 'api', area: 'API', text: 'GET /work-requests/:id: 200 for the request\'s managers (was 404). GET /manager/assigned-work-requests: also projects with a task delegated to the caller; limit=-1 = all rows (was 500). GET /manager/assigned-work-requests/work-request/:id/tasks: allowed for the delegated manager; tasks add status, review, review_stage, task_count, start_date, end_date. GET /manager/assigned-work-requests/user/:id/tasks: workRequest is filled (was always null). GET /users/issues: honours page/limit (limit=-1 = all), adds pagination, supports search, newest first; notification_alert_count over all matches. GET /users/tasks: search is kept with status=overdue; limit=-1 supported; a manager\'s team view also lists tasks of the projects they manage.' },
            { type: 'api', area: 'API', text: 'POST /manager/assigned-work-requests/tasks: 400 for a deadline before today. POST /manager/assigned-work-requests/assign-issue-to-user: the artist gets their own issue_user_assignments row; the requester\'s (PMT) row and files are never reassigned; share-for-client-review and rework never include / delete PMT files. PUT /users/tasks/:id/accept and PUT /users/issues/:id/accept move the project accepted/assigned -> in_progress (history work_started). PUT /users/tasks/:id/accept without start_date starts today (also when the deadline is past). POST /work-requests/pm-approve on an already approved task writes nothing. POST /auth/logout revokes the user\'s refresh tokens; login / refresh / profile no longer return latest_verification_token. History rows now keep real before/after values (pm-approve, rework, change created, project update, defer, delete, update).' }
        ]
    },
    {
        version: '1.11.3',
        date: '2026-11-23',
        title: 'Month follows the end date on Projects and Tasks',
        changes: [
            { type: 'fixed', area: 'Projects', text: 'The Month column on Projects is now the month of the project end date (the same date the Financial Year uses), and "00" while work is still open. Before it was the month the request was raised, so filtering a month also showed projects that ended in other months.' },
            { type: 'fixed', area: 'Tasks', text: 'Filtering the Month column on Tasks (for example "April") now works. Before it always returned no rows.' },
            { type: 'api', area: 'API', text: 'GET /datatable/admin/projectsdetails/data: month = month name of the last end date of the project\'s tasks and changes, \'00\' when fy is \'00\' (was MONTH(work_requests.created_at)). GET /datatable/admin/taskdetails/data: the month column filter compares the month name (DATE_FORMAT(end_date, \'%M\')) instead of MONTH(end_date).' }
        ]
    },
    {
        version: '1.11.2',
        date: '2026-11-23',
        title: 'Pages are always entered when work is submitted',
        changes: [
            { type: 'fixed', area: 'Changes', text: 'When you submit a change request you always enter the number of pages you worked on (at least 1), like on tasks. The number the requester gave when raising the change is no longer used instead.' },
            { type: 'api', area: 'API', text: 'PUT /users/issues/:id/submit: task_count is required (whole number >= 1); 400 when it is missing, as on POST /users/tasks/submit. Before, a missing task_count fell back to the count stored on the change.' }
        ]
    },
    {
        version: '1.11.1',
        date: '2026-11-19',
        title: 'Changes go only to your own artists',
        changes: [
            { type: 'fixed', area: 'Changes', text: 'A manager can no longer assign a change request to the PMT / requester who raised it (this happened when the PMT attached a file). A change is assigned only to an artist of the manager\'s team.' },
            { type: 'fixed', area: 'Changes', text: 'The PMT is no longer shown as the person assigned to a change request when they attached a file. Until the manager assigns an artist the change shows no assignee; the PMT file is still shown with the change.' },
            { type: 'api', area: 'API', text: 'Change objects in the /work-requests, /manager/assigned-work-requests, /users and /issue-register responses no longer list the change\'s requester (requested_by_user_id) in userAssignments / assignedUsers; the requester\'s files are in pmt_documents. PUT /users/issues/:id/accept and /submit return 404 for the change\'s requester.' },
            { type: 'api', area: 'API', text: 'POST /manager/assigned-work-requests/assign-issue-to-user returns 403 when user_id is not a Creative Manager / Lead / User (roles 2, 3, 4) or is the change\'s requested_by_user_id. A PMT attachment row in issue_user_assignments no longer counts as "worked on this task".' }
        ]
    },
    {
        version: '1.11.0',
        date: '2026-11-12',
        title: 'Start and end dates always in the right order',
        changes: [
            { type: 'improved', area: 'Tasks', text: 'When you submit a task or change you can pick its end date. It can be today or earlier, never in the future and never before the start date.' },
            { type: 'fixed', area: 'Changes', text: 'Accepting a change with a wrong start date (for example 31 February) is now refused, like on tasks. A cancelled or rejected change can no longer be accepted.' },
            { type: 'fixed', area: 'Tasks', text: 'Accepting a task or change clears an old end date, so an open item never shows an end date before its start date.' },
            { type: 'fixed', area: 'Changes', text: 'A new change request with an end date before its start date is refused.' },
            { type: 'api', area: 'API', text: 'POST /users/tasks/submit and PUT /users/issues/:id/submit accept an optional end_date (YYYY-MM-DD; default today; 400 when invalid, in the future or before the start date). PUT /users/issues/:id/accept validates start_date strictly (400 for invalid dates) and returns data.start_date as YYYY-MM-DD (was a full timestamp); 400 for cancelled / rejected changes. POST /issue-register/assignment and /work-requests/pm-reject return 400 when start_date / end_date are invalid or end is before start.' }
        ]
    },
    {
        version: '1.10.0',
        date: '2026-11-06',
        title: 'Change requests and delegated tasks fixed',
        changes: [
            { type: 'fixed', area: 'Changes', text: 'A change requested from the PMT review gets the right version: the task is V1, the first change V2, the next V3.' },
            { type: 'fixed', area: 'Projects', text: 'After two or more rounds of changes the project now completes automatically when the last change is approved (the older version no longer stays "in progress").' },
            { type: 'fixed', area: 'Changes', text: 'When a manager cancels a change, the task goes back to the requester as completed and can be approved again (before, the approval was refused).' },
            { type: 'fixed', area: 'Tasks', text: 'When a manager sends a task or change back for rework, its end date is cleared until the artist submits again.' },
            { type: 'improved', area: 'Tasks', text: 'A task given to a manager of another vertical is handled only by that manager: the project manager can still see it but can no longer edit, re-assign or review it.' },
            { type: 'improved', area: 'History', text: 'Manager approve, rework and share steps show the status and review stage in the history; a change approval is recorded once.' },
            { type: 'api', area: 'API', text: 'POST /work-requests/pm-reject accepts an optional version (V2, V3 ...). Manager actions on a delegated task (update, assign-task, review, share, delete, change accept / assign / cancel) return 403/404 for managers other than the delegated one (and Super Admin). New history action approved_with_later_version.' }
        ]
    },
    {
        version: '1.9.0',
        date: '2026-11-06',
        title: 'Project cancellation with clear rules',
        changes: [
            { type: 'new', area: 'Projects', text: 'Cancel project: before confirming you see how many tasks and changes are started, not started, waiting for approval and completed, the list of affected items and who is notified. A reason is required.' },
            { type: 'improved', area: 'Projects', text: 'On cancellation, started work gets the cancellation date as its end date, work that has not started is cancelled without dates, and completed or submitted work keeps its status and dates.' },
            { type: 'improved', area: 'Projects', text: 'Submitted work that is still waiting for review or approval can still be reviewed and approved after the project is cancelled.' },
            { type: 'new', area: 'Emails', text: 'The requester, the project managers and every assigned creative user get an email with the cancellation date, the reason and what happened to each task and change.' },
            { type: 'improved', area: 'Projects', text: 'A cancelled project is read-only: no new tasks, changes, assignments, acceptances, submissions or edits. Its documents and history are kept.' },
            { type: 'improved', area: 'Admin panel', text: 'Cancel project action on Projects and Client requests (Super Admin and the project\'s managers). The history records who cancelled, when, why and every task or change that changed.' },
            { type: 'api', area: 'Manager API', text: 'New GET /manager/assigned-work-requests/:id/cancel-preview returns { project, can_cancel, blockers, cancel_date, summary: { tasks, changes: { in_progress, not_started, pending_approval, completed, closed } }, items[], notify[] }. PUT /:id/cancel now requires body { reason } (5-1000 characters; 400 without it), is allowed for the request\'s managers and Super Admin (404 for others) and adds data (summary, items, email_status) to the old response.' },
            { type: 'api', area: 'API', text: 'Writes on a cancelled project return 400 "This project is cancelled and read-only": task create / update / delete / assign / accept / submit, change create / accept / assign / submit / cancel, manager change_request reviews, PM reject, complete all, project edit / accept / defer, admin edits. Approvals (review approved, share for client review, PM approve) still work.' }
        ]
    },
    {
        version: '1.8.0',
        date: '2026-11-06',
        title: 'See how projects, tasks and changes connect',
        changes: [
            { type: 'new', area: 'Projects', text: 'Opening a project shows a Linked work tree: the project with all its tasks and the number of changes on each. Click a task to see its details and its changes, right in the same panel.' },
            { type: 'new', area: 'Tasks', text: 'Opening a task shows its project and the other tasks of that project; the task is marked and opened with all its change versions (V2, V3 …).' },
            { type: 'new', area: 'Changes', text: 'Opening a change shows the path Project › Task › Change on top, the task it came from with all its versions, and the change marked.' },
            { type: 'improved', area: 'Admin panel', text: 'The Linked work tree scrolls on its own, has Expand all / Collapse all, and the path buttons jump to the project, task or change.' },
            { type: 'api', area: 'Admin API', text: 'New GET /datatable/admin/linked/:kind/:id (kind = project | task | change) returns { focus, project, tasks[ { …, changes[] } ], totals } for the project of that record; deleted tasks and changes are left out. 400 for a bad kind or id, 404 when not found.' }
        ]
    },
    {
        version: '1.7.0',
        date: '2026-11-05',
        title: 'Complete data for every task and change',
        changes: [
            { type: 'improved', area: 'Tasks & Changes', text: 'Submitting a task or a change needs the number of pages (a whole number, at least 1).' },
            { type: 'improved', area: 'Tasks & Changes', text: 'Financial Year is now the financial year of the end date (April to March), on the column, the quick filter and the export. Work that is not finished yet shows 00.' },
            { type: 'improved', area: 'Projects', text: 'Financial Year of a project is the financial year of its last end date (of its tasks and their changes). It shows 00 while the project has no task or any task or change is not finished yet.' },
            { type: 'fixed', area: 'Projects', text: 'Change Count on Projects is the number of change requests raised on the project\'s tasks (before it counted only one kind of history entry and was almost always 0).' },
            { type: 'api', area: 'Admin API', text: 'Tasks / Changes data: `fy` (column and col_exact filter) is computed from tasks.end_date / issue_assignments.end_date instead of the deadline; filter-options `deadline_financial_years` (key name unchanged) now lists the FYs of end dates.' },
            { type: 'fixed', area: 'Changes', text: 'A change accepted for a later start date and finished earlier now starts on the day it is submitted, so its end date is never before its start date.' },
            { type: 'fixed', area: 'Projects', text: '"Complete all" no longer closes cancelled or deleted work, asks for the pages of any task or change that has none, and gives every completed item a start and end date.' },
            { type: 'fixed', area: 'Tasks', text: 'A completed task can no longer be reassigned to someone else (this left old end dates behind). Only completed work can be approved.' },
            { type: 'improved', area: 'Admin panel', text: 'Editing a task, change or project in the admin panel checks the data (real dates, end date not before start date, completed work has dates and pages, a project is completed only when all its work is) and keeps a history of every edit. Fields you do not change are kept as they are.' },
            { type: 'api', area: 'Tasks API', text: 'POST /users/tasks/submit: task_count must be an integer >= 1 (400 otherwise). PUT /users/issues/:issueId/submit: task_count (or the change\'s existing count) must be >= 1; optional start_date (YYYY-MM-DD, not after today); a future start_date on the change is moved to today.' },
            { type: 'api', area: 'Workflow API', text: 'PUT /manager/assigned-work-requests/complete: skips deleted/cancelled/rejected items, 400 listing items without pages, sets valid start/end dates, one transaction (response unchanged). PUT /manager/assigned-work-requests/tasks/:taskId: 400 when reassigning a completed/cancelled/rejected task. POST /work-requests/pm-approve: 400 unless the task / change is completed.' },
            { type: 'api', area: 'Admin API', text: 'PUT /datatable/admin/edit/task|issue/:id: 400 with the reason for invalid status, dates (YYYY-MM-DD, end >= start, completed needs start + end, open items no end) or pages (completed >= 1); 404 for an unknown id; missing fields keep their value; history action admin_updated. PUT /datatable/admin/edit/project/:id: status completed only with >= 1 live task and no open task/change (400); status changes write work_request_history admin_status_changed.' }
        ]
    },
    {
        version: '1.6.0',
        date: '2026-11-05',
        title: 'Master data requests',
        changes: [
            { type: 'new', area: 'Master data', text: 'Managers can raise a change request ("Request a change") for master data: pick the table and what you need, and write a title and details. The Super Admin gets an email (you are in CC) and a popup, and you can follow the status and full history under "My requests".' },
            { type: 'improved', area: 'Master data', text: 'Master data is view-only for managers and shows only the work setup of their department (divisions, request, project, task and change types). Designations and job roles are managed by the Super Admin only.' },
            { type: 'new', area: 'Admin panel', text: 'Super Admin: a popup when managers raise new master data requests, and the number of open requests next to "Master data" in the sidebar.' },
            { type: 'api', area: 'Master data API', text: 'Writes (POST/PUT/DELETE /datatable/admin/master/:entity) are Super Admin only; managers get 403. designation and job_role return 403 for managers, and meta lists only the tables the caller may see. lite lists are always scoped for managers (all=1 is ignored).' },
            { type: 'api', area: 'Requests API', text: 'New: GET /datatable/admin/master/requests (Super Admin all, managers their own; { rows, summary }), GET /datatable/admin/master/requests/:id (with history), POST /datatable/admin/master/requests { entity, action: add|change|remove|other, title, details } (details required; optional target_id must be in the caller\'s scope; the email CCs the requester) (roles 2, 3), PUT /datatable/admin/master/requests/:id { status: in_progress|done|rejected, remark } (Super Admin), GET /datatable/admin/master/requests/alerts and POST .../alerts/seen { last_id } (Super Admin popup).' }
        ]
    },
    {
        version: '1.5.0',
        date: '2026-11-05',
        title: 'Master data, view-only admin panel and What\'s new',
        changes: [
            { type: 'new', area: 'Admin panel', text: 'What\'s new: after every update you see what changed, once. You can read all versions any time under "What\'s new" in the sidebar.' },
            { type: 'new', area: 'Master data', text: 'New "Setup → Master data" page for Super Admin and managers: departments, divisions, designations, job roles, request types, project types, task types and change types, with everything they are linked to. Managers manage only their own department.' },
            { type: 'improved', area: 'Master data', text: 'Linked data stays complete: a request type always has a division, a project type a request type, a task type a project type, a change type a task type, and a designation a department with its job role. Rows that are still in use cannot be deleted (set them inactive instead).' },
            { type: 'improved', area: 'Admin panel', text: 'Only Super Admin and managers can edit or delete client requests, tasks and changes in the admin panel. Everyone else can view, filter and export.' },
            { type: 'fixed', area: 'Tasks', text: 'The manager of the person a task is assigned to can now edit that task (before, only the project\'s manager could, and others got "Task not found").' },
            { type: 'api', area: 'Admin API', text: 'PUT/DELETE /datatable/admin/edit/* and /datatable/admin/delete/* (and their GET helpers and delete preview) now return 403 for roles other than 1, 2, 3.' },
            { type: 'api', area: 'Master data API', text: 'New: GET /datatable/admin/master/meta, GET /datatable/admin/master/:entity (?lite=1, &all=1), GET|PUT|DELETE /datatable/admin/master/:entity/:id, POST /datatable/admin/master/:entity. Entities: department, division, designation, job_role, request_type, project_type, task_type, change_type. Roles 1, 2, 3; managers are limited to their department.' },
            { type: 'api', area: 'Tasks API', text: 'PUT /manager/assigned-work-requests/tasks/:taskId allows every task manager (request manager, delegated manager, the artist\'s manager); changing user_id follows the same own-team rule as task creation (403 otherwise).' },
            { type: 'api', area: 'What\'s new API', text: 'New: GET /datatable/admin/whats-new/data (versions filtered by role, `unseen`, `current`) and POST /datatable/admin/whats-new/seen { version } for any logged-in user, so the user apps can show the same notes.' }
        ]
    },
    {
        version: '1.4.0',
        date: '2026-11-04',
        title: 'Access by team, project list filters and clearer errors',
        changes: [
            { type: 'improved', area: 'Access', text: 'A task is visible only to its project manager(s), its task manager(s) and the artist working on it. A manager gives work to their own team, or delegates it to another Digilabs manager.' },
            { type: 'new', area: 'Projects', text: 'Project lists can be filtered by deadline range, artist and requester, and sorted by date, deadline, status, name or priority.' },
            { type: 'improved', area: 'Projects', text: 'Adding a change or a new task to a completed project re-opens it automatically.' },
            { type: 'improved', area: 'Overview', text: 'Team numbers count only work assigned to the team (not work of other verticals on projects the team manages). Links from the overview open the grids filtered to the same team or person.' },
            { type: 'improved', area: 'Overview', text: 'The People table lists every team member, including inactive users, marked "Inactive".' },
            { type: 'new', area: 'Overview', text: 'New "Overdue tasks" and "Due in 7 days" cards; clicking them opens the Tasks grid with exactly those tasks.' },
            { type: 'new', area: 'Sales activity', text: 'Single sign-on: HO and sales users can open their activities straight from the other app without logging in again.' },
            { type: 'new', area: 'Emails', text: 'Daily reminder to requesters with work waiting for their approval (production only, at most one per day).' },
            { type: 'improved', area: 'Tasks & Changes', text: 'Financial Year is the financial year of the deadline, with a quick filter; "This FY" selects the whole year (1 April to 31 March).' },
            { type: 'fixed', area: 'All', text: 'Errors no longer show technical database messages; you see "Something went wrong. Please try again later."' },
            { type: 'api', area: 'Projects API', text: 'GET /work-requests/my-requests and /work-requests/division/all: new deadline_from, deadline_to, artist_name, artist_id, requester_name, requester_id, sort_by (created_at|requested_at|deadline|status|project_name|priority|id) and order; limit=-1 works; pagination adds total and total_pages.' },
            { type: 'api', area: 'Access API', text: 'GET /users/tasks/:id gives the full view only to task managers; /users/my-team shows team tasks only to manager roles; POST /issue-register/assignment requires the requester or a colleague in the requester\'s division (403).' },
            { type: 'api', area: 'Errors', text: 'Every 5xx response is { success: false, error: "Something went wrong. Please try again later." } and is logged with endpoint, user id and params.' },
            { type: 'api', area: 'Admin API', text: 'Projects, Tasks and Changes data accept `scope` ({team:1} | {division_id} | {user_id}); the Tasks/Changes `fy` filter uses the deadline.' },
            { type: 'api', area: 'Sales activity API', text: 'New: GET /salesusers/sso_check?user_type=ho|sales (Bearer token of the other app) and GET /salesusers/open_activity. The activity list filters on activity.division_id.' }
        ]
    },
    {
        version: '1.3.0',
        date: '2026-11-03',
        title: 'Weekly report, costs and automatic project completion',
        changes: [
            { type: 'new', area: 'Weekly report', text: 'Weekly report in the admin panel for Digilabs managers: client work, initiatives, highlights and notes, and a PowerPoint download.' },
            { type: 'new', area: 'Tasks & Changes', text: 'Change cost and total cost columns; Excel export includes every column, also hidden ones, with numbers as numbers.' },
            { type: 'improved', area: 'Tasks & Changes', text: 'The cards show task pages and change pages (total and completed) for the filtered rows.' },
            { type: 'new', area: 'Tasks & Changes', text: 'Task Manager Vertical filter with the five Digilabs verticals.' },
            { type: 'improved', area: 'Projects', text: 'A project completes automatically once every task and change is approved.' },
            { type: 'fixed', area: 'Changes', text: 'Raising a change request with attachments no longer fails.' },
            { type: 'fixed', area: 'Tasks', text: 'Approving a change request no longer sends its task back to "accepted".' },
            { type: 'api', area: 'Changes API', text: 'POST /issue-register/assignment accepts issue_register_ids as an array, a JSON string, a comma-separated string, a single id or repeated multipart fields; invalid ids return 400 before anything is saved.' },
            { type: 'api', area: 'Approval API', text: 'Approval responses add work_request_completed (task) / data.workRequestCompleted (change).' }
        ]
    },
    {
        version: '1.2.0',
        date: '2026-11-02',
        title: 'New admin panel and team overview',
        changes: [
            { type: 'new', area: 'Admin panel', text: 'New admin panel design with the same columns as the old tables, filter chips, quick filters and light/dark theme.' },
            { type: 'new', area: 'Overview', text: 'Overview for every role: your own and your team\'s projects, tasks, changes and pages, with division and person filters and a People table.' },
            { type: 'improved', area: 'Admin panel', text: 'Feedback, Leaves, Rate card and Raw data are for Super Admin only. Grids open with 25 rows.' },
            { type: 'fixed', area: 'Projects', text: 'The request-to-response TAT column now shows values instead of N/A.' },
            { type: 'api', area: 'Admin API', text: '/datatable/admin/feedback|leaves|master-card|workrequesttasks APIs require role 1 (403 otherwise). GET /datatable/admin/overview/data is scoped by role and accepts division_id and user_id.' }
        ]
    },
    {
        version: '1.1.0',
        date: '2026-10-30',
        title: 'Security for the admin panel',
        changes: [
            { type: 'fixed', area: 'Admin panel', text: 'Text typed into project names, remarks and other fields is always shown as plain text, so it can never run as code in the admin panel.' }
        ]
    },
    {
        version: '1.0.0',
        date: '2026-10-29',
        title: 'Faster, safer D-Map',
        changes: [
            { type: 'improved', area: 'Admin panel', text: 'Admin pages load much faster (task and change details went from about 1 second to a few milliseconds).' },
            { type: 'improved', area: 'Admin panel', text: 'The cards count all filtered rows, not only the visible page, and Excel/CSV export includes every filtered row.' },
            { type: 'improved', area: 'Emails', text: 'Emails are lighter, look right in Outlook and are retried automatically when the mail server is busy.' },
            { type: 'improved', area: 'Access', text: 'Managers can act only on the requests assigned to them, and approvals only by the requester or their division colleagues.' },
            { type: 'fixed', area: 'Tasks', text: 'Tasks scheduled to start on a past date now move to "In progress" automatically.' },
            { type: 'new', area: 'Admin panel', text: 'Filter chips with "Clear all", clickable status cards, and filters kept in the page link so a filtered view can be shared.' },
            { type: 'fixed', area: 'Admin panel', text: 'Raw data search and the Clients TAT filter work again; every Raw data row can be reached by paging.' },
            { type: 'fixed', area: 'Changes', text: 'Change review emails reach the right person, and change lists show the request type, task type and project again.' },
            { type: 'improved', area: 'Tasks', text: 'Creating and assigning tasks checks dates, assignees and team rules, and saves everything together (no half-saved tasks).' },
            { type: 'api', area: 'Admin API', text: 'All /datatable/admin/* data APIs require an access token.' },
            { type: 'api', area: 'Lists API', text: 'GET /manager/assigned-work-requests/issue-assignments and GET /issue-register/assignments support page and limit (limit=-1 = all) and return a pagination object; unknown query parameters are ignored instead of failing.' },
            { type: 'api', area: 'Access API', text: 'History and feedback endpoints of tasks, changes and work requests return 403 to users who cannot see that work request; malformed JSON bodies return 400 instead of 500.' }
        ]
    },
    {
        version: '0.9.0',
        date: '2026-10-28',
        title: 'Admin panel: projects and leaves',
        changes: [
            { type: 'new', area: 'Projects', text: 'The admin Projects table shows the complete project data.' },
            { type: 'improved', area: 'Leaves', text: 'Leaves page updated, with improved date fields and selection.' }
        ]
    }
];

module.exports = { VERSIONS };
