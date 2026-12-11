// Work report (admin panel, Reports → Work Report) access rules, on a LOCAL dump copy only:
//   everyone adds / edits / deletes only their own entries; managers (roles 2, 3) also view, add (for a
//   team member), edit and delete their team's entries (?view=team: themselves + people sharing one of
//   their divisions); Super Admin views every entry, edits and deletes any, and adds for anyone (picks
//   the vertical, an employee of it and one of its task types). Removes every entry it creates.
// Run: DB_HOST=127.0.0.1 DB_PORT=13306 DB_USER=root DB_PASSWORD= DB_NAME=dmap node scripts/e2e/work-report.e2e.js
const { sql, api, check, done, today } = require('./lib');

const ADMIN = 1, MANAGER = 24, ARTIST = 50, OTHER_MANAGER = 31, OTHER_ARTIST = 66;
const R = 'datatable/admin/work-report/';
const created = [];

const entry = async (userId, extra = {}) => {
    const opts = (await api(userId, 'GET', R + 'options')).body.data;
    const division = opts.divisions[0];
    const task = opts.taskTypes.find(t => t.division_id === division.id);
    return {
        division_id: division.id, task_type_id: task.id, work_name: 'E2E work ' + userId, work_type: 'Task',
        start_date: today(), end_date: today(), no_of_work: 2, status: 'Ongoing', remark: '', ...extra
    };
};
const add = async (userId) => {
    const r = await api(userId, 'POST', R + 'data', await entry(userId));
    if (r.body?.data?.id) created.push(r.body.data.id);
    return r;
};
const ids = r => (r.body.data || []).map(x => x.id);

(async () => {
    try {
        // options
        const mOpts = (await api(MANAGER, 'GET', R + 'options')).body.data;
        const aOpts = (await api(ARTIST, 'GET', R + 'options')).body.data;
        const adOpts = (await api(ADMIN, 'GET', R + 'options')).body.data;
        check('manager options: manager flag + team list', mOpts.manager === true && Array.isArray(mOpts.team) && mOpts.team.some(u => u.id === ARTIST));
        check('manager team includes the manager', mOpts.team.some(u => u.id === MANAGER));
        check('artist options: not manager, no team', aOpts.manager === false && aOpts.team === undefined);
        check('admin options: admin, no team, report filter lists', adOpts.admin === true && adOpts.manager === false && Array.isArray(adOpts.reportEmployees));

        // create
        const a = await add(ARTIST);
        check('artist adds own entry (201)', a.status === 201 && a.body.data.user_id === ARTIST, a.status);
        const m = await add(MANAGER);
        check('manager adds own entry (201)', m.status === 201 && m.body.data.user_id === MANAGER, m.status);
        const o = await add(OTHER_ARTIST);
        check('other-division artist adds own entry (201)', o.status === 201, o.status);
        const artistDivision = (await sql('SELECT division_id FROM user_divisions WHERE user_id = ? ORDER BY id LIMIT 1', [ARTIST]))[0].division_id;
        const adminTask = adOpts.taskTypes.find(t => t.division_id === artistDivision);
        const adminBody = { division_id: artistDivision, task_type_id: adminTask.id, work_name: 'E2E by admin', work_type: 'Task',
            start_date: today(), end_date: today(), no_of_work: 1, status: 'Upcoming', remark: '' };
        check('admin options list employees per vertical', adOpts.employees.some(u => u.id === ARTIST && u.division_id === artistDivision));
        const adm = await api(ADMIN, 'POST', R + 'data', { ...adminBody, user_id: ARTIST });
        if (adm.body?.data?.id) created.push(adm.body.data.id);
        const artistName0 = (await sql('SELECT name FROM users WHERE id = ?', [ARTIST]))[0].name.trim();
        check('Super Admin adds for an employee of the chosen vertical', adm.status === 201 && adm.body.data.user_id === ARTIST
            && adm.body.data.division_id === artistDivision && adm.body.data.employee_name === artistName0, adm.status);
        const admNoUser = await api(ADMIN, 'POST', R + 'data', adminBody);
        check('Super Admin without employee → 400', admNoUser.status === 400, admNoUser.status);
        const admWrong = await api(ADMIN, 'POST', R + 'data', { ...adminBody, user_id: OTHER_ARTIST });
        if (admWrong.body?.data?.id) created.push(admWrong.body.data.id);
        check('Super Admin: employee not in that vertical → 400', admWrong.status === 400, admWrong.status);
        const admBadTask = await api(ADMIN, 'POST', R + 'data', { ...adminBody, user_id: ARTIST, task_type_id: adOpts.taskTypes.find(t => t.division_id !== artistDivision && !adOpts.taskTypes.some(x => x.division_id === artistDivision && x.id === t.id)).id });
        if (admBadTask.body?.data?.id) created.push(admBadTask.body.data.id);
        check('Super Admin: task type of another vertical → 400', admBadTask.status === 400, admBadTask.status);
        const spoof = await api(ARTIST, 'POST', R + 'data', { ...(await entry(ARTIST)), user_id: MANAGER });
        if (spoof.body?.data?.id) created.push(spoof.body.data.id);
        check('user_id in the body is ignored (entry stays the caller\'s)', spoof.status === 201 && spoof.body.data.user_id === ARTIST);
        const bad = await api(ARTIST, 'POST', R + 'data', await entry(ARTIST, { end_date: '2000-01-01' }));
        check('end before start → 400', bad.status === 400, bad.status);
        const zero = await api(ARTIST, 'POST', R + 'data', await entry(ARTIST, { no_of_work: 0 }));
        check('0 pages → 400', zero.status === 400, zero.status);

        const aId = a.body.data.id, mId = m.body.data.id, oId = o.body.data.id;

        // manager adds for a team member
        check('manager options: verticalTeam = members of the manager\'s vertical, without the manager',
            mOpts.verticalTeam.some(u => u.id === ARTIST) && !mOpts.verticalTeam.some(u => u.id === MANAGER) && !mOpts.verticalTeam.some(u => u.id === OTHER_ARTIST));
        const forArtist = await api(MANAGER, 'POST', R + 'data', await entry(MANAGER, { user_id: ARTIST, work_name: 'E2E by manager for artist' }));
        if (forArtist.body?.data?.id) created.push(forArtist.body.data.id);
        const artistName = (await sql('SELECT name FROM users WHERE id = ?', [ARTIST]))[0].name.trim();
        check('manager adds for a team member: owner + name = member, vertical = manager\'s',
            forArtist.status === 201 && forArtist.body.data.user_id === ARTIST && forArtist.body.data.employee_name === artistName && forArtist.body.data.division_id === mOpts.divisions[0].id, forArtist.status);
        const forOther = await api(MANAGER, 'POST', R + 'data', await entry(MANAGER, { user_id: OTHER_ARTIST }));
        if (forOther.body?.data?.id) created.push(forOther.body.data.id);
        check('manager cannot add for someone outside the team (400)', forOther.status === 400, forOther.status);
        const forOwn = (await api(ARTIST, 'GET', R + 'data?limit=200'));
        check('the member sees the entry the manager added', ids(forOwn).includes(forArtist.body.data.id));

        // lists
        const own = await api(ARTIST, 'GET', R + 'data?limit=200');
        check('artist list = only own entries', own.status === 200 && own.body.data.every(r => r.user_id === ARTIST) && ids(own).includes(aId));
        const artistTeam = await api(ARTIST, 'GET', R + 'data?view=team');
        check('artist team view → 403', artistTeam.status === 403, artistTeam.status);
        const mine = await api(MANAGER, 'GET', R + 'data?limit=200');
        check('manager "My entries" = only own', mine.body.data.every(r => r.user_id === MANAGER) && ids(mine).includes(mId));
        const team = await api(MANAGER, 'GET', R + 'data?view=team&limit=200');
        check('manager "Team entries" shows the team artist\'s entry', team.status === 200 && ids(team).includes(aId));
        check('manager team view includes own entry, not other divisions', ids(team).includes(mId) && !ids(team).includes(oId));
        const teamOne = await api(MANAGER, 'GET', R + 'data?view=team&user_id=' + ARTIST);
        check('team view filtered to one member', teamOne.status === 200 && teamOne.body.data.every(r => r.user_id === ARTIST));
        const teamOut = await api(MANAGER, 'GET', R + 'data?view=team&user_id=' + OTHER_ARTIST);
        check('team view of a non-member → 400', teamOut.status === 400, teamOut.status);
        const teamExact = await api(MANAGER, 'GET', R + 'data?view=team&col_exact=' + encodeURIComponent(JSON.stringify({ user_id: [OTHER_ARTIST] })));
        check('team column filter cannot reach outside the team', teamExact.status === 200 && teamExact.body.data.length === 0);
        const other = await api(OTHER_MANAGER, 'GET', R + 'data?view=team&limit=200');
        check('another division\'s manager does not see the artist', !ids(other).includes(aId));
        const all = await api(ADMIN, 'GET', R + 'data?limit=-1');
        check('Super Admin sees every entry', [aId, mId, oId].every(id => ids(all).includes(id)));

        // edit
        const body = await entry(ARTIST, { work_name: 'E2E edited by artist', no_of_work: 5 });
        delete body.division_id;
        const e1 = await api(ARTIST, 'PUT', R + 'data/' + aId, body);
        check('artist edits own entry', e1.status === 200 && (await sql('SELECT work_name, no_of_work FROM work_reports WHERE id = ?', [aId]))[0].no_of_work === 5);
        const e2 = await api(MANAGER, 'PUT', R + 'data/' + aId, { ...body, work_name: 'E2E edited by manager' });
        const afterManager = (await sql('SELECT user_id, work_name FROM work_reports WHERE id = ?', [aId]))[0];
        check('manager edits a team member\'s entry; owner unchanged', e2.status === 200 && afterManager.work_name === 'E2E edited by manager' && afterManager.user_id === ARTIST, e2.status);
        const e2b = await api(OTHER_MANAGER, 'PUT', R + 'data/' + aId, { ...body, work_name: 'hijack' });
        check('another division\'s manager cannot edit it (404)', e2b.status === 404, e2b.status);
        const e2c = await api(ARTIST, 'PUT', R + 'data/' + mId, { ...(await entry(MANAGER)), division_id: undefined, work_name: 'hijack' });
        check('artist cannot edit the manager\'s entry (404)', e2c.status === 404, e2c.status);
        const e3 = await api(ADMIN, 'PUT', R + 'data/' + aId, { ...body, work_name: 'E2E edited by admin', status: 'Completed' });
        const afterAdmin = (await sql('SELECT user_id, work_name, status, employee_name FROM work_reports WHERE id = ?', [aId]))[0];
        check('Super Admin edits any entry; owner unchanged', e3.status === 200 && afterAdmin.work_name === 'E2E edited by admin' && afterAdmin.status === 'Completed' && afterAdmin.user_id === ARTIST, e3.status);
        const e4 = await api(ADMIN, 'PUT', R + 'data/' + aId, { ...body, division_id: 999 });
        check('vertical cannot change on edit (400)', e4.status === 400, e4.status);

        // delete
        const d0 = await api(OTHER_MANAGER, 'DELETE', R + 'data/' + aId);
        check('another division\'s manager cannot delete it (404)', d0.status === 404, d0.status);
        const d1 = await api(MANAGER, 'DELETE', R + 'data/' + forArtist.body.data.id);
        check('manager deletes a team member\'s entry', d1.status === 200, d1.status);
        const d2 = await api(ARTIST, 'DELETE', R + 'data/' + mId);
        check('artist cannot delete someone else\'s entry (404)', d2.status === 404, d2.status);
        const d3 = await api(ADMIN, 'DELETE', R + 'data/' + oId);
        check('Super Admin deletes any entry', d3.status === 200 && !(await sql('SELECT id FROM work_reports WHERE id = ?', [oId])).length);
        const d4 = await api(MANAGER, 'DELETE', R + 'data/' + mId);
        check('manager deletes own entry', d4.status === 200);

        // Operational work type (everyone) and Operational vertical (Super Admin)
        const expectedOperationalTaskTypes = [
            'Meeting', 'MIS Report Creation', 'PPT Creation', 'R&D', 'Coordination',
            'Planning', 'Booking', 'Calling & Follow-up', 'Presentation', 'Approvals',
            'Vendor Management', 'Research & Development', 'Training & Learning',
            'Knowledge Transfer', 'Installation & SetupTesting', 'Orientation',
            'Event Management', 'MIS & Report', 'Follow-up', 'Billing'
        ];
        check('options: work types incl. Operational + its task types', JSON.stringify(aOpts.workTypes) === '["Task","Changes","Operational"]'
            && JSON.stringify(aOpts.operationalTaskTypes) === JSON.stringify(expectedOperationalTaskTypes));
        const opBody = { ...(await entry(ARTIST)), work_type: 'Operational', task_type: 'R&D', work_name: 'E2E operational by artist' };
        delete opBody.task_type_id;
        const op1 = await api(ARTIST, 'POST', R + 'data', opBody);
        if (op1.body?.data?.id) created.push(op1.body.data.id);
        check('artist adds an Operational entry (own vertical, task type R&D, no task type id)', op1.status === 201
            && op1.body.data.task_type === 'R&D' && op1.body.data.task_type_id === null && op1.body.data.division_id === aOpts.divisions[0].id, op1.status);
        const opBad = await api(ARTIST, 'POST', R + 'data', { ...opBody, task_type: 'Brochure' });
        check('Operational with a task type outside the list → 400', opBad.status === 400, opBad.status);
        const opVert = await api(ARTIST, 'POST', R + 'data', { ...opBody, division_id: 'operational' });
        if (opVert.body?.data?.id) created.push(opVert.body.data.id);
        check('non-admin cannot use the Operational vertical (400)', opVert.status === 400, opVert.status);
        const opMgr = await api(MANAGER, 'POST', R + 'data', { ...opBody, division_id: mOpts.divisions[0].id, user_id: ARTIST, task_type: 'Meeting' });
        if (opMgr.body?.data?.id) created.push(opMgr.body.data.id);
        check('manager adds an Operational entry for a team member', opMgr.status === 201 && opMgr.body.data.user_id === ARTIST && opMgr.body.data.task_type === 'Meeting', opMgr.status);
        const adOp = await api(ADMIN, 'POST', R + 'data', { ...opBody, division_id: 'operational', user_id: OTHER_ARTIST, task_type: 'Coordination' });
        if (adOp.body?.data?.id) created.push(adOp.body.data.id);
        check('Super Admin: Operational vertical + work type, any Digilabs employee', adOp.status === 201 && adOp.body.data.division_id === null
            && adOp.body.data.vertical === 'Operational' && adOp.body.data.user_id === OTHER_ARTIST && adOp.body.data.task_type === 'Coordination', adOp.status);
        const outsider = (await sql(`SELECT u.id FROM users u WHERE u.account_status = 'active' AND u.department_id <> 9 AND u.id <> 1
            AND NULLIF(TRIM(u.name), '') IS NOT NULL ORDER BY u.id LIMIT 1`))[0].id;
        check('admin options: activeUsers = every active user', adOpts.activeUsers.some(u => u.id === outsider)
            && (await sql("SELECT COUNT(*) n FROM users WHERE account_status = 'active' AND NULLIF(TRIM(name), '') IS NOT NULL"))[0].n === adOpts.activeUsers.length);
        const adOut = await api(ADMIN, 'POST', R + 'data', { ...opBody, division_id: 'operational', user_id: outsider, task_type: 'Meeting' });
        if (adOut.body?.data?.id) created.push(adOut.body.data.id);
        check('Super Admin: Operational vertical for an active user outside Digilabs', adOut.status === 201 && adOut.body.data.user_id === outsider, adOut.status);
        const inactiveAny = (await sql("SELECT id FROM users WHERE account_status <> 'active' LIMIT 1"))[0];
        if (inactiveAny) {
            const adIn = await api(ADMIN, 'POST', R + 'data', { ...opBody, division_id: 'operational', user_id: inactiveAny.id, task_type: 'Meeting' });
            if (adIn.body?.data?.id) created.push(adIn.body.data.id);
            check('Super Admin: Operational vertical refuses an inactive user (400)', adIn.status === 400, adIn.status);
        }
        const anyTask = adOpts.taskTypes.find(t => t.division_id !== artistDivision);
        const adOpTask = await api(ADMIN, 'POST', R + 'data', { ...adminBody, division_id: 'operational', user_id: ARTIST, work_type: 'Task', task_type_id: anyTask.id });
        if (adOpTask.body?.data?.id) created.push(adOpTask.body.data.id);
        check('Super Admin: Operational vertical + work type Task, any Digilabs task type', adOpTask.status === 201 && adOpTask.body.data.division_id === null && adOpTask.body.data.task_type_id === anyTask.id, adOpTask.status);
        const opEdit = await api(ARTIST, 'PUT', R + 'data/' + op1.body.data.id, { ...opBody, division_id: undefined, work_type: 'Task', task_type_id: (await entry(ARTIST)).task_type_id });
        check('owner switches an Operational entry to Task', opEdit.status === 200 && (await sql('SELECT task_type_id FROM work_reports WHERE id = ?', [op1.body.data.id]))[0].task_type_id !== null, opEdit.status);
        const fOp = await api(ADMIN, 'GET', R + 'data?limit=-1&col_exact=' + encodeURIComponent(JSON.stringify({ division_id: ['operational'] })));
        check('filter vertical = Operational → only entries without a vertical', fOp.status === 200 && ids(fOp).includes(adOp.body.data.id) && fOp.body.data.every(r => r.division_id === null));
        const fTask = await api(ADMIN, 'GET', R + 'data?limit=-1&col_exact=' + encodeURIComponent(JSON.stringify({ task_type: ['Meeting'], work_type: ['Operational'] })));
        check('filter task type / work type by name', fTask.status === 200 && ids(fTask).includes(opMgr.body.data.id) && fTask.body.data.every(r => r.task_type === 'Meeting' && r.work_type === 'Operational'));

        // inactive users are never offered and no entry can be added for them
        const inactive = (await sql(`SELECT u.id, ud.division_id FROM users u JOIN user_divisions ud ON ud.user_id = u.id
            JOIN division d ON d.id = ud.division_id WHERE u.account_status <> 'active' AND d.department_id = 9 LIMIT 1`))[0];
        if (inactive) {
            check('inactive user not in admin employee list', !adOpts.employees.some(u => u.id === inactive.id));
            const t = adOpts.taskTypes.find(x => x.division_id === inactive.division_id);
            const r = t ? await api(ADMIN, 'POST', R + 'data', { ...adminBody, division_id: inactive.division_id, task_type_id: t.id, user_id: inactive.id }) : { status: 400 };
            if (r.body?.data?.id) created.push(r.body.data.id);
            check('Super Admin cannot add for an inactive user (400)', r.status === 400, r.status);
        }
        check('manager verticalTeam has only active users', (await sql('SELECT COUNT(*) n FROM users WHERE account_status <> \'active\' AND id IN (?)', [mOpts.verticalTeam.map(u => u.id).concat(0)]))[0].n === 0);

        // audit log (work_report_history)
        const log = async id => sql('SELECT * FROM work_report_history WHERE report_id = ? ORDER BY id', [id]);
        const la = await log(aId);
        check('log: artist created own entry', la[0] && la[0].action === 'created' && la[0].actor_user_id === ARTIST && la[0].entry_user_id === ARTIST && !la[0].on_behalf && la[0].previous_data === null);
        const byManager = la.find(r => r.action === 'updated' && r.actor_user_id === MANAGER);
        check('log: manager\'s edit of the artist\'s entry, on behalf, with changed fields only', byManager && byManager.entry_user_id === ARTIST && byManager.on_behalf === 1
            && JSON.stringify(Object.keys(JSON.parse(byManager.changes))) === JSON.stringify(['work_name']) && byManager.actor_role);
        const byAdmin = la.find(r => r.action === 'updated' && r.actor_user_id === ADMIN);
        check('log: admin\'s edit recorded with before / after', byAdmin && JSON.parse(byAdmin.changes).status.to === 'Completed' && JSON.parse(byAdmin.previous_data).work_name === 'E2E edited by manager');
        const lAdm = await log(adm.body.data.id);
        check('log: admin created an entry for the artist (on behalf)', lAdm[0]?.action === 'created' && lAdm[0].actor_user_id === ADMIN && lAdm[0].entry_user_id === ARTIST && lAdm[0].on_behalf === 1);
        const lMgr = await log(forArtist.body.data.id);
        check('log: manager created + deleted the team member\'s entry', lMgr.map(r => r.action).join() === 'created,deleted' && lMgr.every(r => r.actor_user_id === MANAGER && r.entry_user_id === ARTIST)
            && JSON.parse(lMgr[1].previous_data).work_name === 'E2E by manager for artist' && lMgr[1].next_data === null);
        check('log links: live entry rows linked, deleted entry rows NULL but report_id kept',
            la.every(r => r.work_report_id === aId && r.report_id === aId) && lMgr.every(r => r.work_report_id === null && r.report_id === forArtist.body.data.id));
        const lo = await log(oId);
        check('log: admin deleted the other artist\'s entry', lo.at(-1)?.action === 'deleted' && lo.at(-1).actor_user_id === ADMIN && lo.at(-1).entry_user_id === OTHER_ARTIST);
        const sameSave = await api(ARTIST, 'PUT', R + 'data/' + aId, { ...body, work_name: 'E2E edited by admin', status: 'Completed' });
        const lb = await log(aId);
        check('log: a save without changes writes no row', sameSave.status === 200 && lb.length === la.length, [la.length, lb.length]);
        const refused = await log(admWrong.body?.data?.id || 0);
        check('log: refused requests write nothing', refused.length === 0);

        // pivot report (Super Admin): 3 sheets, period by end date, validation, access
        const pv = await api(ADMIN, 'GET', R + 'export-pivot?pivot_from=' + today() + '&pivot_to=' + today());
        check('pivot report: admin 200', pv.status === 200, pv.status);
        {
            // the file holds 2 real Excel PivotTables on one cache built from "Overall data"
            const { tokenFor, API } = require('./lib');
            const file = await fetch(API + R + 'export-pivot?pivot_from=' + today() + '&pivot_to=' + today(),
                { headers: { Authorization: 'Bearer ' + await tokenFor(ADMIN) } });
            const bytes = Buffer.from(await file.arrayBuffer());
            const zip = file.status === 200 ? await require('jszip').loadAsync(bytes) : { file: () => null };
            const def = await zip.file('xl/pivotCache/pivotCacheDefinition1.xml')?.async('string');
            check('pivot report: real pivot cache (source Overall data, refresh on open) + 2 pivot tables',
                file.status === 200 && /worksheetSource ref="A1:N\d+" sheet="Overall data"/.test(def || '') && /refreshOnLoad="1"/.test(def || '')
                && !!zip.file('xl/pivotTables/pivotTable1.xml') && !!zip.file('xl/pivotTables/pivotTable2.xml'));
        }
        check('pivot report: bad period / more than a year 400, manager / artist 403',
            (await api(ADMIN, 'GET', R + 'export-pivot?pivot_from=2000-01-01&pivot_to=2099-12-31')).status === 400 &&
            (await api(ADMIN, 'GET', R + 'export-pivot?pivot_from=2026-12-09&pivot_to=2026-12-01')).status === 400
            && (await api(MANAGER, 'GET', R + 'export-pivot?pivot_from=' + today())).status === 403
            && (await api(ARTIST, 'GET', R + 'export-pivot?pivot_from=' + today())).status === 403);
        {
            const { summarise } = require('../../services/workReportPivot');
            const entries = [
                { vertical: 'Graphic', user_id: 1, employee_name: 'A', work_type: 'Task', status: 'Completed', no_of_work: 3 },
                { vertical: 'Graphic', user_id: 1, employee_name: 'A', work_type: 'Changes', status: 'Ongoing', no_of_work: 2 },
                { vertical: 'Operational', user_id: 3, employee_name: 'C', work_type: 'Operational', status: 'Completed', no_of_work: 4 }
            ];
            const roster = [{ id: 1, name: 'A', vertical: 'Graphic' }, { id: 2, name: 'B', vertical: 'Graphic' }, { id: 4, name: 'D', vertical: 'Video' }];
            const d = summarise(entries, roster, ['Graphic', 'Video'], new Set([4]));
            const g = d.format.find(x => x.vertical === 'Graphic').people;
            check('pivot summary: pages per work type / status, members without work = 0, absent flagged, Operational last',
                g[0].total === 5 && g[0].type.Task === 3 && g[0].status.Ongoing === 2 && g[1].name === 'B' && g[1].total === 0
                && d.format.find(x => x.vertical === 'Video').people[0].absent === true && d.format.at(-1).vertical === 'Operational'
                && JSON.stringify(d.statuses) === '["Completed","Ongoing"]');
        }

        // export: everyone, scoped like the list (checked through the list with limit=-1, which CSV uses)
        const x1 = await api(MANAGER, 'GET', R + 'export?view=team');
        check('export: manager team Excel 200', x1.status === 200, x1.status);
        const x2 = await api(ARTIST, 'GET', R + 'export');
        check('export: artist Excel 200', x2.status === 200, x2.status);
        const x3 = await api(ARTIST, 'GET', R + 'export?view=team');
        check('export: artist team Excel 403', x3.status === 403, x3.status);
        const csvRows = await api(ARTIST, 'GET', R + 'data?limit=-1');
        check('CSV source (limit=-1) only own entries', csvRows.status === 200 && csvRows.body.data.every(r => r.user_id === ARTIST));
    } catch (e) {
        check('no exception', false, e.stack);
    } finally {
        if (created.length) {
            await sql('DELETE FROM work_reports WHERE id IN (?)', [created]);
            await sql('DELETE FROM work_report_history WHERE report_id IN (?)', [created]);
        }
        await done();
    }
})();
