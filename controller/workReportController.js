const ExcelJS = require('exceljs');
const { Op, QueryTypes } = require('sequelize');
const { sequelize } = require('../config/databaseConfig');
const User = require('../models/User/User');
const UserDivisions = require('../models/UserDivisions/UserDivisions');
const { WorkReport, statuses } = require('../models/WorkReport/WorkReport');
const { parseId, parseDateOnly, parsePageCount } = require('../utils/validators');

const isAdmin = req => req.user.jobRole?.id === 1;
const select = (sql, replacements) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const clean = value => typeof value === 'string' ? value.trim() : '';
const dateOnly = value => /^\d{4}-\d{2}-\d{2}$/.test(clean(value)) ? parseDateOnly(clean(value)) : null;
const integer = value => ['string', 'number'].includes(typeof value) ? parseId(value) : null;

const workTypes = ['Task', 'Changes'];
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

async function options(req, res) {
    const admin = isAdmin(req);
    const data = await profile(req.user.id, admin);
    if (admin) {
        [data.reportDivisions, data.reportEmployees, data.reportTaskTypes, data.employees] = await Promise.all([
            select('SELECT DISTINCT division_id AS id, vertical AS title FROM work_reports ORDER BY title, id'),
            select('SELECT DISTINCT user_id AS id, employee_name AS name FROM work_reports ORDER BY name, id'),
            select('SELECT DISTINCT task_type_id AS id, task_type FROM work_reports ORDER BY task_type, id'),
            select(`SELECT DISTINCT u.id, u.name, ud.division_id
                    FROM users u
                    JOIN user_divisions ud ON ud.user_id = u.id
                    JOIN division d ON d.id = ud.division_id
                    WHERE u.department_id = :departmentId AND d.department_id = :departmentId
                      AND d.state = 'active' AND NULLIF(TRIM(u.name), '') IS NOT NULL
                    ORDER BY u.name, u.id, ud.division_id`, { departmentId: DIGILABS_DEPARTMENT_ID })
        ]);
    }
    res.json({ success: true, data: { ...data, admin, statuses, workTypes } });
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
        const values = exact[field].map(value => field === 'status' ? (statuses.includes(value) ? value : null) : integer(value));
        if (values.some(value => value === null)) return null;
        if (values.length) conditions.push({ [field]: { [Op.in]: values } });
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

function filters(req) {
    const conditions = gridFilters(req.query);
    if (!conditions) return null;
    const grid = conditions.length ? { [Op.and]: conditions } : {};
    if (!isAdmin(req)) return { ...grid, user_id: req.user.id };
    const where = { ...grid };
    for (const field of ['division_id', 'user_id']) {
        if (req.query[field]) {
            where[field] = integer(req.query[field]);
            if (!where[field]) return null;
        }
    }
    if (req.query.status) {
        if (!statuses.includes(req.query.status)) return null;
        where.status = req.query.status;
    }
    const from = dateOnly(req.query.from);
    const to = dateOnly(req.query.to);
    if ((req.query.from && !from) || (req.query.to && !to) || (from && to && from > to)) return null;
    if (from) where.end_date = { [Op.gte]: from };
    if (to) where.start_date = { [Op.lte]: to };
    for (const field of ['work_name', 'work_type', 'task_type']) {
        const value = clean(req.query[field]);
        if (value) where[field] = contains(field, value);
    }
    return where;
}

function reportOrder(query) {
    const column = query.order_column;
    if (typeof column !== 'string' || !Object.prototype.hasOwnProperty.call(WorkReport.rawAttributes, column) || column === 'id') {
        return [['id', column === 'id' && query.order_dir === 'desc' ? 'DESC' : 'ASC']];
    }
    return [[column, query.order_dir === 'asc' ? 'ASC' : 'DESC'], ['id', 'ASC']];
}

async function list(req, res) {
    const where = filters(req);
    if (!where) return res.status(400).json({ success: false, error: 'Invalid report filters' });
    const order = reportOrder(req.query);
    if (isAdmin(req) && req.query.limit === '-1') {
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
    const id = integer(req.params.id);
    const owner = { id, user_id: req.user.id };
    const existing = req.params.id ? await WorkReport.findOne({ where: owner }) : null;
    if (req.params.id && !existing) return missing(res);
    const input = req.body || {};
    const admin = isAdmin(req);
    const employeeId = admin && input.user_id !== undefined ? integer(input.user_id) : req.user.id;
    if (!employeeId) return res.status(400).json({ success: false, error: 'Select an employee' });
    const work_name = clean(input.work_name);
    const work_type = clean(input.work_type);
    const remark = clean(input.remark);
    const start_date = dateOnly(input.start_date);
    const end_date = dateOnly(input.end_date);
    const no_of_work = ['number', 'string'].includes(typeof input.no_of_work) ? parsePageCount(input.no_of_work) : null;
    const status = input.status;
    const division_id = integer(input.division_id);
    const task_type_id = integer(input.task_type_id);
    const validWorkType = workTypes.includes(work_type) || (existing && work_type === existing.work_type);
    if (!work_name || work_name.length > 4000 || !validWorkType ||
        remark.length > 4000 || !start_date || !end_date || !no_of_work ||
        !statuses.includes(status) || !division_id || !task_type_id) {
        return res.status(400).json({ success: false, error: 'Fill in all report fields with valid values' });
    }
    if (end_date < start_date) {
        return res.status(400).json({ success: false, error: 'End date cannot be before start date' });
    }
    if (existing && existing.division_id !== division_id) {
        return res.status(400).json({ success: false, error: 'The vertical of an existing report cannot be changed' });
    }

    let identity;
    if (existing && existing.division_id === division_id && existing.task_type_id === task_type_id) {
        identity = { vertical: existing.vertical, task_type: existing.task_type, employee_name: existing.employee_name };
    } else {
        const { employeeName, divisions, taskTypes } = await profile(employeeId, admin);
        const division = divisions.find(d => d.id === division_id);
        const task = taskTypes.find(t => t.division_id === division_id && t.id === task_type_id);
        if (admin && (!employeeName || !division)) {
            return res.status(400).json({ success: false, error: 'Select an employee and an active vertical from Digilabs' });
        }
        if (!division || !task || !employeeName) {
            return res.status(400).json({ success: false, error: 'Select a valid employee and a task type mapped to the report vertical' });
        }
        if (admin && !await UserDivisions.count({ where: { user_id: employeeId, division_id } })) {
            return res.status(400).json({ success: false, error: 'Select an employee assigned to the selected vertical' });
        }
        identity = { vertical: division.title, task_type: task.task_type, employee_name: employeeName };
    }
    const values = { ...identity, division_id, task_type_id, work_name, work_type, start_date, end_date, no_of_work, status, remark };
    if (existing) {
        const [updated] = await WorkReport.update(values, { where: owner });
        if (!updated && !await WorkReport.count({ where: owner })) return missing(res);
        return res.json({ success: true });
    }
    const report = await WorkReport.create({ ...values, user_id: employeeId });
    res.status(201).json({ success: true, data: report });
}

function missing(res) {
    return res.status(404).json({ success: false, error: 'Report entry not found' });
}

async function remove(req, res) {
    const deleted = await WorkReport.destroy({ where: { id: integer(req.params.id), user_id: req.user.id } });
    if (!deleted) return missing(res);
    res.json({ success: true });
}

async function exportExcel(req, res) {
    const where = filters(req);
    if (!where) return res.status(400).json({ success: false, error: 'Invalid report filters' });
    const rows = await WorkReport.findAll({ where, order: reportOrder(req.query), raw: true });
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Work reports', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
        ['id', 'ID', 10], ['vertical', 'Vertical', 24], ['work_name', 'Work Name', 52],
        ['work_type', 'Work Type', 22], ['task_type', 'Task Type', 24], ['start_date', 'Start Date', 16],
        ['end_date', 'End Date', 16], ['no_of_work', 'No of Work (Pages)', 22],
        ['employee_name', 'Employee Name', 26], ['user_id', 'Employee ID', 14],
        ['status', 'Status', 16], ['remark', 'Remark', 42], ['created_at', 'Created At', 24],
        ['updated_at', 'Updated At', 24]
    ].map(([key, header, width]) => ({ key, header, width, style: key.endsWith('_at') ? { numFmt: 'yyyy-mm-dd hh:mm:ss' } : {} }));
    sheet.getColumn('work_name').alignment = { wrapText: true, vertical: 'top' };
    sheet.addRows(rows);
    sheet.getRow(1).font = { bold: true };
    sheet.autoFilter = { from: 'A1', to: 'N1' };
    const buffer = await workbook.xlsx.writeBuffer();
    res.attachment('work-reports.xlsx').send(Buffer.from(buffer));
}

module.exports = { options, list, save, remove, exportExcel };
