const { Op, fn, col, literal } = require('sequelize');
const path = require('path');
const fs = require('fs');
const { sendMail } = require('../../services/mailService');
const { renderTemplate } = require('../../services/templateService');
const { recordTaskHistory, recordIssueHistory, recordWorkRequestHistory, recordTaskReviewHistory } = require('../../services/historyService');
const { parseId, parseIdList, safePathSegment, parseDateRange, parseDateOnly } = require('../../utils/validators');
const { viewableWorkRequestIdsSubquery, canActAsRequester, isSuperAdmin } = require('../../services/accessService');
const { sequelize } = require('../../config/databaseConfig');
const {
    IssueRegister,
    ChangeIssueTasktype,
    Tasks,
    IssueAssignments,
    IssueAssignmentTypes,
    IssueUserAssignments,
    IssueDocuments,
    User,
    TaskAssignments,
    TaskDocuments,
    TaskDependencies,
    UserDivisions,
    WorkRequests,
    WorkRequestManagers,
    RequestType,
    TaskType,
    JobRole,
    Division,
    Department,
    Location,
    Designation,
    RequestDivisionReference,
    TaskReviewHistory
} = require('../../models');

// Get issue register data by task ID or issue ID
const getIssueRegisterByTaskId = async (req, res) => {
    try {
        const task_id = req.params.task_id;
        const issue_id = req.params.issue_id;

        let taskId = null;

        // If issue_id is provided, get the task_id from the issue
        if (issue_id) {
            const issueIdNum = parseInt(issue_id, 10);
            if (isNaN(issueIdNum)) {
                return res.status(400).json({ success: false, error: 'Invalid issue ID' });
            }

            const issueAssignment = await IssueAssignments.findByPk(issueIdNum, {
                attributes: ['id', 'task_id']
            });

            if (!issueAssignment) {
                return res.status(404).json({ success: false, error: 'Issue not found' });
            }

            if (!issueAssignment.task_id) {
                return res.status(400).json({ success: false, error: 'Issue is not linked to a task' });
            }

            taskId = issueAssignment.task_id;
        } else if (task_id) {
            // If only task_id is provided
            taskId = parseInt(task_id, 10);
        }

        if (!taskId || isNaN(taskId)) {
            return res.status(400).json({ success: false, error: 'Either task_id or issue_id is required' });
        }

        const task = await Tasks.findByPk(taskId, { attributes: ['id', 'task_name', 'task_type_id'] });

        if (!task) {
            return res.status(404).json({ success: false, error: 'Task not found' });
        }

        const taskTypeId = task.task_type_id;

        if (!taskTypeId) {
            return res.status(400).json({ success: false, error: 'Task does not have a task_type_id associated' });
        }

        const issueRegisters = await IssueRegister.findAll({
            include: [{
                model: ChangeIssueTasktype,
                as: 'taskChangeIssues',
                where: { task_id: taskTypeId },
                attributes: ['id', 'task_id', 'change_issue_id'],
                required: true
            }],
            attributes: ['id', 'change_issue_type', 'description', 'quantification']
        });

        res.json({
            success: true,
            data: {
                task: { id: task.id, task_name: task.task_name, task_type_id: task.task_type_id },
                issue_registers: issueRegisters
            },
            message: 'Issue register data retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching issue register data:', error);
        res.status(500).json({ success: false, error: error.message, message: 'Failed to fetch issue register data' });
    }
};

// Create issue assignment
const createIssueAssignment = async (req, res) => {
    try {
        const { task_id, issue_id, requested_by_user_id, assignment_type, version, description, deadline, start_date, end_date, link, task_count = 0, intimate_team = 0, intimate_client = 0, issue_register_ids = [] } = req.body;
        
        if (!task_id && !issue_id) {
            return res.status(400).json({ success: false, error: 'Either task_id or issue_id is required' });
        }

        if (!requested_by_user_id || !assignment_type || !version) {
            return res.status(400).json({ success: false, error: 'Missing required fields: requested_by_user_id, assignment_type, version' });
        }

        // Task is V1; change requests must start at V2+
        const normalizedVersion = String(version).trim().toUpperCase();
        if (!/^V\d+$/.test(normalizedVersion) || parseInt(normalizedVersion.slice(1), 10) < 2) {
            return res.status(400).json({ success: false, error: 'Change requests must be version V2 or higher' });
        }

        // issue_register_ids arrives as an array (JSON) or a string (multipart with files);
        // validate before anything is written so a bad value never leaves a half-created issue
        const issueRegisterIds = parseIdList(req.body['issue_register_ids[]'] ?? issue_register_ids);
        if (issueRegisterIds === null) {
            return res.status(400).json({ success: false, error: 'issue_register_ids must be a list of ids' });
        }
        if (issueRegisterIds.length && await IssueRegister.count({ where: { id: issueRegisterIds } }) !== issueRegisterIds.length) {
            return res.status(400).json({ success: false, error: 'Unknown issue_register_ids' });
        }
        // optional dates of the new change: real dates, end never before start
        const changeDates = parseDateRange(start_date, end_date);
        if (changeDates.error) {
            return res.status(400).json({ success: false, error: changeDates.error });
        }
        const hasDeadline = deadline !== undefined && deadline !== null && String(deadline).trim() !== '';
        const parsedDeadline = hasDeadline ? parseDateOnly(deadline) : null;
        if (hasDeadline && !parsedDeadline) {
            return res.status(400).json({ success: false, error: 'Invalid deadline. Use YYYY-MM-DD format.' });
        }

        const actor = req.user || {};
        const actorId = actor.id || null;
        // Same labels as historyService: Creative Manager and Creative Lead are both 'manager'
        // (the token carries jobRole.id; job_role_id is not in it)
        const actorRoleId = Number(actor.jobRole?.id || actor.job_role_id);
        const actorType = actorRoleId === 1 ? 'admin' : [2, 3].includes(actorRoleId) ? 'manager' : 'user';
        const actorName = actor.name || null;
        const actorEmail = actor.email || null;

        let rootTaskId = task_id ? parseId(task_id) : null;
        let workRequestId = null;
        if (task_id && !rootTaskId) {
            return res.status(400).json({ success: false, error: 'task_id must be a valid ID' });
        }
        if (issue_id && !parseId(issue_id)) {
            return res.status(400).json({ success: false, error: 'issue_id must be a valid ID' });
        }

        if (issue_id) {
            const parentIssue = await IssueAssignments.findByPk(issue_id, {
                attributes: ['id', 'issue_id', 'task_id', 'is_deleted']
            });
            if (!parentIssue || parentIssue.is_deleted) {
                return res.status(404).json({ success: false, error: 'Parent issue not found' });
            }
            if (rootTaskId && parentIssue.task_id && parentIssue.task_id !== rootTaskId) {
                return res.status(400).json({ success: false, error: 'Parent issue does not belong to this task' });
            }
            // A change always keeps the task it belongs to (also when only issue_id is sent)
            rootTaskId = parentIssue.task_id || rootTaskId;
        }

        const rootTask = rootTaskId ? await Tasks.findByPk(rootTaskId, {
            attributes: ['id', 'work_request_id', 'status', 'is_deleted'],
            include: [{ model: WorkRequests, as: 'WorkRequest', attributes: ['id', 'user_id', 'status', 'is_deleted'] }]
        }) : null;
        if (!rootTask || rootTask.is_deleted || !rootTask.WorkRequest || rootTask.WorkRequest.is_deleted) {
            return res.status(404).json({ success: false, error: 'Task not found' });
        }
        const closedStatuses = ['cancelled', 'rejected'];
        if (closedStatuses.includes(rootTask.status)) {
            return res.status(400).json({ success: false, error: `Changes cannot be requested on a task that is ${rootTask.status}` });
        }
        if (closedStatuses.includes(rootTask.WorkRequest.status)) {
            return res.status(400).json({ success: false, error: `Changes cannot be requested on a project that is ${rootTask.WorkRequest.status}` });
        }
        if (rootTask.status !== 'completed') {
            return res.status(400).json({ success: false, error: `Changes can only be requested on a completed task (current status: ${rootTask.status})` });
        }
        workRequestId = rootTask.work_request_id;

        // Access (R2): changes are requested by the requester side (PMT): the user who raised the
        // project or a colleague in their division, as for PM approve / reject. Checked on the dump:
        // all 964 changes in issue_history were created this way.
        if (!isSuperAdmin(req.user) && !(await canActAsRequester(req.user.id, rootTask.WorkRequest.user_id))) {
            return res.status(403).json({ success: false, error: 'Only the requester of this project (or a colleague in their division) can request changes' });
        }

        if (rootTaskId && !issue_id) {
            const existingCount = await IssueAssignments.count({
                where: { task_id: rootTaskId }
            });
            if (existingCount >= 10) {
                return res.status(400).json({
                    success: false,
                    error: 'Maximum issue limit (10) reached for this task.'
                });
            }
        }

        if (issue_id && rootTaskId) {
            const chainCount = await IssueAssignments.count({
                where: { task_id: rootTaskId }
            });
            if (chainCount >= 10) {
                return res.status(400).json({
                    success: false,
                    error: 'Maximum issue chain limit (10) reached.'
                });
            }
        }

        // The change, its change types, the task / parent review update, the project re-open and
        // their history rows are saved together: a failure part-way never leaves a change without
        // its types again (43 such changes were left by the multipart crash of 21-28 Oct 2026).
        const issueAssignment = await sequelize.transaction(async (transaction) => {
            // A change on a completed project re-opens it (projects.md step 11), with history
            if (rootTask.WorkRequest.status === 'completed') {
                await WorkRequests.update({ status: 'accepted' }, { where: { id: workRequestId, status: 'completed' }, transaction });
                await recordWorkRequestHistory({
                    req,
                    transaction,
                    workRequestId,
                    action: 'reopened',
                    previousStatus: 'completed',
                    newStatus: 'accepted',
                    relatedTaskId: rootTaskId,
                    comments: 'Work request re-opened: new change requested'
                });
            }

            const issueAssignment = await IssueAssignments.create({
                issue_id: issue_id || null,
                task_id: rootTaskId,
                requested_by_user_id,
                assignment_type,
                version: normalizedVersion,
                description,
                deadline: parsedDeadline,
                start_date: changeDates.start,
                end_date: changeDates.end,
                link,
                task_count,
                intimate_team,
                intimate_client,
                status: 'm_pending',
                review: 'pending',
                notification_alert: 1
            }, { transaction });

            const actorOverride = {
                id: actorId,
                actor_type: actorType,
                name: actorName,
                email: actorEmail
            };

            await recordIssueHistory({
                req,
                transaction,
                issueAssignmentId: issueAssignment.id,
                taskId: rootTaskId, // also when only issue_id was sent (was null then)
                workRequestId,
                action: 'created',
                previousStatus: null,
                newStatus: 'm_pending',
                comments: 'Issue assignment created',
                actorOverride
            });

            if (workRequestId) {
                await recordWorkRequestHistory({
                    req,
                transaction,
                    workRequestId,
                    action: 'change_request_issue_created',
                    relatedTaskId: rootTaskId,
                    relatedIssueId: issueAssignment.id,
                    comments: 'Change request issue created',
                    actorOverride
                });
            }

            // History logs the values the task / parent change really had (before: hard-coded
            // 'pending' / 'final_approved'); only `review` changes, the review stage stays as it is.
            if (task_id) {
                const taskBefore = await Tasks.findByPk(task_id, { attributes: ['review', 'review_stage'], transaction });
                await Tasks.update({ review: 'change_request' }, { where: { id: task_id }, transaction });

                await recordTaskHistory({
                    req,
                transaction,
                    taskId: task_id,
                    workRequestId,
                    action: 'change_request_created',
                    previousReview: taskBefore?.review ?? null,
                    newReview: 'change_request',
                    previousReviewStage: taskBefore?.review_stage ?? null,
                    newReviewStage: taskBefore?.review_stage ?? null,
                    relatedIssueId: issueAssignment.id,
                    comments: `New issue request created - ${version}`,
                    actorOverride
                });

                await recordTaskReviewHistory({
                    task_id: task_id,
                    reviewer_id: requested_by_user_id,
                    reviewer_type: 'project_manager',
                    action: 'change_request',
                    comments: `New issue request created - ${version}`,
                    previous_stage: taskBefore?.review_stage ?? null,
                    new_stage: taskBefore?.review_stage ?? null,
                    transaction
                });
            }

            if (issue_id) {
                const parentIssue = await IssueAssignments.findByPk(issue_id, { attributes: ['task_id', 'review', 'review_stage'], transaction });
                await IssueAssignments.update({ review: 'change_request' }, { where: { id: issue_id }, transaction });

                await recordIssueHistory({
                    req,
                transaction,
                    issueAssignmentId: issue_id,
                    taskId: parentIssue?.task_id || rootTaskId,
                    workRequestId,
                    action: 'child_change_request_created',
                    previousReview: parentIssue?.review ?? null,
                    newReview: 'change_request',
                    previousReviewStage: parentIssue?.review_stage ?? null,
                    newReviewStage: parentIssue?.review_stage ?? null,
                    relatedIssueId: issueAssignment.id,
                    comments: `New issue request created for issue - ${version}`,
                    actorOverride
                });

                if (parentIssue && parentIssue.task_id) {
                    await recordTaskReviewHistory({
                        task_id: parentIssue.task_id,
                        reviewer_id: requested_by_user_id,
                        reviewer_type: 'project_manager',
                        action: 'change_request',
                        comments: `New issue request created for issue - ${version}`,
                        previous_stage: parentIssue.review_stage ?? null,
                        new_stage: parentIssue.review_stage ?? null,
                        transaction
                    });
                }
            }

            if (issueRegisterIds.length > 0) {
                const issueTypeLinks = issueRegisterIds.map(registerId => ({
                    issue_assignment_id: issueAssignment.id,
                    issue_register_id: registerId
                }));
                await IssueAssignmentTypes.bulkCreate(issueTypeLinks, { transaction });
            }

            return issueAssignment;
        });

        const createdIssueAssignment = await IssueAssignments.findByPk(issueAssignment.id, {
            include: [
                { model: Tasks, as: 'task', attributes: ['id', 'task_name', 'task_type_id', 'work_request_id'] },
                { model: IssueAssignments, as: 'parentIssue', attributes: ['id', 'version', 'description'] },
                { model: User, as: 'requester', attributes: ['id', 'name', 'email'] },
                { model: IssueRegister, as: 'issueTypes', through: { attributes: [] }, attributes: ['id', 'change_issue_type', 'description'] },
                {
                    model: IssueUserAssignments,
                    as: 'userAssignments',
                    attributes: ['id', 'issue_assignment_id', 'user_id'],
                    include: [{
                        model: IssueDocuments,
                        as: 'documents',
                        attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'version', 'status', 'review', 'uploaded_at', 'uploaded_by']
                    }]
                }
            ]
        });

        // Handle PMT document uploads
        if (req.files && req.files.files) {
            const files = Array.isArray(req.files.files) ? req.files.files : [req.files.files];
            const task = await Tasks.findByPk(rootTaskId, {
                attributes: ['id', 'task_name', 'work_request_id'],
                include: [{ model: WorkRequests, as: 'WorkRequest', attributes: ['id', 'project_name'] }]
            });

            const workRequest = task ? task.WorkRequest : null;
            const sanitizedProjectName = workRequest ? workRequest.project_name.replace(/[^a-zA-Z0-9]/g, '_') : 'Issue';
            const taskName = safePathSegment(task ? task.task_name : `Issue_${issueAssignment.id}`);
            const uploadDir = path.join(__dirname, '../../uploads');
            const projectFolder = path.join(uploadDir, sanitizedProjectName);
            const taskFolder = path.join(projectFolder, taskName);
            const pmtFolder = path.join(taskFolder, 'PMT');
            const versionFolder = path.join(pmtFolder, version || 'V1');

            if (!fs.existsSync(versionFolder)) {
                fs.mkdirSync(versionFolder, { recursive: true });
            }

            const userAssignment = await IssueUserAssignments.create({
                issue_assignment_id: issueAssignment.id,
                user_id: requested_by_user_id
            });

            for (const file of files) {
                const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
                const filename = file.name.replace(/[^a-zA-Z0-9.]/g, '_') + '-' + uniqueSuffix + path.extname(file.originalname || file.name);
                const tempDir = path.join('temp', 'uploads', uniqueSuffix);

                if (!fs.existsSync(tempDir)) {
                    fs.mkdirSync(tempDir, { recursive: true });
                }

                const tempFilepath = path.join(tempDir, filename);
                await file.mv(tempFilepath);

                const documentData = {
                    issue_user_assignment_id: userAssignment.id,
                    issue_assignment_id: issueAssignment.id,
                    document_name: file.name,
                    document_path: `${process.env.BASE_ROUTE}/uploads/${sanitizedProjectName}/${taskName}/PMT/${version || 'V2'}/${filename}`,
                    document_type: file.mimetype,
                    document_size: file.size,
                    version: version || 'V2',
                    status: 'uploading',
                    uploaded_at: new Date(),
                    uploaded_by: 'pmt'
                };

                const docResult = await IssueDocuments.create(documentData);

                try {
                    if (!fs.existsSync(versionFolder)) {
                        fs.mkdirSync(versionFolder, { recursive: true });
                    }

                    const finalFilepath = path.join(versionFolder, filename);
                    fs.renameSync(tempFilepath, finalFilepath);

                    await IssueDocuments.update(
                        { status: 'uploaded' },
                        { where: { id: docResult.id } }
                    );
                } catch (uploadError) {
                    console.error(`Failed to upload issue file ${filename}:`, uploadError);

                    await IssueDocuments.update(
                        { status: 'failed' },
                        { where: { id: docResult.id } }
                    );

                    try {
                        if (fs.existsSync(tempDir)) {
                            fs.rmSync(tempDir, { recursive: true, force: true });
                        }
                    } catch (cleanupError) {
                        console.error('Failed to cleanup temp directory on error:', cleanupError);
                    }

                    throw uploadError;
                }
            }
        }

        const changeType = task_id ? 'task' : 'issue';

        res.status(201).json({ success: true, data: { ...createdIssueAssignment.toJSON(), change_type: changeType }, message: 'Issue assignment created successfully' });
    } catch (error) {
        console.error('Error creating issue assignment:', error);
        res.status(500).json({ success: false, error: error.message, message: 'Failed to create issue assignment' });
    }
};

const getAllIssueRegisters = async (req, res) => {
    try {
        const issueRegisters = await IssueRegister.findAll({ attributes: ['id', 'change_issue_type', 'description', 'quantification'], order: [['id', 'ASC']] });
        res.json({ success: true, data: issueRegisters, message: 'All issue register entries retrieved successfully' });
    } catch (error) {
        console.error('Error fetching issue register data:', error);
        res.status(500).json({ success: false, error: error.message, message: 'Failed to fetch issue register data' });
    }
};

// Get issue assignments with task's managers (from request_type -> divisions)
// Returns: Task -> issues array (multiple issues can be associated with one task)
const getIssueAssignmentsWithTaskDetails = async (req, res) => {
    try {
        const { task_id, status } = req.query;
        let whereCondition = {};

        if (task_id) {
            const taskId = parseId(task_id);
            if (!taskId) {
                return res.status(400).json({ success: false, error: 'Invalid task_id' });
            }
            whereCondition.task_id = taskId;
        }
        if (status) whereCondition.status = status;

        // Division isolation: only issues of work requests this user may view
        const viewableWorkRequestIds = viewableWorkRequestIdsSubquery(req.user);
        if (viewableWorkRequestIds) {
            whereCondition[Op.and] = [{
                task_id: { [Op.in]: literal(`(SELECT t_scope.id FROM tasks t_scope WHERE t_scope.work_request_id IN ${viewableWorkRequestIds})`) }
            }];
        }

        // The result is grouped by task, so paginate over the matching task ids
        const { page, limit, offset } = req.pagination;
        const matchingTaskIds = (await IssueAssignments.findAll({
            where: { ...whereCondition, task_id: whereCondition.task_id || { [Op.ne]: null } },
            attributes: [[fn('DISTINCT', col('task_id')), 'task_id']],
            order: [['task_id', 'ASC']],
            raw: true
        })).map(row => row.task_id);
        const total = matchingTaskIds.length;
        const pageTaskIds = limit === -1 ? matchingTaskIds : matchingTaskIds.slice(offset, offset + limit);
        whereCondition.task_id = { [Op.in]: pageTaskIds };

        // Get the issue assignments of this page's tasks
        const issueAssignments = await IssueAssignments.findAll({
            where: whereCondition,
            include: [
                { model: IssueAssignments, as: 'parentIssue', attributes: ['id', 'version', 'description', 'status', 'assignment_type'] },
                { model: User, as: 'requester', attributes: ['id', 'name', 'email', 'job_role_id'], include: [{ model: JobRole, attributes: ['id', 'role_title'] }] },
                // separate: one-to-many lists load in their own query instead of multiplying the main join
                { model: IssueAssignmentTypes, as: 'issueTypeLinks', separate: true, attributes: ['id', 'issue_assignment_id', 'issue_register_id'], include: [{ model: IssueRegister, as: 'issueRegister', attributes: ['id', 'change_issue_type', 'description', 'quantification'] }] },
                { model: IssueUserAssignments, as: 'userAssignments', separate: true, attributes: ['id', 'issue_assignment_id', 'user_id'], include: [{ model: User, as: 'user', attributes: ['id', 'name', 'email', 'job_role_id'], include: [{ model: JobRole, attributes: ['id', 'role_title'] }, { model: Designation, attributes: ['id', 'designation_name'] }, { model: Department, attributes: ['id', 'department_name'] }, { model: Location, attributes: ['id', 'location_name'] }] }, { model: IssueDocuments, as: 'documents', attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'version', 'status', 'review', 'intimate_client', 'uploaded_at', 'uploaded_by'] }] }
            ]
        });

        // Get unique task IDs
        const taskIds = [...new Set(issueAssignments.map(ia => ia.task_id).filter(id => id !== null))];

        // Fetch all tasks with their details
        const tasks = await Tasks.findAll({
            where: { id: { [Op.in]: taskIds } },
            order: [['id', 'ASC']],
            include: [
                { model: RequestType, attributes: ['id', 'request_type', 'description'] },
                { model: TaskType, attributes: ['id', 'task_type', 'description'] },
                { model: WorkRequests, attributes: ['id', 'project_name', 'brand', 'description', 'priority', 'status', 'requested_at'], include: [{ model: User, as: 'users', attributes: ['id', 'name', 'email'] }] },
                { model: TaskDependencies, as: 'dependencies', separate: true, attributes: ['id', 'task_id', 'dependency_task_id'], include: [{ model: Tasks, as: 'dependencyTask', attributes: ['id', 'task_name', 'status'] }] },
                { model: TaskReviewHistory, as: 'reviewHistory', separate: true, order: [['id', 'ASC']], attributes: ['id', 'task_id', 'reviewer_id', 'reviewer_type', 'action', 'comments', 'previous_stage', 'new_stage'], include: [{ model: User, as: 'reviewer', attributes: ['id', 'name', 'email'] }] },
                { model: User, as: 'assignedUsers', attributes: ['id', 'name', 'email', 'job_role_id'], through: { attributes: [] }, include: [{ model: JobRole, attributes: ['id', 'role_title'] }, { model: Designation, attributes: ['id', 'designation_name'] }, { model: Department, attributes: ['id', 'department_name'] }, { model: Location, attributes: ['id', 'location_name'] }] }
            ]
        });

        // Get task documents and managers for all tasks
        const allTaskAssignments = await TaskAssignments.findAll({
            where: { task_id: { [Op.in]: taskIds } }
        });
        const allTaskAssignmentIds = allTaskAssignments.map(ta => ta.id);

        let taskDocumentsMap = {};
        if (allTaskAssignmentIds.length > 0) {
            const docs = await TaskDocuments.findAll({
                where: { task_assignment_id: { [Op.in]: allTaskAssignmentIds } },
                attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'version', 'status', 'review', 'intimate_client', 'task_assignment_id']
            });
            docs.forEach(doc => {
                if (!taskDocumentsMap[doc.task_assignment_id]) {
                    taskDocumentsMap[doc.task_assignment_id] = [];
                }
                taskDocumentsMap[doc.task_assignment_id].push(doc);
            });
        }

        // Group rows by task once instead of filtering the full arrays for every task
        const issuesByTaskId = new Map();
        issueAssignments.forEach(ia => {
            if (!issuesByTaskId.has(ia.task_id)) issuesByTaskId.set(ia.task_id, []);
            issuesByTaskId.get(ia.task_id).push(ia);
        });
        const taskAssignmentIdsByTaskId = new Map();
        allTaskAssignments.forEach(ta => {
            if (!taskAssignmentIdsByTaskId.has(ta.task_id)) taskAssignmentIdsByTaskId.set(ta.task_id, []);
            taskAssignmentIdsByTaskId.get(ta.task_id).push(ta.id);
        });

        // Get divisions and managers
        const requestTypeIds = [...new Set(tasks.map(t => t.request_type_id).filter(id => id !== null))];
        let managersMap = {};
        const divisionIdsByRequestType = new Map();
        if (requestTypeIds.length > 0) {
            const requestDivisionRefs = await RequestDivisionReference.findAll({
                where: { request_id: { [Op.in]: requestTypeIds } }
            });
            requestDivisionRefs.forEach(ref => {
                if (!divisionIdsByRequestType.has(ref.request_id)) divisionIdsByRequestType.set(ref.request_id, []);
                divisionIdsByRequestType.get(ref.request_id).push(ref.division_id);
            });
            const divisionIds = [...new Set(requestDivisionRefs.map(ref => ref.division_id))];

            if (divisionIds.length > 0) {
                const divisionManagers = await UserDivisions.findAll({
                    where: { division_id: { [Op.in]: divisionIds } },
                    include: [{
                        model: User,
                        where: { job_role_id: { [Op.in]: [2, 3] }, account_status: 'active' }, // Creative Managers and Leads
                        attributes: ['id', 'name', 'email', 'job_role_id'],
                        include: [
                            { model: JobRole, attributes: ['id', 'role_title'] },
                            { model: Designation, attributes: ['id', 'designation_name'] },
                            { model: Department, attributes: ['id', 'department_name'] },
                            { model: Location, attributes: ['id', 'location_name'] }
                        ]
                    }]
                });
                divisionManagers.forEach(dm => {
                    if (dm.User) {
                        if (!managersMap[dm.division_id]) {
                            managersMap[dm.division_id] = [];
                        }
                        managersMap[dm.division_id].push({
                            id: dm.User.id,
                            name: dm.User.name,
                            email: dm.User.email,
                            job_role_id: dm.User.job_role_id,
                            role_title: dm.User.JobRole ? dm.User.JobRole.role_title : null,
                            designation_name: dm.User.Designation ? dm.User.Designation.designation_name : null,
                            department_name: dm.User.Department ? dm.User.Department.department_name : null,
                            location_name: dm.User.Location ? dm.User.Location.location_name : null
                        });
                    }
                });
            }
        }

        // Build result: Task -> issues
        const result = [];

        for (const task of tasks) {
            // Get all issue assignments for this task
            const taskIssueAssignments = issuesByTaskId.get(task.id) || [];

            // Process issue types for each issue assignment
            const issues = taskIssueAssignments.map(issueAssignment => {
                const issueTypes = issueAssignment.issueTypeLinks ? issueAssignment.issueTypeLinks.map(itl => ({
                    id: itl.id,
                    issue_register_id: itl.issue_register_id,
                    change_issue_type: itl.issueRegister ? itl.issueRegister.change_issue_type : null,
                    issue_description: itl.issueRegister ? itl.issueRegister.description : null,
                    issue_quantification: itl.issueRegister ? itl.issueRegister.quantification : null
                })) : [];

                const userAssignments = issueAssignment.userAssignments ? issueAssignment.userAssignments.map(ua => ({
                    id: ua.id,
                    issue_assignment_id: ua.issue_assignment_id,
                    user_id: ua.user_id,
                    user: ua.user ? {
                        id: ua.user.id,
                        name: ua.user.name,
                        email: ua.user.email,
                        job_role_id: ua.user.job_role_id,
                        role_title: ua.user.JobRole ? ua.user.JobRole.role_title : null,
                        designation_name: ua.user.Designation ? ua.user.Designation.designation_name : null,
                        department_name: ua.user.Department ? ua.user.Department.department_name : null,
                        location_name: ua.user.Location ? ua.user.Location.location_name : null
                    } : null,
                    documents: ua.documents ? ua.documents.map(doc => ({
                        id: doc.id,
                        document_name: doc.document_name,
                        document_path: doc.document_path,
                        document_type: doc.document_type,
                        document_size: doc.document_size,
                        version: doc.version,
                        status: doc.status,
                        review: doc.review,
                        intimate_client: doc.intimate_client,
                        uploaded_at: doc.uploaded_at,
                        uploaded_by: doc.uploaded_by
                    })) : []
                })) : [];

                // Collect all documents from all user assignments for this issue
                const issueDocuments = issueAssignment.userAssignments ? issueAssignment.userAssignments.flatMap(ua => ua.documents || []) : [];

                return {
                    id: issueAssignment.id,
                    issue_id: issueAssignment.issue_id,
                    task_id: issueAssignment.task_id,
                    requested_by_user_id: issueAssignment.requested_by_user_id,
                    assignment_type: issueAssignment.assignment_type,
                    version: issueAssignment.version,
                    description: issueAssignment.description,
                    deadline: issueAssignment.deadline,
                    start_date: issueAssignment.start_date,
                    end_date: issueAssignment.end_date,
                    link: issueAssignment.link,
                    task_count: issueAssignment.task_count,
                    status: issueAssignment.status,
                    review: issueAssignment.review,
                    intimate_team: issueAssignment.intimate_team,
                    intimate_client: issueAssignment.intimate_client,
                    requester: issueAssignment.requester ? {
                        id: issueAssignment.requester.id,
                        name: issueAssignment.requester.name,
                        email: issueAssignment.requester.email,
                        job_role_id: issueAssignment.requester.job_role_id,
                        role_title: issueAssignment.requester.JobRole ? issueAssignment.requester.JobRole.role_title : null
                    } : null,
                    issue_types: issueTypes,
                    user_assignments: userAssignments,
                    issue_documents: issueDocuments.map(doc => ({
                        id: doc.id,
                        document_name: doc.document_name,
                        document_path: doc.document_path,
                        document_type: doc.document_type,
                        document_size: doc.document_size,
                        version: doc.version,
                        status: doc.status,
                        review: doc.review,
                        intimate_client: doc.intimate_client,
                        uploaded_at: doc.uploaded_at,
                        uploaded_by: doc.uploaded_by
                    }))
                };
            });

            // Get task documents
            const taskDocs = [];
            const taskAssignmentIds = taskAssignmentIdsByTaskId.get(task.id) || [];
            taskAssignmentIds.forEach(taId => {
                if (taskDocumentsMap[taId]) {
                    taskDocumentsMap[taId].forEach(doc => {
                        taskDocs.push({
                            id: doc.id,
                            document_name: doc.document_name,
                            document_path: doc.document_path,
                            document_type: doc.document_type,
                            document_size: doc.document_size,
                            version: doc.version,
                            status: doc.status,
                            review: doc.review,
                            intimate_client: doc.intimate_client,
                            task_assignment_id: doc.task_assignment_id
                        });
                    });
                }
            });

            // Get managers for this task's request_type
            const taskManagers = [];
            if (task.request_type_id) {
                const reqDivisionIds = divisionIdsByRequestType.get(task.request_type_id) || [];
                reqDivisionIds.forEach(divId => {
                    if (managersMap[divId]) {
                        taskManagers.push(...managersMap[divId]);
                    }
                });
            }

            // Process dependencies
            const dependencies = task.dependencies ? task.dependencies.map(dep => ({
                id: dep.id,
                dependency_task_id: dep.dependency_task_id,
                dependency_task: dep.dependencyTask ? {
                    id: dep.dependencyTask.id,
                    task_name: dep.dependencyTask.task_name,
                    status: dep.dependencyTask.status
                } : null
            })) : [];

            // Process review history
            const reviewHistory = task.reviewHistory ? task.reviewHistory.map(rh => ({
                id: rh.id,
                reviewer_id: rh.reviewer_id,
                reviewer_type: rh.reviewer_type,
                action: rh.action,
                comments: rh.comments,
                previous_stage: rh.previous_stage,
                new_stage: rh.new_stage,
                reviewer: rh.reviewer ? {
                    id: rh.reviewer.id,
                    name: rh.reviewer.name,
                    email: rh.reviewer.email
                } : null
            })) : [];

            result.push({
                task: {
                    id: task.id,
                    task_name: task.task_name,
                    description: task.description,
                    request_type_id: task.request_type_id,
                    request_type: task.RequestType ? {
                        id: task.RequestType.id,
                        request_type: task.RequestType.request_type,
                        description: task.RequestType.description
                    } : null,
                    task_type_id: task.task_type_id,
                    task_type: task.TaskType ? {
                        id: task.TaskType.id,
                        task_type: task.TaskType.task_type,
                        description: task.TaskType.description
                    } : null,
                    work_request_id: task.work_request_id,
                    work_request: task.WorkRequest ? {
                        id: task.WorkRequest.id,
                        project_name: task.WorkRequest.project_name,
                        brand: task.WorkRequest.brand,
                        description: task.WorkRequest.description,
                        priority: task.WorkRequest.priority,
                        status: task.WorkRequest.status,
                        requested_at: task.WorkRequest.requested_at,
                        client: task.WorkRequest.users ? {
                            id: task.WorkRequest.users.id,
                            name: task.WorkRequest.users.name,
                            email: task.WorkRequest.users.email
                        } : null
                    } : null,
                    deadline: task.deadline,
                    status: task.status,
                    version: task.version,
                    assignment_type: task.assignment_type,
                    intimate_team: task.intimate_team,
                    intimate_client: task.intimate_client,
                    task_count: task.task_count,
                    link: task.link,
                    start_date: task.start_date,
                    end_date: task.end_date,
                    review: task.review,
                    review_stage: task.review_stage,
                    assigned_users: task.assignedUsers ? task.assignedUsers.map(user => ({
                        id: user.id,
                        name: user.name,
                        email: user.email,
                        job_role_id: user.job_role_id,
                        role_title: user.JobRole ? user.JobRole.role_title : null,
                        designation_name: user.Designation ? user.Designation.designation_name : null,
                        department_name: user.Department ? user.Department.department_name : null,
                        location_name: user.Location ? user.Location.location_name : null
                    })) : [],
                    task_documents: taskDocs,
                    managers: taskManagers,
                    dependencies: dependencies,
                    review_history: reviewHistory
                },
                issues: issues
            });
        }

        res.json({
            success: true,
            data: result,
            pagination: { page, limit, total, total_pages: limit === -1 ? 1 : Math.ceil(total / limit) },
            message: 'Tasks with issue assignments retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching issue assignments with task details:', error);
        res.status(500).json({ success: false, error: error.message, message: 'Failed to fetch issue assignments with task details' });
    }
};

module.exports = {
    getIssueRegisterByTaskId,
    getAllIssueRegisters,
    createIssueAssignment,
    getIssueAssignmentsWithTaskDetails
};
