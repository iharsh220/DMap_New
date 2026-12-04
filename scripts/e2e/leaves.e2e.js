// Leaves access by role (owner, 2026-12-04): Super Admin sees / edits every user's leaves;
// managers (roles 2, 3) see their own ("My leaves") and their team's (?view=team: themselves +
// division colleagues) and add / edit / delete team leaves; everyone else only their own.
// The optional free-text "reason" is no longer saved. Local dump copy only (see lib.js).
// Run: node scripts/e2e/leaves.e2e.js  (API on 127.0.0.1:18080, DB_HOST=127.0.0.1)
const { sql, api, check, done, plus } = require('./lib');

const ADMIN = 1, MANAGER = 24, ARTIST = 50, REQUESTER = 63;
const created = [];

const teamOf = async userId => (await sql(
    `SELECT DISTINCT ud.user_id AS id FROM user_divisions mine JOIN user_divisions ud ON ud.division_id = mine.division_id WHERE mine.user_id = ?`, [userId]
)).map(r => Number(r.id)).concat(userId).filter((id, i, all) => all.indexOf(id) === i);
const ids = res => (res.body.data || []).map(r => Number(r.user_id));
const add = async (actor, body) => {
    const res = await api(actor, 'POST', 'datatable/admin/leaves', { from_date: plus(10), to_date: plus(10), leave_day_type: 'Full day', leave_type: 'Planned', status: 'Inform', leave_reason: 'Personal', ...body });
    if (res.body && res.body.data && res.body.data.id) created.push(res.body.data.id);
    return res;
};

(async () => {
    try {
        const managerTeam = await teamOf(MANAGER);
        const outsider = (await sql(`SELECT id FROM users WHERE account_status = 'active' AND id NOT IN (?) ORDER BY id LIMIT 1`, [managerTeam]))[0].id;
        const teamMember = (await sql(`SELECT id FROM users WHERE account_status = 'active' AND id IN (?) AND id NOT IN (?) ORDER BY id LIMIT 1`, [managerTeam, [MANAGER, ARTIST]]))[0].id;
        const inactive = (await sql(`SELECT id FROM users WHERE account_status <> 'active' AND id IN (?) LIMIT 1`, [managerTeam]))[0];

        // ---------- Super Admin: everyone ----------
        let r;
        // seed leaves of users the old list hid (other department, inactive user) straight in the DB
        const hidden = (await sql(`SELECT id FROM users WHERE department_id <> 9 ORDER BY id LIMIT 1`))[0].id;
        const inactiveAny = (await sql(`SELECT id FROM users WHERE account_status <> 'active' ORDER BY id LIMIT 1`))[0].id;
        for (const uid of [hidden, inactiveAny]) {
            const ins = await sql(`INSERT INTO leaves (from_date, to_date, user_id, leave_day_type, leave_type, status, leave_reason) VALUES (?, ?, ?, 'Full day', 'Planned', 'Inform', 'Personal')`, [plus(20), plus(20), uid]);
            created.push(ins.insertId);
        }
        const allCount = (await sql(`SELECT COUNT(*) n FROM leaves l JOIN users u ON u.id = l.user_id WHERE l.is_deleted = 0`))[0].n;
        r = await api(ADMIN, 'GET', 'datatable/admin/leaves/data?limit=-1');
        check('admin lists leaves of every user (other department and inactive too)', r.status === 200 && r.body.recordsFiltered === Number(allCount)
            && ids(r).includes(hidden) && ids(r).includes(inactiveAny), `${r.body.recordsFiltered} vs ${allCount}`);
        const activeCount = (await sql(`SELECT COUNT(*) n FROM users WHERE account_status = 'active'`))[0].n;
        r = await api(ADMIN, 'GET', 'datatable/admin/leaves/users?limit=-1');
        check('admin employee picker = every active user', r.status === 200 && r.body.data.length === Number(activeCount), `${r.body.data.length} vs ${activeCount}`);
        r = await add(ADMIN, { user_id: REQUESTER, checker_remark: 'ok by admin', reason: 'should not be saved' });
        check('admin adds a leave for a user of another department', r.status === 200);
        const adminLeave = r.body.data.id;
        const row = (await sql(`SELECT reason, checker_remark FROM leaves WHERE id = ?`, [adminLeave]))[0];
        check('reason is not saved; admin checker remark is', row.reason === null && row.checker_remark === 'ok by admin');
        if (inactive) {
            r = await add(ADMIN, { user_id: inactive.id });
            check('inactive employee refused (400)', r.status === 400);
        }

        // ---------- Creative user: only own ----------
        r = await add(ARTIST, { checker_remark: 'self approved', reason: 'x' });
        check('artist adds own leave (no user_id needed)', r.status === 200 && Number(r.body.data.user_id) === ARTIST);
        const artistLeave = r.body.data.id;
        const a = (await sql(`SELECT checker_remark, reason FROM leaves WHERE id = ?`, [artistLeave]))[0];
        check('artist cannot set checker remark; reason not saved', a.checker_remark === null && a.reason === null);
        r = await add(ARTIST, { user_id: teamMember });
        check('artist cannot add a leave for someone else (403)', r.status === 403);
        r = await api(ARTIST, 'GET', 'datatable/admin/leaves/data?limit=-1');
        check('artist lists only own leaves', r.status === 200 && ids(r).length > 0 && ids(r).every(id => id === ARTIST));
        r = await api(ARTIST, 'GET', 'datatable/admin/leaves/data?limit=-1&view=team');
        check('artist ?view=team still only own', r.status === 200 && ids(r).every(id => id === ARTIST));
        r = await api(ARTIST, 'GET', 'datatable/admin/leaves/users?limit=-1');
        check('artist employee picker = only self', r.status === 200 && r.body.data.length === 1 && r.body.data[0].id === ARTIST);
        r = await api(ARTIST, 'PUT', 'datatable/admin/leaves/' + artistLeave, { from_date: plus(11), to_date: plus(11), leave_day_type: 'Half day', leave_type: 'Planned', status: 'Inform', leave_reason: 'Personal', remark: 'edited' });
        check('artist edits own leave', r.status === 200 && r.body.data.leave_day_type === 'Half day');
        r = await api(ARTIST, 'GET', 'datatable/admin/leaves/' + adminLeave);
        check('artist cannot read another user\'s leave (404)', r.status === 404);
        r = await api(ARTIST, 'PUT', 'datatable/admin/leaves/' + adminLeave, { from_date: plus(11), to_date: plus(11), leave_day_type: 'Full day', leave_reason: 'Personal' });
        check('artist cannot edit another user\'s leave (404)', r.status === 404);
        r = await api(ARTIST, 'DELETE', 'datatable/admin/leaves/' + adminLeave);
        check('artist cannot delete another user\'s leave (404)', r.status === 404);
        r = await api(ARTIST, 'GET', `datatable/admin/leaves/users/${outsider}/division`);
        check('artist cannot look up another user\'s division (403)', r.status === 403);
        for (const path of ['kpis', 'export/excel', 'export/csv']) {
            r = await api(ARTIST, 'GET', 'datatable/admin/leaves/' + path);
            check(`artist: leaves/${path} stays Super Admin only (403)`, r.status === 403);
        }

        // ---------- Requester: only own ----------
        r = await add(REQUESTER, {});
        check('requester adds own leave', r.status === 200 && Number(r.body.data.user_id) === REQUESTER);
        r = await api(REQUESTER, 'GET', 'datatable/admin/leaves/data?limit=-1');
        check('requester lists only own leaves', r.status === 200 && ids(r).every(id => id === REQUESTER) && ids(r).length >= 2);

        // ---------- Manager: my leaves + team leaves ----------
        r = await add(MANAGER, {});
        check('manager adds own leave', r.status === 200 && Number(r.body.data.user_id) === MANAGER);
        r = await api(MANAGER, 'GET', 'datatable/admin/leaves/data?limit=-1');
        check('manager "My leaves" = only own', r.status === 200 && ids(r).length > 0 && ids(r).every(id => id === MANAGER));
        const teamCount = (await sql(`SELECT COUNT(*) n FROM leaves l JOIN users u ON u.id = l.user_id WHERE l.is_deleted = 0 AND l.user_id IN (?)`, [managerTeam]))[0].n;
        r = await api(MANAGER, 'GET', 'datatable/admin/leaves/data?limit=-1&view=team');
        check('manager "Team leaves" = own + team, nobody else', r.status === 200 && r.body.recordsFiltered === Number(teamCount)
            && ids(r).every(id => managerTeam.includes(id)) && ids(r).includes(MANAGER) && ids(r).includes(ARTIST), `${r.body.recordsFiltered} vs ${teamCount}`);
        r = await api(MANAGER, 'GET', 'datatable/admin/leaves/users?limit=-1');
        const activeTeam = (await sql(`SELECT COUNT(*) n FROM users WHERE account_status = 'active' AND id IN (?)`, [managerTeam]))[0].n;
        check('manager employee picker = active team incl. self', r.status === 200 && r.body.data.length === Number(activeTeam) && r.body.data.some(u => u.id === MANAGER), `${r.body.data.length} vs ${activeTeam}`);
        r = await add(MANAGER, { user_id: teamMember });
        check('manager adds a leave for a team member', r.status === 200 && Number(r.body.data.user_id) === teamMember);
        const memberLeave = r.body.data.id;
        r = await add(MANAGER, { user_id: outsider });
        check('manager cannot add for someone outside the team (403)', r.status === 403);
        r = await api(MANAGER, 'PUT', 'datatable/admin/leaves/' + artistLeave, { from_date: plus(12), to_date: plus(12), leave_day_type: 'Full day', leave_type: 'Planned', status: 'Inform', leave_reason: 'Medical', checker_remark: 'manager note' });
        const m = (await sql(`SELECT leave_reason, checker_remark, user_id FROM leaves WHERE id = ?`, [artistLeave]))[0];
        check('manager edits a team member\'s leave (employee and checker remark unchanged)', r.status === 200 && m.leave_reason === 'Medical' && m.checker_remark === null && Number(m.user_id) === ARTIST);
        r = await api(MANAGER, 'PUT', 'datatable/admin/leaves/' + adminLeave, { from_date: plus(12), to_date: plus(12), leave_day_type: 'Full day', leave_reason: 'Medical' });
        check('manager cannot edit a leave outside the team (404)', r.status === 404);
        r = await api(MANAGER, 'DELETE', 'datatable/admin/leaves/' + memberLeave);
        check('manager deletes a team member\'s leave', r.status === 200 && (await sql(`SELECT is_deleted FROM leaves WHERE id = ?`, [memberLeave]))[0].is_deleted === 1);
        r = await api(MANAGER, 'DELETE', 'datatable/admin/leaves/' + adminLeave);
        check('manager cannot delete a leave outside the team (404)', r.status === 404 && (await sql(`SELECT is_deleted FROM leaves WHERE id = ?`, [adminLeave]))[0].is_deleted === 0);

        // ---------- Days count: no Saturdays / Sundays; Optional Leave ----------
        // 2026-12-04 is a Friday: 4 → 9 Dec = Fri, Sat, Sun, Mon, Tue, Wed = 4 working days
        const days = async (body) => { const res = await add(ARTIST, { leave_type: 'Planned', status: 'Inform', ...body }); return res.status === 200 ? Number(res.body.data.days_count) : 'HTTP ' + res.status; };
        let d = await days({ from_date: '2026-12-04', to_date: '2026-12-09', leave_day_type: 'Full day', leave_reason: 'Personal' });
        check('Full day 4 → 9 Dec counts 4 (Sat / Sun skipped)', d === 4, d);
        d = await days({ from_date: '2026-12-11', to_date: '2026-12-14', leave_day_type: 'Half day', leave_reason: 'Personal' });
        check('Half day stays one day (0.5)', d === 0.5, d);
        d = await days({ from_date: '2026-12-15', to_date: '2026-12-15', leave_day_type: 'Short Hours', leave_reason: 'Personal' });
        check('Short Hours counts 1', d === 1, d);
        d = await days({ from_date: '2026-12-18', to_date: '2026-12-19', leave_day_type: 'WFH', leave_reason: 'FWFH' });
        check('WFH Fri + Sat counts 1', d === 1, d);
        d = await days({ from_date: '2026-12-16', to_date: '2026-12-17', leave_day_type: 'Optional Leave', leave_reason: 'Optional' });
        const opt = (await sql(`SELECT leave_day_type, to_date FROM leaves WHERE id = ?`, [created[created.length - 1]]))[0];
        check('Optional Leave saved as one day, counts 1', d === 1 && opt.leave_day_type === 'Optional Leave' && opt.to_date === '2026-12-16', JSON.stringify([d, opt]));
        r = await add(ARTIST, { leave_day_type: 'Long weekend' });
        check('unknown day type 400', r.status === 400);
        r = await api(ADMIN, 'GET', 'datatable/admin/leaves/data?limit=-1');
        check('summary has optional count', r.body.summary && r.body.summary.optional >= 1, JSON.stringify(r.body.summary));

        // ---------- Super Admin edits / deletes anyone's ----------
        r = await api(ADMIN, 'PUT', 'datatable/admin/leaves/' + artistLeave, { from_date: plus(12), to_date: plus(12), leave_day_type: 'Full day', leave_type: 'Planned', status: 'Inform', leave_reason: 'Medical', checker_remark: 'checked' });
        check('admin edits any leave incl. checker remark', r.status === 200 && (await sql(`SELECT checker_remark FROM leaves WHERE id = ?`, [artistLeave]))[0].checker_remark === 'checked');
        r = await api(ARTIST, 'DELETE', 'datatable/admin/leaves/' + artistLeave);
        check('artist deletes own leave', r.status === 200);
        r = await api(ADMIN, 'DELETE', 'datatable/admin/leaves/' + adminLeave);
        check('admin deletes any leave', r.status === 200);
    } catch (err) {
        check('unexpected error', false, err.stack);
    } finally {
        if (created.length) await sql(`DELETE FROM leaves WHERE id IN (?)`, [created]);
        await done();
    }
})();
