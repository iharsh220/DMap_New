const ExcelJS = require('exceljs');
const { Op, QueryTypes } = require('sequelize');
const { sequelize } = require('../config/databaseConfig');
const User = require('../models/User/User');
const { WorkReport, statuses } = require('../models/WorkReport/WorkReport');
const { WorkReportHistory } = require('../models/WorkReportHistory/WorkReportHistory');
const { parseId, parseDateOnly, parsePageCount } = require('../utils/validators');
const { buildPivotWorkbook, addOverallSheet } = require('../services/workReportPivot');

// Rules: every user adds, edits and deletes only their own entries; managers (Creative Manager / Lead)
// also view, add (for a team member, body user_id), edit and delete their team's entries (themselves +
// people sharing one of their divisions, ?view=team). An entry a manager adds for a team member uses the
// MANAGER's vertical and its task types; the member must belong to that vertical. Super Admin
// views every entry, edits or deletes any, and adds an entry for anyone: they pick an active Digilabs
// vertical, then an employee of that vertical and one of its task types. Everyone may export (Excel / CSV)
// what they can see.
// Work type 'Operational' (everyone): task type from the fixed OPERATIONAL_TASK_TYPES list (task_type_id NULL).
// Super Admin also has the vertical 'Operational' (division_id NULL, ANY active user of any department; with
// work type Task / Changes any Digilabs task type).
const isAdmin = req => req.user.jobRole?.id === 1;
const MANAGER_ROLE_IDS = [2, 3];
const isManager = req => MANAGER_ROLE_IDS.includes(Number(req.user.jobRole?.id));
// Rows a caller may edit / delete: Super Admin any, a manager their team's (incl. own), others their own
async function writableScope(req, id) {
    if (isAdmin(req)) return { id };
    if (isManager(req)) return { id, user_id: { [Op.in]: (await teamMembers(req.user.id)).map(member => member.id) } };
    return { id, user_id: req.user.id };
}
const select = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const clean = value => typeof value === 'string' ? value.trim() : '';
const dateOnly = value => /^\d{4}-\d{2}-\d{2}$/.test(clean(value)) ? parseDateOnly(clean(value)) : null;
const integer = value => ['string', 'number'].includes(typeof value) ? parseId(value) : null;

const OPERATIONAL = 'Operational';
const OPERATIONAL_VERTICAL = 'operational'; // division_id value the Super Admin sends for the Operational vertical
const workTypes = ['Task', 'Changes', OPERATIONAL];
const OPERATIONAL_TASK_TYPES = [
    'Meeting',
    'MIS Report Creation',
    'PPT Creation',
    'R&D',
    'Coordination',
    'Planning',
    'Booking',
    'Calling & Follow-up',
    'Presentation',
    'Approvals',
    'Vendor Management',
    'Research & Development',
    'Training & Learning',
    'Knowledge Transfer',
    'Installation & SetupTesting',
    'Orientation',
    'Event Management',
    'MIS & Report',
    'Follow-up',
    'Billing',
];
const DIGILABS_DEPARTMENT_ID = 9;

async function profile(userId, admin) {
    const [user, divisions] = await Promise.all([
        admin
            ? User.findOne({ attributes: ['name'], where: { id: userId, department_id: DIGILABS_DEPARTMENT_ID } })
            : User.findByPk(userId, { attributes: ['name'] }),
        admin
            ? select("SELECT id, title FROM division WHERE department_id = :departmentId AND state = 'active' ORDER BY title, id",
                { departmentId: DIGILABS_DEPARTMENT_ID })
            : select(`SELECT d.id, d.title FROM user_divisions ud
                      JOIN division d ON d.id = ud.division_id AND d.state = 'active'
                      WHERE ud.user_id = :userId ORDER BY ud.id`, { userId })
    ]);
    const mappedTasks = divisions.length
        ? await select(`SELECT DISTINCT rdr.division_id, tt.id, tt.task_type,
                NOT EXISTS (
                    SELECT 1 FROM request_division_reference shared
                    JOIN division other ON other.id = shared.division_id
                    WHERE shared.request_id = rdr.request_id
                      AND shared.division_id <> rdr.division_id
                      AND other.department_id = d.department_id AND other.state = 'active'
                ) AS vertical_specific
                FROM request_division_reference rdr
                JOIN division d ON d.id = rdr.division_id
                JOIN project_request_reference prr ON prr.request_id = rdr.request_id
                JOIN task_project_reference tpr ON tpr.project_id = prr.project_id
                JOIN task_type tt ON tt.id = tpr.task_id
                WHERE rdr.division_id IN (:divisionIds) ORDER BY tt.task_type, tt.id`,
        { divisionIds: divisions.map(division => division.id) })
        : [];
    const specificDivisions = new Set(mappedTasks.filter(task => Number(task.vertical_specific)).map(task => task.division_id));
    const taskTypes = mappedTasks
        .filter(task => Boolean(Number(task.vertical_specific)) === specificDivisions.has(task.division_id))
        .map(({ id, division_id, task_type }) => ({ id, division_id, task_type }));
    const division = divisions.find(item => taskTypes.some(task => task.division_id === item.id)) || divisions[0];
    return {
        employeeName: clean(user?.name),
        divisions: admin ? divisions : (division ? [division] : []),
        taskTypes: admin ? taskTypes : taskTypes.filter(task => task.division_id === division?.id)
    };
}

// The manager's team: the manager and everyone sharing one of their divisions (same team as /users/my-team)
const teamMembers = userId => select(`SELECT id, name FROM (
        SELECT u.id, u.name FROM user_divisions mine
        JOIN user_divisions ud ON ud.division_id = mine.division_id
        JOIN users u ON u.id = ud.user_id
        WHERE mine.user_id = :userId AND NULLIF(TRIM(u.name), '') IS NOT NULL
        UNION SELECT id, name FROM users WHERE id = :userId
    ) team ORDER BY name, id`, { userId });

// Active members of a vertical: who a manager / Super Admin can add an entry for (inactive users never)
const verticalMembers = (divisionId, exceptUserId) => select(`SELECT DISTINCT u.id, u.name
    FROM user_divisions ud JOIN users u ON u.id = ud.user_id
    WHERE ud.division_id = :divisionId AND u.id <> :exceptUserId AND u.account_status = 'active'
      AND NULLIF(TRIM(u.name), '') IS NOT NULL
    ORDER BY u.name, u.id`, { divisionId, exceptUserId });

// Who the Super Admin can add an entry for, per vertical (active users of active Digilabs divisions)
const digilabsEmployees = () => select(`SELECT DISTINCT u.id, u.name, ud.division_id
    FROM users u
    JOIN user_divisions ud ON ud.user_id = u.id
    JOIN division d ON d.id = ud.division_id
    WHERE d.department_id = :departmentId AND d.state = 'active' AND u.account_status = 'active'
      AND NULLIF(TRIM(u.name), '') IS NOT NULL
    ORDER BY u.name, u.id, ud.division_id`, { departmentId: DIGILABS_DEPARTMENT_ID });

// Every active user (the Super Admin's Operational vertical is open to everyone)
const activeUsers = () => select(`SELECT id, name FROM users
    WHERE account_status = 'active' AND NULLIF(TRIM(name), '') IS NOT NULL ORDER BY name, id`);

async function options(req, res) {
    const admin = isAdmin(req);
    const manager = !admin && isManager(req);
    const data = await profile(req.user.id, admin);
    if (admin) {
        [data.reportDivisions, data.reportEmployees, data.reportTaskTypes, data.employees, data.activeUsers] = await Promise.all([
            select('SELECT DISTINCT division_id AS id, vertical AS title FROM work_reports ORDER BY title, id'),
            select('SELECT DISTINCT user_id AS id, employee_name AS name FROM work_reports ORDER BY name, id'),
            select('SELECT DISTINCT task_type_id AS id, task_type FROM work_reports ORDER BY task_type, id'),
            digilabsEmployees(),
            activeUsers()
        ]);
    }
    if (manager) {
        // editing a team member's entry needs the task types of that entry's vertical
        // verticalTeam: who the manager can add an entry for (members of the manager's report vertical)
        [data.team, { taskTypes: data.editTaskTypes }, data.verticalTeam] = await Promise.all([
            teamMembers(req.user.id), profile(req.user.id, true),
            data.divisions.length ? verticalMembers(data.divisions[0].id, req.user.id) : []
        ]);
    }
    res.json({ success: true, data: { ...data, userId: req.user.id, admin, manager, statuses, workTypes,
        operationalWorkType: OPERATIONAL, operationalTaskTypes: OPERATIONAL_TASK_TYPES } });
}

const contains = (field, value) => sequelize.where(
    sequelize.fn('LOCATE', value, sequelize.col(field)), { [Op.gt]: 0 }
);
const reportText = ['vertical', 'employee_name', 'work_name', 'work_type', 'task_type', 'status', 'remark'];

function gridFilters(query) {
    const parse = key => {
        if (!query[key]) return {};
        const value = JSON.parse(query[key]);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid report filters');
        return value;
    };
    let searches, exact, ranges;
    try {
        searches = parse('col_searches');
        exact = parse('col_exact');
        ranges = parse('col_ranges');
    } catch {
        return null;
    }
    const conditions = [];
    for (const field of reportText) {
        const value = clean(searches[field]);
        if (value) conditions.push(contains(field, value));
    }
    for (const field of ['division_id', 'user_id', 'task_type_id', 'status']) {
        if (exact[field] === undefined) continue;
        if (!Array.isArray(exact[field])) return null;
        // the Operational vertical has no division: division_id 'operational' = NULL
        const noDivision = field === 'division_id' && exact[field].includes(OPERATIONAL_VERTICAL);
        const values = exact[field].filter(value => !(noDivision && value === OPERATIONAL_VERTICAL))
            .map(value => field === 'status' ? (statuses.includes(value) ? value : null) : integer(value));
        if (values.some(value => value === null)) return null;
        if (noDivision) conditions.push({ [Op.or]: [{ division_id: null }, ...(values.length ? [{ division_id: { [Op.in]: values } }] : [])] });
        else if (values.length) conditions.push({ [field]: { [Op.in]: values } });
    }
    // exact text filters (task type names include the Operational ones, which have no id)
    for (const field of ['vertical', 'work_type', 'task_type']) {
        if (exact[field] === undefined) continue;
        if (!Array.isArray(exact[field]) || exact[field].some(value => typeof value !== 'string' || value.length > 100)) return null;
        if (exact[field].length) conditions.push({ [field]: { [Op.in]: exact[field] } });
    }
    for (const field of ['id', 'no_of_work', 'start_date', 'end_date', 'created_at', 'updated_at']) {
        const range = ranges[field];
        if (range === undefined) continue;
        if (!range || typeof range !== 'object' || Array.isArray(range)) return null;
        const numeric = field === 'id' || field === 'no_of_work';
        const parseBound = numeric ? integer : dateOnly;
        const from = parseBound(range.from);
        const to = parseBound(range.to);
        if ((range.from && !from) || (range.to && !to) || (from && to && from > to)) return null;
        if (from) conditions.push({ [field]: { [Op.gte]: from } });
        if (to) {
            const timestamp = field.endsWith('_at');
            conditions.push(timestamp
                ? sequelize.where(sequelize.col(field), Op.lt, sequelize.fn('DATE_ADD', to, sequelize.literal('INTERVAL 1 DAY')))
                : { [field]: { [Op.lte]: to } });
        }
    }
    const search = clean(query.search);
    if (search) {
        const matches = reportText.map(field => contains(field, search));
        const id = integer(search);
        if (id) matches.push({ id });
        conditions.push({ [Op.or]: matches });
    }
    return conditions;
}

// Returns { where } or { status, error }
async function filters(req) {
    const conditions = gridFilters(req.query);
    if (!conditions) return { status: 400, error: 'Invalid report filters' };
    const grid = conditions.length ? { [Op.and]: conditions } : {};
    if (!isAdmin(req)) {
        if (req.query.view !== 'team') return { where: { ...grid, user_id: req.user.id } };
        if (!isManager(req)) return { status: 403, error: 'Only managers can view team entries' };
        const team = (await teamMembers(req.user.id)).map(member => member.id);
        const where = { ...grid, user_id: { [Op.in]: team.length ? team : [0] } };
        if (req.query.user_id) {
            const userId = integer(req.query.user_id);
            if (!userId || !team.includes(userId)) return { status: 400, error: 'Invalid report filters' };
            where.user_id = userId;
        }
        return { where };
    }
    const where = { ...grid };
    for (const field of ['division_id', 'user_id']) {
        if (req.query[field]) {
            where[field] = integer(req.query[field]);
            if (!where[field]) return { status: 400, error: 'Invalid report filters' };
        }
    }
    if (req.query.status) {
        if (!statuses.includes(req.query.status)) return { status: 400, error: 'Invalid report filters' };
        where.status = req.query.status;
    }
    const from = dateOnly(req.query.from);
    const to = dateOnly(req.query.to);
    if ((req.query.from && !from) || (req.query.to && !to) || (from && to && from > to)) {
        return { status: 400, error: 'Invalid report filters' };
    }
    if (from) where.end_date = { [Op.gte]: from };
    if (to) where.start_date = { [Op.lte]: to };
    for (const field of ['work_name', 'work_type', 'task_type']) {
        const value = clean(req.query[field]);
        if (value) where[field] = contains(field, value);
    }
    return { where };
}

function reportOrder(query) {
    const column = query.order_column;
    if (typeof column !== 'string' || !Object.prototype.hasOwnProperty.call(WorkReport.rawAttributes, column) || column === 'id') {
        return [['id', column === 'id' && query.order_dir === 'asc' ? 'ASC' : 'DESC']];
    }
    return [[column, query.order_dir === 'asc' ? 'ASC' : 'DESC'], ['id', 'ASC']];
}

async function list(req, res) {
    const { where, status, error } = await filters(req);
    if (!where) return res.status(status).json({ success: false, error });
    const order = reportOrder(req.query);
    if (req.query.limit === '-1') {
        const rows = await WorkReport.findAll({ where, order });
        return res.json({ success: true, data: rows, total: rows.length, page: 1, limit: -1 });
    }
    const page = integer(req.query.page) || 1;
    const limit = Math.min(integer(req.query.limit) || 25, 200);
    if (page > Math.floor(Number.MAX_SAFE_INTEGER / limit)) {
        return res.status(400).json({ success: false, error: 'Invalid page' });
    }
    const { rows, count } = await WorkReport.findAndCountAll({
        where, order, limit, offset: (page - 1) * limit
    });
    res.json({ success: true, data: rows, total: count, page, limit });
}

async function save(req, res) {
    const admin = isAdmin(req);
    const editing = req.params.id !== undefined;
    const id = editing ? integer(req.params.id) : null;
    if (editing && !id) return missing(res);
    const scope = editing ? await writableScope(req, id) : null;
    const existing = editing ? await WorkReport.findOne({ where: scope }) : null;
    if (editing && !existing) return missing(res);

    const input = req.body || {};
    // the entry's owner: the caller, or (manager only, new entry) a member of the manager's team.
    // For everyone else a user_id in the body is ignored.
    let ownerId = req.user.id;
    if (!editing && admin) {
        ownerId = integer(input.user_id);
        if (!ownerId) return res.status(400).json({ success: false, error: 'Select an employee' });
    } else if (!editing && isManager(req) && ![undefined, null, ''].includes(input.user_id)) {
        ownerId = integer(input.user_id);
        if (!ownerId || !(await teamMembers(req.user.id)).some(member => member.id === ownerId)) {
            return res.status(400).json({ success: false, error: 'You can add entries only for yourself or a member of your team' });
        }
    }
    const work_name = clean(input.work_name);
    const work_type = clean(input.work_type);
    const remark = clean(input.remark);
    const start_date = dateOnly(input.start_date);
    const end_date = dateOnly(input.end_date);
    const no_of_work = ['number', 'string'].includes(typeof input.no_of_work) ? parsePageCount(input.no_of_work) : null;
    const status = input.status;
    const operational = work_type === OPERATIONAL;
    // the vertical: kept on edit; NULL = the Super Admin's Operational vertical
    const sentNoDivision = input.division_id === OPERATIONAL_VERTICAL || input.division_id === null;
    const division_id = existing ? existing.division_id : (admin && sentNoDivision ? null : integer(input.division_id));
    const divisionOk = division_id !== null ? Boolean(division_id) : Boolean(existing || admin);
    const task_type_id = operational ? null : integer(input.task_type_id);
    const operationalTask = operational ? OPERATIONAL_TASK_TYPES.find(name => name === clean(input.task_type)) : null;
    const validWorkType = workTypes.includes(work_type) || (existing && work_type === existing.work_type);
    if (!work_name || work_name.length > 4000 || !validWorkType ||
        remark.length > 4000 || !start_date || !end_date || !no_of_work ||
        !statuses.includes(status) || !divisionOk || !(operational ? operationalTask : task_type_id)) {
        return res.status(400).json({ success: false, error: 'Fill in all report fields with valid values' });
    }
    if (end_date < start_date) {
        return res.status(400).json({ success: false, error: 'End date cannot be before start date' });
    }
    if (existing && input.division_id !== undefined
        && (sentNoDivision ? null : integer(input.division_id)) !== existing.division_id) {
        return res.status(400).json({ success: false, error: 'The vertical of an existing report cannot be changed' });
    }
    // a non-Operational task type must be mapped to the entry's vertical (any Digilabs one without a vertical)
    const findTask = taskTypes => taskTypes.find(t => t.id === task_type_id && (division_id === null || t.division_id === division_id));

    let identity;
    if (existing) {
        // vertical and employee stay as saved; only a changed task type is looked up again
        identity = { vertical: existing.vertical, task_type: existing.task_type, employee_name: existing.employee_name };
        if (operational) {
            identity.task_type = operationalTask;
        } else if (existing.task_type_id !== task_type_id) {
            const task = findTask((await profile(req.user.id, true)).taskTypes); // Digilabs task types of the entry's vertical
            if (!task) {
                return res.status(400).json({ success: false, error: 'Select a task type mapped to the report vertical' });
            }
            identity.task_type = task.task_type;
        }
    } else {
        // the caller's vertical and task types (also for a manager's entry for a team member);
        // Super Admin: any active Digilabs vertical and its task types
        const { employeeName, divisions, taskTypes } = await profile(req.user.id, admin);
        const division = division_id === null ? { title: OPERATIONAL } : divisions.find(d => d.id === division_id);
        const task = operational ? { task_type: operationalTask } : findTask(taskTypes);
        if (!division || !task || (ownerId === req.user.id && !employeeName)) {
            return res.status(400).json({ success: false, error: 'Select a valid employee and a task type mapped to the report vertical' });
        }
        let employee_name = employeeName;
        if (ownerId !== req.user.id) {
            const members = division_id === null ? await activeUsers() : await verticalMembers(division_id, req.user.id);
            const member = members.find(user => user.id === ownerId);
            if (!member) {
                return res.status(400).json({ success: false, error: admin
                    ? 'Select an employee of the selected vertical' : 'This team member does not belong to your vertical' });
            }
            employee_name = clean(member.name);
        }
        identity = { vertical: division.title, task_type: task.task_type, employee_name };
    }
    const values = { ...identity, division_id, task_type_id, work_name, work_type, start_date, end_date, no_of_work, status, remark };
    if (existing) {
        const before = snapshot(existing);
        const after = snapshot({ ...before, ...values });
        const found = await sequelize.transaction(async transaction => {
            const [updated] = await WorkReport.update(values, { where: scope, transaction });
            if (!updated && !await WorkReport.count({ where: scope, transaction })) return false;
            // a save without any change is not logged
            if (Object.keys(fieldChanges(before, after)).length) await logEntry(req, 'updated', existing.id, before, after, transaction);
            return true;
        });
        if (!found) return missing(res);
        return res.json({ success: true });
    }
    const report = await sequelize.transaction(async transaction => {
        const created = await WorkReport.create({ ...values, user_id: ownerId }, { transaction });
        await logEntry(req, 'created', created.id, null, snapshot(created), transaction);
        return created;
    });
    res.status(201).json({ success: true, data: report });
}

// ---- audit log (work_report_history): who added / changed / deleted which entry, for whom
const LOGGED_FIELDS = ['user_id', 'employee_name', 'division_id', 'vertical', 'work_name', 'work_type', 'task_type_id',
    'task_type', 'start_date', 'end_date', 'no_of_work', 'status', 'remark'];
const snapshot = row => {
    if (!row) return null;
    const data = typeof row.get === 'function' ? row.get({ plain: true }) : row;
    return Object.fromEntries(LOGGED_FIELDS.map(field => [field, data[field] ?? null]));
};
function fieldChanges(before, after) {
    const changes = {};
    for (const field of LOGGED_FIELDS) {
        const from = before ? before[field] : null;
        const to = after ? after[field] : null;
        if (String(from ?? '') !== String(to ?? '')) changes[field] = { from, to };
    }
    return changes;
}
function logEntry(req, action, id, before, after, transaction) {
    const entry = after || before;
    return WorkReportHistory.create({
        report_id: id,
        // the link to work_reports: a deleted entry no longer exists, so its 'deleted' row has none
        work_report_id: action === 'deleted' ? null : id,
        action,
        entry_user_id: entry.user_id,
        entry_employee_name: entry.employee_name,
        actor_user_id: req.user.id,
        actor_name: clean(req.user.name) || null,
        actor_email: clean(req.user.email) || null,
        actor_role_id: req.user.jobRole?.id ?? null,
        actor_role: clean(req.user.jobRole?.role_title) || null,
        on_behalf: entry.user_id !== req.user.id,
        previous_data: before,
        changes: fieldChanges(before, after),
        next_data: after,
        ip_address: String(req.ip || '').slice(0, 64) || null
    }, { transaction });
}

function missing(res) {
    return res.status(404).json({ success: false, error: 'Report entry not found' });
}

async function remove(req, res) {
    const id = integer(req.params.id);
    if (!id) return missing(res);
    const where = await writableScope(req, id);
    const deleted = await sequelize.transaction(async transaction => {
        const entry = await WorkReport.findOne({ where, transaction, lock: transaction.LOCK.UPDATE });
        if (!entry) return false;
        await entry.destroy({ transaction });
        await logEntry(req, 'deleted', entry.id, snapshot(entry), null, transaction);
        return true;
    });
    if (!deleted) return missing(res);
    res.json({ success: true });
}

async function exportExcel(req, res) {
    const { where, status, error } = await filters(req);
    if (!where) return res.status(status).json({ success: false, error });
    const rows = await WorkReport.findAll({ where, order: reportOrder(req.query), raw: true });
    const workbook = new ExcelJS.Workbook();
    addOverallSheet(workbook, rows, 'Work reports');
    const buffer = await workbook.xlsx.writeBuffer();
    res.attachment('work-reports.xlsx').send(Buffer.from(buffer));
}

// Super Admin "Pivot report": sheets Pivot / Format (pages per vertical + employee by work type and by
// status, for entries whose End Date is in pivot_from..pivot_to) and Overall data (every entry of the grid's
// filters). Format lists every active member of each Digilabs vertical (0 = no entry; "Absent today" = full-day
// leave covering the period). A vertical or employee filter of the grid also narrows that member list.
async function exportPivot(req, res) {
    const from = dateOnly(req.query.pivot_from);
    const to = dateOnly(req.query.pivot_to) || from;
    if (!from || !to || from > to) {
        return res.status(400).json({ success: false, error: 'Choose the end date (or a from / to range) of the report' });
    }
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > 366) {
        return res.status(400).json({ success: false, error: 'The report period can be at most one year' });
    }
    const { where, status, error } = await filters(req);
    if (!where) return res.status(status).json({ success: false, error });
    const allEntries = await WorkReport.findAll({ where, order: reportOrder(req.query), raw: true });
    const periodEntries = allEntries.filter(entry => entry.end_date >= from && entry.end_date <= to);

    // the grid's vertical / employee filters also narrow the member list of the Format sheet
    let exact = {};
    try { exact = req.query.col_exact ? JSON.parse(req.query.col_exact) : {}; } catch { exact = {}; }
    const [divisions, members] = await Promise.all([
        select("SELECT id, title FROM division WHERE department_id = :departmentId AND state = 'active' ORDER BY title, id",
            { departmentId: DIGILABS_DEPARTMENT_ID }),
        // each active member once, in their first active Digilabs vertical
        select(`SELECT u.id, TRIM(u.name) AS name, d.id AS division_id, d.title AS vertical
                FROM users u
                JOIN user_divisions ud ON ud.user_id = u.id
                JOIN division d ON d.id = ud.division_id
                WHERE u.account_status = 'active' AND NULLIF(TRIM(u.name), '') IS NOT NULL
                  AND ud.id = (SELECT MIN(ud2.id) FROM user_divisions ud2
                               JOIN division d2 ON d2.id = ud2.division_id
                               WHERE ud2.user_id = u.id AND d2.department_id = :departmentId AND d2.state = 'active')
                ORDER BY u.name, u.id`, { departmentId: DIGILABS_DEPARTMENT_ID })
    ]);
    const divisionFilter = Array.isArray(exact.division_id) ? exact.division_id.map(String) : null;
    const verticalFilter = Array.isArray(exact.vertical) ? exact.vertical : null;
    const userFilter = Array.isArray(exact.user_id) ? exact.user_id.map(Number) : (integer(req.query.user_id) ? [integer(req.query.user_id)] : null);
    const keepVertical = (id, title) => (!divisionFilter || divisionFilter.includes(String(id))) && (!verticalFilter || verticalFilter.includes(title));
    const verticals = divisions.filter(d => keepVertical(d.id, d.title)).map(d => d.title);
    const roster = members.filter(m => keepVertical(m.division_id, m.vertical) && (!userFilter || userFilter.includes(m.id)));
    // on a full-day leave for the whole period (only matters for people without an entry)
    const absentIds = new Set((roster.length ? await select(`SELECT DISTINCT user_id FROM leaves
        WHERE is_deleted = 0 AND leave_day_type = 'Full day' AND from_date <= :from AND to_date >= :to
          AND user_id IN (:ids)`, { from, to, ids: roster.map(m => m.id) }) : []).map(row => row.user_id));

    const buffer = await buildPivotWorkbook({ periodEntries, allEntries, roster, verticals, absentIds, from, to });
    res.attachment(`Daily work-report_${to}.xlsx`).send(buffer);
}

module.exports = { options, list, save, remove, exportExcel, exportPivot };
