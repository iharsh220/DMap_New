// Creative Lead (job_role 3) has the Creative Manager's rights (owner, 2026-11-30): sees the division's
// requests, accepts, creates / assigns / reassigns tasks, reviews, shares, handles changes, weekly report.
// Run: node scripts/e2e/creative-lead.e2e.js   (API on the local dump copy, see lib.js). For the test the
// local copy's user 51 (Graphic, Milind Shelar - the production lead) is made an active Creative Lead;
// his role, status and divisions are restored at the end. Creates one 'E2E Lead <time>' project.
const { sql, api, check, done, form, today, plus } = require('./lib');
const PMT = 63, LEAD = 51, ARTA = 50, OTHER_ART = 30; // 30 = Video artist (another team)
const MA = 'manager/assigned-work-requests';
const ok = (r) => r.status >= 200 && r.status < 300;

(async () => {
    const [orig] = await sql('select job_role_id, account_status from users where id=?', [LEAD]);
    const origDivs = (await sql('select division_id from user_divisions where user_id=?', [LEAD])).map(d => d.division_id);
    const [graphic] = await sql("select id from division where title='Graphic'");
    await sql('update users set job_role_id=3, account_status=? where id=?', ['active', LEAD]);
    if (!origDivs.includes(graphic.id)) await sql('insert into user_divisions (user_id, division_id, created_at, updated_at) values (?,?,now(),now())', [LEAD, graphic.id]);
    const [art2] = await sql(`select u.id from users u join user_divisions ud on ud.user_id=u.id where ud.division_id=? and u.job_role_id=4 and u.account_status='active' and u.id<>? limit 1`, [graphic.id, ARTA]);
    try {
        const name = 'E2E Lead ' + Date.now();
        // 1. a Graphic request reaches the lead
        let r = await api(PMT, 'POST', 'work-requests', form({ project_name: name, brand: 'E2E', request_type_id: 1, project_id: 1, description: 'E2E creative lead rights test project for the role three check', about_project: { output_devices: ['Print'], target_audience: ['Doctors'] }, priority: 'medium' }));
        check('PMT raises a Graphic request', ok(r), r.status);
        const [wr] = await sql('select id from work_requests where project_name=?', [name]);
        const mgrs = (await sql('select manager_id from work_request_managers where work_request_id=?', [wr.id])).map(m => m.manager_id);
        check('request routed to the lead (work_request_managers)', mgrs.includes(LEAD), JSON.stringify(mgrs));
        r = await api(LEAD, 'GET', `${MA}?page=1&limit=50&status=pending`);
        check('lead sees it in his Requests list', ok(r) && (r.body.data || []).some(w => w.id === wr.id), r.status);
        r = await api(LEAD, 'GET', `${MA}/${wr.id}`);
        check('lead opens the request', r.status === 200, r.status);
        r = await api(LEAD, 'GET', `work-requests/${wr.id}`);
        check('lead GET /work-requests/:id', r.status === 200, r.status);

        // 2. accept + tasks
        r = await api(LEAD, 'PUT', `${MA}/${wr.id}/accept`, {});
        check('lead accepts the project', ok(r), `${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
        r = await api(LEAD, 'GET', `${MA}/${wr.id}/assignable-users`);
        check('lead gets the assign list (his team)', ok(r) && (r.body.data || []).some(u => u.id === ARTA), r.status);
        r = await api(LEAD, 'POST', `${MA}/tasks`, { work_request_id: wr.id, task_name: 'E2E Lead T1', description: 'e2e', request_type_id: 1, task_type_id: 1, assigned_to_ids: [ARTA], deadline: plus(7) });
        check('lead creates a task for his artist', r.status === 201, `${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
        const T1 = r.body.data?.id;
        r = await api(LEAD, 'POST', `${MA}/tasks`, { work_request_id: wr.id, task_name: 'E2E Lead T2', description: 'e2e', request_type_id: 1, task_type_id: 1, assigned_to_ids: [ARTA], deadline: plus(7) });
        const T2 = r.body.data?.id;
        r = await api(LEAD, 'POST', 'users/assign-task', { task_id: T2, user_id: art2.id, work_request_id: wr.id, deadline: plus(8) });
        check('lead reassigns a task (assign-task; was 403 for role 3)', ok(r), `${r.status} ${JSON.stringify(r.body).slice(0, 90)}`);
        r = await api(LEAD, 'POST', `${MA}/tasks`, { work_request_id: wr.id, task_name: 'E2E Lead bad', request_type_id: 1, task_type_id: 1, assigned_to_ids: [OTHER_ART], deadline: plus(7) });
        check('lead still cannot give work to another team\'s artist', r.status === 403, r.status);

        // 3. artist submits, lead reviews
        r = await api(ARTA, 'PUT', `users/tasks/${T1}/accept`, { start_date: today() });
        r = await api(ARTA, 'POST', 'users/tasks/submit', form({ task_id: T1, task_count: 2, work_request_id: wr.id, link: 'https://example.com' }, { documents: 't1.txt' }));
        check('artist submits T1', ok(r), r.status);
        r = await api(LEAD, 'GET', 'users/tasks?page=1&limit=-1');
        check('lead team view (/users/tasks) lists his artists\' tasks', ok(r) && (r.body.data || []).some(t => t.id === T1), r.status);
        const t1n = (r.body.data || []).find(t => t.id === T1);
        check('lead gets the manager review alert on the submitted task', t1n && t1n.notification_alert == 1, t1n?.notification_alert);
        r = await api(LEAD, 'GET', `users/tasks/${T1}`);
        check('lead opens the task (manager full view)', r.status === 200 && JSON.stringify(r.body).includes('E2E Lead T1'), r.status);
        r = await api(LEAD, 'PUT', `${MA}/review`, { task_id: T1, action: 'change_request', comments: 'lead rework' });
        check('lead sends the task back (rework)', ok(r), r.status);
        r = await api(ARTA, 'POST', 'users/tasks/submit', form({ task_id: T1, task_count: 2, work_request_id: wr.id, link: 'https://example.com' }, { documents: 't1b.txt' }));
        r = await api(LEAD, 'PUT', `${MA}/review`, { task_id: T1, action: 'approved' });
        check('lead approves the task', ok(r), r.status);
        r = await api(LEAD, 'POST', `${MA}/share-for-client-review`, { work_request_id: wr.id, task_ids: [T1] });
        check('lead shares with the client', ok(r), r.status);

        // 4. change request handled by the lead
        const [reg] = await sql('select id from issue_register limit 1');
        r = await api(PMT, 'POST', 'issue-register/assignment', { task_id: T1, requested_by_user_id: PMT, assignment_type: 'mod', version: 'V2', description: 'e2e lead change', intimate_client: 1, issue_register_ids: [reg.id], deadline: plus(10) });
        const V2 = r.body.data?.id;
        r = await api(LEAD, 'GET', `${MA}/issue-assignments?page=1&limit=-1&status=m_pending,m_accepted`);
        check('lead sees the change in his Changes list', ok(r) && (r.body.data || []).some(c => c.id === V2), r.status);
        r = await api(LEAD, 'PUT', `${MA}/issue/${V2}/accept`, {});
        check('lead accepts the change', ok(r), r.status);
        r = await api(LEAD, 'POST', `${MA}/assign-issue-to-user`, { issue_assignment_id: V2, user_id: ARTA, deadline: plus(10) });
        check('lead assigns the change to his artist', ok(r), r.status);
        r = await api(LEAD, 'GET', `${MA}/user/${ARTA}/tasks`);
        check('lead opens a team member\'s tasks', ok(r), r.status);
        r = await api(LEAD, 'GET', `${MA}/my-team`);
        check('lead My Team', ok(r), r.status);

        // 5. admin panel: weekly report like a Digilabs manager
        r = await api(LEAD, 'GET', 'datatable/admin/reports/data');
        check('lead opens the weekly report (was 403 for role 3)', r.status === 200, `${r.status} ${JSON.stringify(r.body).slice(0, 80)}`);
        r = await api(ARTA, 'GET', 'datatable/admin/reports/data');
        check('artist still 403 on the weekly report', r.status === 403, r.status);

        console.log(`\nproject ${wr.id}; tasks ${T1}, ${T2}; change ${V2}`);
    } finally {
        await sql('update users set job_role_id=?, account_status=? where id=?', [orig.job_role_id, orig.account_status, LEAD]);
        if (!origDivs.includes(graphic.id)) await sql('delete from user_divisions where user_id=? and division_id=?', [LEAD, graphic.id]);
        console.log(`user ${LEAD} restored to role ${orig.job_role_id} / ${orig.account_status}`);
    }
    await done();
})().catch(async e => { console.error(e); await done(); });
