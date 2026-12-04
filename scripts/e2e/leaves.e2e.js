// Leaves access by role (owner, 2026-12-04): Super Admin sees / edits every user's leaves;
// managers (roles 2, 3) see their own ("My leaves") and their team's (?view=team: themselves +
// division colleagues) and add / edit / delete team leaves; everyone else only their own.
// The optional free-text "reason" is no longer saved. Local dump copy only (see lib.js).
// Emails + log (leave_logs): run the API against a local fake SMTP (EMAIL_HOST=127.0.0.1, never the real
// server) and pass MAILS_FILE = the JSON-lines file it writes, to also check what was delivered.
// Run: node scripts/e2e/leaves.e2e.js  (API on 127.0.0.1:18080, DB_HOST=127.0.0.1)
const fs = require('fs');
const { sql, api, check, done, plus } = require('./lib');
const LEAVE_CC = process.env.LEAVE_CC_EMAIL || 'sandesh.pujari@alembic.co.in';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const logsOf = id => sql(`SELECT * FROM leave_logs WHERE leave_ref_id = ? ORDER BY id`, [id]);
const waitFor = async (fn, ms = 15000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(300); } return v; };
const delivered = subjectPart => (process.env.MAILS_FILE && fs.existsSync(process.env.MAILS_FILE)
    ? fs.readFileSync(process.env.MAILS_FILE, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(m => m.subject.includes(subjectPart)) : []);
const managersOf = async userId => (await sql(`SELECT DISTINCT u.email FROM user_divisions mine JOIN user_divisions ud ON ud.division_id = mine.division_id
    JOIN users u ON u.id = ud.user_id WHERE mine.user_id = ? AND u.id <> ? AND u.account_status = 'active' AND u.job_role_id IN (2, 3)
    AND NULLIF(TRIM(u.email), '') IS NOT NULL`, [userId, userId])).map(r => r.email.toLowerCase()).sort();
const ccList = v => String(v || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean).sort();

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

        // ---------- Emails and log ----------
        const emailOf = async id => (await sql('SELECT email, name FROM users WHERE id = ?', [id]))[0];
        // artist applies: To artist, CC their managers + leave admin
        r = await add(ARTIST, { from_date: '2026-12-21', to_date: '2026-12-22', remark: 'Family function <b>x</b>' });
        const mailLeave = r.body.data.id;
        const artist = await emailOf(ARTIST);
        const artistCc = [...await managersOf(ARTIST), LEAVE_CC.toLowerCase()].sort();
        check('artist leave: response says email queued to the artist, cc managers + leave admin', r.body.email && r.body.email.status === 'queued'
            && r.body.email.to === artist.email && JSON.stringify(ccList(r.body.email.cc.join(','))) === JSON.stringify(artistCc), JSON.stringify(r.body.email));
        let logs = await logsOf(mailLeave);
        check('log: created (actor = artist, own leave) + email_queued with To / CC / subject / job id',
            logs[0] && logs[0].action === 'created' && Number(logs[0].actor_user_id) === ARTIST && Number(logs[0].on_behalf) === 0 && JSON.parse(logs[0].next_data).id === mailLeave
            && JSON.parse(logs[0].next_data).from_date === '2026-12-21'
            && logs[1] && logs[1].action === 'email_queued' && logs[1].email_to === artist.email && logs[1].email_job_id
            && logs[1].email_subject === `Leave applied: ${artist.name} - Full day, Mon, 21 Dec 2026 to Tue, 22 Dec 2026 - D-Map Leave`,
            JSON.stringify(logs.map(l => [l.action, l.email_subject, l.next_data])));
        const sent = await waitFor(async () => (await logsOf(mailLeave)).find(l => l.action === 'email_sent'));
        check('log: email_sent written by the mail worker (message id)', sent && sent.email_message_id && sent.actor_user_id === null, sent ? sent.email_message_id : 'none');
        if (process.env.MAILS_FILE) {
            const m = delivered('21 Dec 2026')[0];
            check('delivered mail: From "D-Map Leave", To artist, CC managers + leave admin', m && /^"?D-Map Leave"? </.test(m.from) && m.to.toLowerCase().includes(artist.email.toLowerCase())
                && JSON.stringify(ccList(m.cc)) === JSON.stringify(artistCc), JSON.stringify(m && { from: m.from, to: m.to, cc: m.cc }));
            check('delivered mail: details, 2 working days, remark escaped, logo/banner inline', m && m.html.includes('Mon, 21 Dec 2026 to Tue, 22 Dec 2026')
                && /Days<\/td>[\s\S]{0,200}>2 </.test(m.html) && m.html.includes('Family function &lt;b&gt;x&lt;/b&gt;') && m.attachments.length === 2);
        }
        // manager applies for themselves: To manager, CC only the leave admin
        r = await add(MANAGER, { from_date: '2026-12-23', to_date: '2026-12-23' });
        const mgr = await emailOf(MANAGER);
        check('manager own leave: To manager, CC only the leave admin', r.body.email && r.body.email.to === mgr.email && JSON.stringify(ccList(r.body.email.cc.join(','))) === JSON.stringify([LEAVE_CC.toLowerCase()]), JSON.stringify(r.body.email));
        // manager applies for a team member: To member, CC member's managers + leave admin; logged as on behalf
        r = await add(MANAGER, { user_id: ARTIST, from_date: '2026-12-24', to_date: '2026-12-24' });
        const behalf = r.body.data.id;
        check('manager for team member: To member, CC member\'s managers (incl. this manager) + leave admin', r.body.email && r.body.email.to === artist.email
            && JSON.stringify(ccList(r.body.email.cc.join(','))) === JSON.stringify(artistCc) && artistCc.includes(mgr.email.toLowerCase()), JSON.stringify(r.body.email));
        logs = await logsOf(behalf);
        check('log: created on behalf (actor manager, leave user artist)', Number(logs[0].actor_user_id) === MANAGER && Number(logs[0].leave_user_id) === ARTIST && Number(logs[0].on_behalf) === 1);
        // edit / unchanged edit / delete
        const body = { from_date: '2026-12-24', to_date: '2026-12-24', leave_day_type: 'Half day', leave_type: 'Planned', status: 'Inform', leave_reason: 'Personal', remark: 'half only' };
        r = await api(ARTIST, 'PUT', 'datatable/admin/leaves/' + behalf, body);
        logs = await logsOf(behalf);
        const upd = logs.find(l => l.action === 'updated');
        const ch = upd ? JSON.parse(upd.changes) : {};
        check('log: updated with only the changed fields (day type, days, remark), actor artist', r.status === 200 && upd && Number(upd.actor_user_id) === ARTIST
            && ch.leave_day_type && ch.leave_day_type.from === 'Full day' && ch.leave_day_type.to === 'Half day' && ch.remark && ch.days_count && !ch.from_date && !ch.user_id, upd && upd.changes);
        await api(ARTIST, 'PUT', 'datatable/admin/leaves/' + behalf, body);
        check('log: an edit that changes nothing writes no row', (await logsOf(behalf)).filter(l => l.action === 'updated').length === 1);
        check('edits send no email', (await logsOf(behalf)).filter(l => l.action === 'email_queued').length === 1);
        r = await api(MANAGER, 'DELETE', 'datatable/admin/leaves/' + behalf);
        logs = await logsOf(behalf);
        const del = logs.find(l => l.action === 'deleted');
        check('log: deleted (actor manager, before data kept)', r.status === 200 && del && Number(del.actor_user_id) === MANAGER && JSON.parse(del.previous_data).leave_day_type === 'Half day' && JSON.parse(del.changes).is_deleted.to === 1);
        r = await api(ADMIN, 'GET', `datatable/admin/leaves/${behalf}/logs`);
        check('GET leaves/:id/logs (admin): every step, newest first, JSON parsed', r.status === 200 && r.body.data.length === logs.length && r.body.data[0].action === 'deleted' && typeof r.body.data[0].previous_data === 'object',
            r.body.data && r.body.data.map(l => l.action).join(','));
        r = await api(MANAGER, 'GET', `datatable/admin/leaves/${behalf}/logs`);
        check('leave logs are Super Admin only (403)', r.status === 403);
        // refused requests leave no log
        const before = (await sql('SELECT COUNT(*) n FROM leave_logs'))[0].n;
        await add(ARTIST, { user_id: outsider });
        await api(ARTIST, 'DELETE', 'datatable/admin/leaves/' + adminLeave);
        check('refused add / delete write no log row', (await sql('SELECT COUNT(*) n FROM leave_logs'))[0].n === before);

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
        if (created.length) {
            // let the mail worker finish (it adds email_sent / email_failed rows) before cleaning up
            await waitFor(async () => (await sql(`SELECT COUNT(*) n FROM leave_logs q WHERE q.leave_ref_id IN (?) AND q.action = 'email_queued'
                AND NOT EXISTS (SELECT 1 FROM leave_logs d WHERE d.email_job_id = q.email_job_id AND d.action IN ('email_sent', 'email_failed'))`, [created]))[0].n === 0, 20000);
            await sql(`DELETE FROM leave_logs WHERE leave_ref_id IN (?)`, [created]);
            await sql(`DELETE FROM leaves WHERE id IN (?)`, [created]);
        }
        await done();
    }
})();
