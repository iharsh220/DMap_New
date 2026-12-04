// Leaves: audit log (table leave_logs, migrations/create_leave_logs.sql) and the "Leave applied"
// email (owner, 2026-12-04).
//
// Email, sent when a leave is added (admin panel or API, not the Excel import):
//   From  "D-Map Leave"
//   To    the employee whose leave it is
//   CC    the employee's managers (active Creative Managers / Leads sharing one of their
//         divisions) + LEAVE_CC_EMAIL (default sandesh.pujari@alembic.co.in).
//         When the employee is a manager (or Super Admin): CC only LEAVE_CC_EMAIL.
// Log: one row per add / edit / delete (who, whose leave, before / changes / after) and per email
// step: email_queued (To, CC, subject, job id), then email_sent (SMTP message id) or email_failed
// (could not be queued, or every retry failed).
const { sequelize } = require('../config/databaseConfig');
const { sendMail, onMailResult } = require('./mailService');
const { renderTemplate } = require('./templateService');

const LEAVE_CC_EMAIL = () => process.env.LEAVE_CC_EMAIL || 'sandesh.pujari@alembic.co.in';
const MANAGER_ROLE_IDS = [2, 3];
const LOGGED_FIELDS = ['user_id', 'from_date', 'to_date', 'day', 'leave_day_type', 'leave_type', 'status', 'leave_reason',
    'vertical', 'days_count', 'remark', 'checker_remark', 'reason', 'month', 'year', 'is_deleted'];

const select = (sql, replacements, transaction) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT, transaction });
const json = value => (value === undefined || value === null ? null : JSON.stringify(value));
const pick = row => {
    if (!row) return null;
    const data = typeof row.toJSON === 'function' ? row.toJSON() : row;
    const out = { id: data.id };
    for (const field of LOGGED_FIELDS) if (data[field] !== undefined) out[field] = data[field];
    // dates as YYYY-MM-DD (a freshly created row holds Date objects)
    for (const field of ['from_date', 'to_date']) if (out[field] instanceof Date) out[field] = toDay(out[field]);
    return out;
};
const same = (a, b) => String(a ?? '') === String(b ?? '') || (a !== null && b !== null && a !== '' && b !== '' && !isNaN(a) && !isNaN(b) && Number(a) === Number(b));
const diff = (before, after) => {
    const changes = {};
    for (const field of LOGGED_FIELDS) {
        if (!after || !(field in after)) continue;
        if (!same(before?.[field], after[field])) changes[field] = { from: before?.[field] ?? null, to: after[field] ?? null };
    }
    return changes;
};

const actorOf = req => {
    const user = req?.user || {};
    return {
        actor_user_id: user.id ? Number(user.id) : null,
        actor_name: user.name || null,
        actor_email: user.email || null,
        actor_role_id: user.jobRole?.id ? Number(user.jobRole.id) : null,
        actor_role: user.jobRole?.role_title || null,
        ip_address: String(req?.ip || '').slice(0, 64) || null
    };
};

const insertLog = (row, transaction) => sequelize.query(
    `INSERT INTO leave_logs (leave_ref_id, leave_id, leave_user_id, action, actor_user_id, actor_name, actor_email, actor_role_id,
        actor_role, on_behalf, previous_data, changes, next_data, email_to, email_cc, email_subject, email_job_id, email_message_id,
        error, ip_address)
     VALUES (:leave_ref_id, :leave_id, :leave_user_id, :action, :actor_user_id, :actor_name, :actor_email, :actor_role_id,
        :actor_role, :on_behalf, :previous_data, :changes, :next_data, :email_to, :email_cc, :email_subject, :email_job_id,
        :email_message_id, :error, :ip_address)`,
    {
        replacements: {
            leave_id: row.leave_ref_id, leave_user_id: null, actor_user_id: null, actor_name: null, actor_email: null,
            actor_role_id: null, actor_role: null, on_behalf: 0, previous_data: null, changes: null, next_data: null,
            email_to: null, email_cc: null, email_subject: null, email_job_id: null, email_message_id: null, error: null,
            ip_address: null, ...row
        },
        type: sequelize.QueryTypes.INSERT,
        transaction
    }
);

// created / updated / deleted. An update that changes nothing writes no row.
const logLeaveChange = async ({ req, action, before, after, transaction }) => {
    const previous = pick(before);
    const next = pick(after);
    const changes = action === 'created' ? null : diff(previous, next);
    if (action === 'updated' && !Object.keys(changes).length) return;
    const leaveId = Number((next || previous).id);
    const leaveUserId = Number((next || previous).user_id ?? previous?.user_id);
    const actor = actorOf(req);
    await insertLog({
        leave_ref_id: leaveId,
        leave_user_id: leaveUserId || null,
        action,
        ...actor,
        on_behalf: actor.actor_user_id && leaveUserId && actor.actor_user_id !== leaveUserId ? 1 : 0,
        previous_data: json(previous),
        changes: json(changes),
        next_data: json(next)
    }, transaction);
};

// ---------------------------------------------------------------- email
// A leave date as YYYY-MM-DD: rows read back come as strings (dateStrings), a freshly created row
// may hold a Date (midnight IST)
const toDay = value => (value instanceof Date
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value)
    : String(value || '').slice(0, 10));
const fmtDate = value => {
    const date = new Date(toDay(value) + 'T00:00:00Z');
    return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', weekday: 'short', timeZone: 'UTC' });
};
const nowIst = () => new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

// Who gets the email for this employee's leave
const recipientsFor = async employee => {
    const isManager = [1, ...MANAGER_ROLE_IDS].includes(Number(employee.job_role_id));
    const managers = isManager ? [] : await select(
        `SELECT DISTINCT u.id, u.name, u.email FROM user_divisions mine
         JOIN user_divisions ud ON ud.division_id = mine.division_id
         JOIN users u ON u.id = ud.user_id
         WHERE mine.user_id = :userId AND u.id <> :userId AND u.account_status = 'active'
           AND u.job_role_id IN (:roles) AND NULLIF(TRIM(u.email), '') IS NOT NULL
         ORDER BY u.name, u.id`,
        { userId: employee.id, roles: MANAGER_ROLE_IDS }
    );
    const to = String(employee.email || '').trim();
    const seen = new Set([to.toLowerCase()]);
    const cc = [];
    for (const email of [...managers.map(m => m.email), LEAVE_CC_EMAIL()]) {
        const clean = String(email || '').trim();
        if (clean && !seen.has(clean.toLowerCase())) { seen.add(clean.toLowerCase()); cc.push(clean); }
    }
    return { to, cc, managers };
};

// Queue the "Leave applied" email and log it. Never throws (the leave is already saved).
const sendLeaveAppliedEmail = async ({ req, leave, baseUrl }) => {
    const actor = actorOf(req);
    const leaveId = Number(leave.id);
    const base = { leave_ref_id: leaveId, leave_user_id: Number(leave.user_id), ...actor, on_behalf: actor.actor_user_id !== Number(leave.user_id) ? 1 : 0 };
    let to = null, cc = [], subject = null;
    try {
        const [employee] = await select(
            `SELECT u.id, u.name, u.email, u.job_role_id, (SELECT d.title FROM user_divisions ud JOIN division d ON d.id = ud.division_id WHERE ud.user_id = u.id ORDER BY ud.id LIMIT 1) AS division
             FROM users u WHERE u.id = :id`, { id: leave.user_id });
        if (!employee) throw new Error('Employee not found');
        ({ to, cc } = await recipientsFor(employee));
        if (!to) throw new Error('The employee has no email address');
        const sameDay = toDay(leave.from_date) === toDay(leave.to_date);
        const dateLabel = sameDay ? fmtDate(leave.from_date) : `${fmtDate(leave.from_date)} to ${fmtDate(leave.to_date)}`;
        subject = `Leave applied: ${employee.name || 'Employee'} - ${leave.leave_day_type}, ${dateLabel} - D-Map Leave`;
        const html = renderTemplate('leaveApplied', {
            employee_name: employee.name || 'Employee',
            employee_email: employee.email,
            division: leave.vertical || employee.division || '',
            leave_day_type: leave.leave_day_type,
            date_label: dateLabel,
            days_count: Number(leave.days_count ?? 0),
            leave_reason: leave.leave_reason || '-',
            leave_type: leave.leave_type || '-',
            informed_label: leave.status === 'Not Inform' ? 'Not informed in advance' : 'Informed',
            remark: leave.remark || '',
            on_behalf: base.on_behalf === 1,
            actor_name: actor.actor_name || 'D-Map',
            applied_on: nowIst(),
            leaves_url: baseUrl ? `${baseUrl.replace(/\/$/, '')}/datatable/admin/leaves` : undefined
        });
        const job = await sendMail({ fromName: 'D-Map Leave', to, cc: cc.length ? cc.join(', ') : undefined, subject, html, leaveLog: { leaveId } });
        if (!job) throw new Error('The mail queue is not available');
        await insertLog({ ...base, action: 'email_queued', email_to: to, email_cc: cc.join(', ') || null, email_subject: subject.slice(0, 255), email_job_id: String(job.id) });
        console.log(`[leave] #${leaveId} email queued (job ${job.id}) to ${to}${cc.length ? ', cc ' + cc.join(', ') : ''}`);
        return { status: 'queued', to, cc };
    } catch (err) {
        console.error(`[leave] #${leaveId} email not queued:`, err.message);
        try {
            await insertLog({ ...base, action: 'email_failed', email_to: to, email_cc: cc.join(', ') || null, email_subject: subject ? subject.slice(0, 255) : null, error: err.message });
        } catch (logErr) {
            console.error(`[leave] #${leaveId} email log failed:`, logErr.message);
        }
        return { status: 'failed', to, cc, error: err.message };
    }
};

// Final result of a leave email from the mail worker: email_sent / email_failed
onMailResult(async (job, result, error) => {
    const leaveId = Number(job?.data?.leaveLog?.leaveId);
    if (!leaveId) return;
    const [leave] = await select('SELECT user_id FROM leaves WHERE id = :id', { id: leaveId });
    await insertLog({
        leave_ref_id: leaveId,
        leave_id: leave ? leaveId : null,
        leave_user_id: leave ? leave.user_id : null,
        action: error ? 'email_failed' : 'email_sent',
        email_to: job.data.to || null,
        email_cc: job.data.cc || null,
        email_subject: job.data.subject ? String(job.data.subject).slice(0, 255) : null,
        email_job_id: String(job.id),
        email_message_id: result?.messageId ? String(result.messageId).slice(0, 255) : null,
        error: error ? `${error.message} (after ${job.attemptsMade} attempts)` : null
    });
});

module.exports = { logLeaveChange, sendLeaveAppliedEmail, recipientsFor, LEAVE_CC_EMAIL };
