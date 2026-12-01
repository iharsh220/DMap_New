// "Mark as complete" (PUT /manager/assigned-work-requests/complete), owner's rules of 2026-12-01:
// only the project's manager (or Super Admin) may do it, never the PMT; every live task AND change needs
// pages >= 1, a start date and an end date, end >= start, no date in the future; otherwise 400 with the
// problems, nothing written, and a 'complete_refused' history row; on success every history row names
// who did it. Run: node scripts/e2e/complete-project.e2e.js  (API on the local dump copy, see lib.js).
const { sql, api, check, done, form, today, plus } = require('./lib');
const PMT = 63, CM = 24, ART = 50, OTHER_MGR = 21, ADMIN = 1;
const MA = 'manager/assigned-work-requests';
const ok = (r) => r.status >= 200 && r.status < 300;
const complete = (u, id) => api(u, 'PUT', `${MA}/complete`, { work_request_id: id });

(async () => {
    const name = 'E2E Complete ' + Date.now();
    let r = await api(PMT, 'POST', 'work-requests', form({ project_name: name, brand: 'E2E', request_type_id: 1, project_id: 1, description: 'E2E mark as complete rules test project for the manager check', about_project: { output_devices: ['Print'], target_audience: ['Doctors'] }, priority: 'medium' }));
    const [wr] = await sql('select id from work_requests where project_name=?', [name]);
    await api(CM, 'PUT', `${MA}/${wr.id}/accept`, {});
    const mk = async (n) => (await api(CM, 'POST', `${MA}/tasks`, { work_request_id: wr.id, task_name: n, description: 'e2e', request_type_id: 1, task_type_id: 1, assigned_to_ids: [ART], deadline: plus(7) })).body.data?.id;
    const T1 = await mk('E2E C T1'); const T2 = await mk('E2E C T2');
    await api(ART, 'PUT', `users/tasks/${T1}/accept`, { start_date: today() });
    r = await api(ART, 'POST', 'users/tasks/submit', form({ task_id: T1, task_count: 2, work_request_id: wr.id, link: 'https://example.com' }, { documents: 'c1.txt' }));
    check('setup: T1 submitted (pages + dates), T2 not started', ok(r) && T1 && T2, r.status);
    const [cmUser] = await sql('select name from users where id=?', [CM]);

    // ---- who may do it
    r = await complete(PMT, wr.id);
    check('PMT (requester) cannot mark the project complete -> 403', r.status === 403, `${r.status} ${r.body.error}`);
    r = await complete(ART, wr.id);
    check('artist cannot -> 403', r.status === 403, r.status);
    r = await complete(OTHER_MGR, wr.id);
    check('manager of another project cannot -> 403', r.status === 403, `${r.status} ${r.body.error}`);

    // ---- validation of tasks
    const wrStatus = async () => (await sql('select status from work_requests where id=?', [wr.id]))[0].status;
    r = await complete(CM, wr.id);
    check('T2 without pages / start / end -> 400 naming every problem', r.status === 400 && r.body.error.includes(`#${T2}`) && /pages missing/.test(r.body.error) && /start date missing/.test(r.body.error) && /end date missing/.test(r.body.error) && Array.isArray(r.body.problems), `${r.status} ${r.body.error}`);
    check('refused: project not completed', (await wrStatus()) !== 'completed');
    const [ref] = await sql("select * from work_request_history where work_request_id=? and action='complete_refused' order by id desc limit 1", [wr.id]);
    check('refused attempt logged with the manager name and the problems', ref && ref.actor_id === CM && ref.actor_name === cmUser.name && JSON.stringify(ref.changes).includes(`#${T2}`) && ref.comments.includes(cmUser.name), JSON.stringify({ a: ref?.actor_name, c: ref?.comments }));

    await sql('update tasks set task_count=2, start_date=?, end_date=? where id=?', [plus(-3), plus(-5), T2]);
    r = await complete(CM, wr.id);
    check('T2 end date before start date -> 400', r.status === 400 && /before start date/.test(r.body.error), `${r.status} ${r.body.error}`);
    await sql('update tasks set start_date=?, end_date=? where id=?', [plus(-3), plus(2), T2]);
    r = await complete(CM, wr.id);
    check('T2 end date in the future -> 400', r.status === 400 && /end date .* is in the future/.test(r.body.error), `${r.status} ${r.body.error}`);
    await sql('update tasks set start_date=?, end_date=? where id=?', [plus(3), plus(3), T2]);
    r = await complete(CM, wr.id);
    check('T2 start date in the future -> 400', r.status === 400 && /start date .* is in the future/.test(r.body.error), `${r.status} ${r.body.error}`);
    await sql('update tasks set task_count=0, start_date=?, end_date=? where id=?', [plus(-3), plus(-1), T2]);
    r = await complete(CM, wr.id);
    check('T2 with 0 pages -> 400', r.status === 400 && /pages missing/.test(r.body.error), `${r.status} ${r.body.error}`);
    await sql('update tasks set task_count=2 where id=?', [T2]);

    // ---- validation of changes (issue_assignments)
    await api(CM, 'PUT', `${MA}/review`, { task_id: T1, action: 'approved' });
    await api(CM, 'POST', `${MA}/share-for-client-review`, { work_request_id: wr.id, task_ids: [T1] });
    const [reg] = await sql('select id from issue_register limit 1');
    r = await api(PMT, 'POST', 'issue-register/assignment', { task_id: T1, requested_by_user_id: PMT, assignment_type: 'mod', version: 'V2', description: 'e2e', intimate_client: 1, issue_register_ids: [reg.id], deadline: plus(5) });
    const V2 = r.body.data?.id;
    r = await complete(CM, wr.id);
    check('change V2 without pages / dates -> 400 naming the change', r.status === 400 && r.body.error.includes(`change #${V2}`) && /end date missing/.test(r.body.error), `${r.status} ${r.body.error}`);
    await sql('update issue_assignments set task_count=1, start_date=?, end_date=? where id=?', [plus(-2), plus(-4), V2]);
    r = await complete(CM, wr.id);
    check('change V2 end before start -> 400', r.status === 400 && r.body.error.includes(`change #${V2}`) && /before start date/.test(r.body.error), `${r.status} ${r.body.error}`);
    check('still nothing written', (await wrStatus()) !== 'completed' && (await sql('select status from tasks where id=?', [T2]))[0].status !== 'completed');

    // ---- success
    await sql('update issue_assignments set start_date=?, end_date=? where id=?', [plus(-2), plus(-1), V2]);
    const [t2before] = await sql('select status, review, review_stage from tasks where id=?', [T2]);
    r = await complete(CM, wr.id);
    check('all valid -> 200, response fields unchanged', r.status === 200 && r.body.success && 'tasks_updated' in r.body.data && 'issues_updated' in r.body.data && 'work_request_updated' in r.body.data, `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
    check('project completed', (await wrStatus()) === 'completed');
    const [t2] = await sql('select status, review, review_stage, start_date, end_date from tasks where id=?', [T2]);
    check('T2 completed with ITS OWN dates (not today)', t2.status === 'completed' && t2.start_date === plus(-3) && t2.end_date === plus(-1), JSON.stringify(t2));
    const [v2] = await sql('select status, start_date, end_date from issue_assignments where id=?', [V2]);
    check('V2 completed with its own dates', v2.status === 'completed' && v2.start_date === plus(-2) && v2.end_date === plus(-1), JSON.stringify(v2));
    const [wh] = await sql("select * from work_request_history where work_request_id=? and action='completed' order by id desc limit 1", [wr.id]);
    check('project history: status before -> completed, by the manager (id + name in actor and comments)', wh && wh.new_status === 'completed' && wh.previous_status && wh.previous_status !== 'completed' && wh.actor_id === CM && wh.actor_name === cmUser.name && wh.comments.includes(cmUser.name) && JSON.stringify(wh.changes).includes('completed_by'), JSON.stringify({ ps: wh?.previous_status, n: wh?.actor_name, c: wh?.comments }));
    const [th] = await sql("select * from task_history where task_id=? and action='completed' order by id desc limit 1", [T2]);
    check('task history: status / review / stage before -> after, by the manager', th && th.previous_status === t2before.status && th.new_status === 'completed' && th.previous_review_stage === t2before.review_stage && th.new_review_stage === 'final_approved' && th.new_review === 'approved' && th.actor_name === cmUser.name, JSON.stringify({ ps: th?.previous_status, prs: th?.previous_review_stage, n: th?.actor_name }));
    const [ih] = await sql("select * from issue_history where issue_assignment_id=? and action='completed' order by id desc limit 1", [V2]);
    check('change history: before -> after, by the manager', ih && ih.new_status === 'completed' && ih.new_review_stage === 'final_approved' && ih.previous_status && ih.actor_name === cmUser.name, JSON.stringify({ ps: ih?.previous_status, n: ih?.actor_name }));
    r = await complete(CM, wr.id);
    check('marking a completed project again -> 400', r.status === 400 && /already completed/.test(r.body.error), `${r.status} ${r.body.error}`);

    // ---- Super Admin may do it too
    const name2 = name + ' SA';
    await api(PMT, 'POST', 'work-requests', form({ project_name: name2, brand: 'E2E', request_type_id: 1, project_id: 1, description: 'E2E mark as complete rules test project for the super admin', about_project: { output_devices: ['Print'], target_audience: ['Doctors'] }, priority: 'medium' }));
    const [wr2] = await sql('select id from work_requests where project_name=?', [name2]);
    await api(CM, 'PUT', `${MA}/${wr2.id}/accept`, {});
    const T3 = (await api(CM, 'POST', `${MA}/tasks`, { work_request_id: wr2.id, task_name: 'E2E C T3', request_type_id: 1, task_type_id: 1, assigned_to_ids: [ART], deadline: plus(7) })).body.data?.id;
    await sql('update tasks set task_count=1, start_date=?, end_date=? where id=?', [plus(-2), plus(-1), T3]);
    r = await complete(ADMIN, wr2.id);
    check('Super Admin can mark a valid project complete', ok(r), `${r.status} ${JSON.stringify(r.body).slice(0, 100)}`);

    console.log(`\nprojects ${wr.id}, ${wr2.id}; tasks ${T1}, ${T2}, ${T3}; change ${V2}`);
    await done();
})().catch(async e => { console.error(e); await done(); });
