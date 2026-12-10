const { Op, col, literal } = require('sequelize');
const { sequelize } = require('../../config/databaseConfig');
const fs = require('fs');
const path = require('path');

const CrudService = require('../../services/crudService');
const {
    WorkRequests,
    WorkRequestDeferrals,
    RequestType,
    ProjectType,
    TaskType,
    User,
    WorkRequestDocuments,
    WorkRequestManagers,
    UserDivisions,
    Department,
    Division,
    JobRole,
    Location,
    Designation,
    Tasks,
    TaskDependencies,
    TaskAssignments,
    TaskDocuments,
    IssueDocuments,
    IssueUserAssignments,
    IssueAssignments,
    IssueAssignmentTypes,
    IssueRegister,
    TaskReviewHistory
} = require('../../models');

const { sendMail } = require('../../services/mailService');
const { renderTemplate } = require('../../services/templateService');
const { recordWorkRequestHistory, recordTaskHistory, recordIssueHistory, getTaskHistory: getTaskHistoryRecords, getIssueHistory: getIssueHistoryRecords } = require('../../services/historyService');
const { isSuperAdmin, isWorkRequestManager, hasManagerAccessForWorkItem, canActOnTask, isDelegatedAway, managedTaskIdsSubquery, managerProjectIdsSql, sharesDivision, assignTargetError, canViewWorkRequest, workRequestIdForTask, workRequestIdForIssue } = require('../../services/accessService');
const { pickModelFilters, pickModelFields } = require('../../utils/queryFilters');
const { parseId, parseIdArray, parseDateOnly, safePathSegment, parsePageCount, todayDateOnly } = require('../../utils/validators');
const projectCancellation = require('../../services/projectCancellationService');

const workRequestService = new CrudService(WorkRequests);
const userService = new CrudService(User);

const getAssignableUsers = async (req, res) => {
    try {
        const manager_id = req.user.id;

        // Divisions the calling manager belongs to (always resolved: defines "the manager's team")
        const managerDivisions = await UserDivisions.findAll({
            where: { user_id: manager_id },
            attributes: ['division_id']
        });
        const managerDivisionIds = managerDivisions.map(md => md.division_id);

        if (managerDivisionIds.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'You do not belong to any division'
            });
        }

        let divisionIds = managerDivisionIds; // default: the manager's own team

        // Optional: restrict to divisions that overlap a given task's request type
        if (req.query.task_id) {
            const taskId = parseInt(req.query.task_id, 10);
            if (isNaN(taskId)) {
                return res.status(400).json({ success: false, error: 'Invalid task ID' });
            }

            const task = await Tasks.findByPk(taskId, {
                attributes: ['id', 'request_type_id'],
                include: [
                    {
                        model: RequestType,
                        include: [{ model: Division, through: { attributes: [] }, attributes: ['id'] }]
                    }
                ]
            });

            if (!task) {
                return res.status(404).json({ success: false, error: 'Task not found' });
            }

            const taskDivisionIds = task.RequestType?.Divisions?.map(d => d.id) || [];
            if (taskDivisionIds.length > 0) {
                const overlap = taskDivisionIds.filter(id => managerDivisionIds.includes(id));
                // Use overlapping divisions if any; otherwise keep the manager's own team
                divisionIds = overlap.length ? overlap : managerDivisionIds;
            }
        } else {
            // work_request_id from params — narrow by the work request's request type,
            // but never reject the manager; fall back to the manager's own team
            const workRequestId = parseInt(req.params.id, 10);
            if (isNaN(workRequestId)) {
                return res.status(400).json({ success: false, error: 'Invalid work request ID' });
            }

            const workRequestResult = await workRequestService.getAll({
                where: { id: workRequestId },
                include: [
                    {
                        model: RequestType,
                        include: [{ model: Division, through: { attributes: [] }, attributes: ['id'] }]
                    }
                ],
                limit: 1
            });

            const workRequest = workRequestResult.success ? workRequestResult.data[0] : null;
            if (!workRequest) {
                return res.status(404).json({
                    success: false,
                    error: 'Work request not found'
                });
            }

            const wrDivisionIds = workRequest.RequestType?.Divisions?.map(d => d.id) || [];
            if (wrDivisionIds.length > 0) {
                const overlap = wrDivisionIds.filter(id => managerDivisionIds.includes(id));
                divisionIds = overlap.length ? overlap : managerDivisionIds;
            }
        }

        // Find all active users in these divisions
        const assignableUsersResult = await userService.getAll({
            where: {
                [Op.and]: [
                    { account_status: 'active' }
                ]
            },
            include: [
                {
                    model: Division,
                    as: 'Divisions',
                    where: { id: { [Op.in]: divisionIds } },
                    attributes: ['id', 'title'],
                    through: { attributes: [] },
                    required: true
                }
            ],
            attributes: ['id', 'name']
        });

        if (!assignableUsersResult.success) {
            return res.status(500).json({
                success: false,
                error: assignableUsersResult.error,
                message: 'Failed to fetch assignable users'
            });
        }

        // Get manager details
        const managerDetails = await userService.getById(manager_id);
        const manager = managerDetails.success ? managerDetails.data : { id: manager_id, name: 'Unknown' };

        // Get active task count (accepted + in_progress) for each user
        const userIds = assignableUsersResult.data.map(user => user.id);
        const activeTaskCounts = await TaskAssignments.findAll({
            where: {
                user_id: { [Op.in]: userIds }
            },
            include: [
                {
                    model: Tasks,
                    // live tasks of live projects only (soft-deleted tasks made the workload look too high)
                    where: {
                        status: { [Op.in]: ['pending', 'accepted', 'in_progress'] },
                        is_deleted: 0,
                        work_request_id: { [Op.in]: Tasks.sequelize.literal('(SELECT id FROM work_requests WHERE is_deleted = 0)') }
                    },
                    attributes: []
                }
            ],
            attributes: [
                'user_id',
                [Tasks.sequelize.fn('COUNT', Tasks.sequelize.col('task_id')), 'active_count']
            ],
            group: ['user_id'],
            raw: true
        });

        // Create a map of user_id to active count
        const activeCountMap = new Map();
        activeTaskCounts.forEach(count => {
            activeCountMap.set(count.user_id, parseInt(count.active_count));
        });

        // Format the response
        const formattedData = assignableUsersResult.data.map(user => ({
            id: user.id,
            name: user.id === manager_id ? 'Self' : user.name,
            activeTasks: activeCountMap.get(user.id) || 0,
            manager: {
                id: manager.id,
                name: manager.name
            },
            divisions: user.Divisions.map(div => ({
                id: div.id,
                name: div.title
            }))
        }));


        res.json({
            success: true,
            data: formattedData,
            message: 'Assignable users retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching assignable users:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to fetch assignable users'
        });
    }
};

const getAssignedWorkRequests = async (req, res) => {
    try {

        const manager_id = req.user.id;
        const { status, review, review_stages, review_stage, user_id, sort, sort_by } = req.query;
        const allowedSortFields = {
            id: 'id',
            project_name: 'project_name',
            brand: 'brand',
            priority: 'priority',
            status: 'status',
            requested_at: 'requested_at',
            created_at: 'created_at',
            deadline: 'deadline',
            user_name: [User, 'name'],
            email: [User, 'email']
        };
        const sortDirection = String(sort || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const sortField = allowedSortFields[sort_by] || 'requested_at';
        const order = [['notification_alert', 'DESC']];

        if (Array.isArray(sortField)) {
            order.push([...sortField, sortDirection]);
        } else if (sortField === 'deadline') {
            order.push([literal(`(
                IFNULL(
                    (SELECT MAX(ia.deadline)
                     FROM issue_assignments ia
                     JOIN tasks t ON t.id = ia.task_id
                     WHERE t.work_request_id = WorkRequests.id
                       AND ia.is_deleted = 0
                       AND ia.deadline IS NOT NULL),
                    (SELECT MAX(t.deadline)
                     FROM tasks t
                     WHERE t.work_request_id = WorkRequests.id
                       AND t.is_deleted = 0
                       AND t.deadline IS NOT NULL)
                )
            )`), sortDirection]);
        } else {
            order.push([sortField, sortDirection]);
        }

        let where = { is_deleted: 0 };
        const andConditions = [];
        let hasOverdue = false;
        let taskReviewIncludeWhere = { is_deleted: 0 };
        let issueReviewIncludeWhere = { is_deleted: 0 };

        if (status) {
            const statusArray = status.split(',').map(s => s.trim());

            const validStatuses = ['assigned', 'pending', 'accepted', 'in_progress', 'completed', 'rejected', 'deferred', 'cancelled', 'overdue'];
            const invalidStatuses = statusArray.filter(s => !validStatuses.includes(s));

            if (invalidStatuses.length > 0) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid status values: ${invalidStatuses.join(', ')}. Valid values are: ${validStatuses.join(', ')}`
                });
            }

            const hasOverdue = statusArray.includes('overdue');
            const normalStatuses = statusArray.filter(s => s !== 'overdue');

            const statusConditions = [];

            if (normalStatuses.length > 0) {
                if (normalStatuses.length > 1) {
                    statusConditions.push({ status: { [Op.in]: normalStatuses } });
                } else {
                    statusConditions.push({ status: normalStatuses[0] });
                }
            }

            if (hasOverdue) {
                const overdueResult = await sequelize.query(
                    `SELECT DISTINCT wr.id FROM work_requests wr
                     INNER JOIN tasks t ON t.work_request_id = wr.id AND t.is_deleted = 0
                       AND t.deadline < CURDATE()
                       AND t.status NOT IN ('completed', 'cancelled')
                       AND t.review != 'approved'
                       AND t.review_stage != 'final_approved'
                     WHERE wr.status NOT IN ('completed', 'cancelled')
                     UNION
                     SELECT DISTINCT wr.id FROM work_requests wr
                     INNER JOIN tasks t ON t.work_request_id = wr.id AND t.is_deleted = 0
                     INNER JOIN issue_assignments ia ON ia.task_id = t.id AND ia.is_deleted = 0
                       AND ia.deadline < CURDATE()
                       AND ia.status NOT IN ('completed', 'cancelled')
                       AND ia.review != 'approved'
                       AND ia.review_stage != 'final_approved'
                     WHERE wr.status NOT IN ('completed', 'cancelled')`,
                    { type: sequelize.QueryTypes.SELECT }
                );

                const overdueWorkRequestIds = overdueResult.map(r => r.id);
                if (overdueWorkRequestIds.length > 0) {
                    statusConditions.push({ id: { [Op.in]: overdueWorkRequestIds } });
                }
            }

            if (statusConditions.length > 0) {
                if (statusConditions.length === 1) {
                    andConditions.push(statusConditions[0]);
                } else {
                    andConditions.push({ [Op.or]: statusConditions });
                }
            }
        } else {
            where.status = { [Op.ne]: 'draft' };
        }
        if (review || review_stages || review_stage) {
            const taskReviewConditions = [];
            const issueReviewConditions = [];

            if (review) {
                const reviewArray = review.split(',').map(r => r.trim());

                const validReviews = ['pending', 'approved', 'change_request'];
                const invalidReviews = reviewArray.filter(r => !validReviews.includes(r));

                if (invalidReviews.length > 0) {
                    return res.status(400).json({
                        success: false,
                        error: `Invalid review values: ${invalidReviews.join(', ')}. Valid values are: ${validReviews.join(', ')}`
                    });
                }

                taskReviewConditions.push(`t.review IN ('${reviewArray.join("','")}')`);
                issueReviewConditions.push(`ia.review IN ('${reviewArray.join("','")}')`);
                taskReviewIncludeWhere.review = { [Op.in]: reviewArray };
                issueReviewIncludeWhere.review = { [Op.in]: reviewArray };
            }

            if (review_stages || review_stage) {
                const reviewStageParam = review_stages || review_stage;
                const reviewStageArray = reviewStageParam.split(',').map(rs => rs.trim());

                const validReviewStages = ['not_started', 'manager_review', 'pm_review', 'change_requested', 'final_approved'];
                const invalidReviewStages = reviewStageArray.filter(rs => !validReviewStages.includes(rs));

                if (invalidReviewStages.length > 0) {
                    return res.status(400).json({
                        success: false,
                        error: `Invalid review_stage values: ${invalidReviewStages.join(', ')}. Valid values are: ${validReviewStages.join(', ')}`
                    });
                }

                taskReviewConditions.push(`t.review_stage IN ('${reviewStageArray.join("','")}')`);
                issueReviewConditions.push(`ia.review_stage IN ('${reviewStageArray.join("','")}')`);
                taskReviewIncludeWhere.review_stage = { [Op.in]: reviewStageArray };
                issueReviewIncludeWhere.review_stage = { [Op.in]: reviewStageArray };
            }

            const taskReviewWhereSql = taskReviewConditions.join(' AND ');
            const issueReviewWhereSql = issueReviewConditions.join(' AND ');

            const reviewWorkRequestResult = await sequelize.query(
                `SELECT DISTINCT wr.id FROM work_requests wr
                 INNER JOIN tasks t ON t.work_request_id = wr.id AND t.is_deleted = 0
                 WHERE wr.is_deleted = 0 AND ${taskReviewWhereSql}
                 UNION
                 SELECT DISTINCT wr.id FROM work_requests wr
                 INNER JOIN tasks t ON t.work_request_id = wr.id AND t.is_deleted = 0
                 INNER JOIN issue_assignments ia ON ia.task_id = t.id AND ia.is_deleted = 0
                 WHERE wr.is_deleted = 0 AND ${issueReviewWhereSql}`,
                { type: sequelize.QueryTypes.SELECT }
            );

            const reviewWorkRequestIds = reviewWorkRequestResult.map(r => r.id);
            if (reviewWorkRequestIds.length > 0) {
                andConditions.push({ id: { [Op.in]: reviewWorkRequestIds } });
            } else {
                andConditions.push({ id: { [Op.in]: [] } });
            }
        }

        if (user_id) {
            const userIdInt = parseInt(user_id, 10);
            if (isNaN(userIdInt)) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid user_id. Must be a valid integer'
                });
            }
            andConditions.push({ user_id: userIdInt });
        }

        if (req.filters) {
            const { user_name, username, status, review, review_stages, review_stage, ...otherFilters } = req.filters;
            Object.entries(pickModelFilters(WorkRequests, otherFilters)).forEach(([key, value]) => {
                andConditions.push({ [key]: value });
            });
        }

        if (req.search.term && req.search.fields.length > 0) {
            const searchFields = req.search.fields;
            const hasUserNameSearch = searchFields.includes('user_name') || searchFields.includes('username');
            const directSearchFields = pickModelFields(WorkRequests, searchFields.filter(field => field !== 'user_name' && field !== 'username'));

            const orConditions = [];

            if (directSearchFields.length > 0) {
                directSearchFields.forEach(field => {
                    orConditions.push({
                        [field]: { [Op.like]: `%${req.search.term}%` }
                    });
                });
            }

            if (hasUserNameSearch) {
                const matchingUsers = await User.findAll({
                    where: {
                        name: { [Op.like]: `%${req.search.term}%` }
                    },
                    attributes: ['id']
                });

                if (matchingUsers.length > 0) {
                    const userIds = matchingUsers.map(u => u.id);
                    orConditions.push({ user_id: { [Op.in]: userIds } });
                }
            }

            if (orConditions.length > 0) {
                andConditions.push({ [Op.or]: orConditions });
            }
        }

        // The caller's projects: requests they manage, plus requests with a task delegated to them
        // (Manager -> Manager delegation: they are the task's assignee or in its 'assigned' history).
        // Before, only work_request_managers counted and the delegated manager never saw the project.
        andConditions.push({ id: { [Op.in]: literal(managerProjectIdsSql(manager_id)) } });

        if (andConditions.length > 0) {
            where[Op.and] = andConditions;
        }

        const result = await workRequestService.getAll({
            where,
            attributes: { exclude: ['request_type_id', 'requested_manager_link_id', 'updated_at'] },
            include: [
                { model: User, as: 'users', foreignKey: 'user_id', attributes: { exclude: ['password', 'created_at', 'updated_at', 'department_id', 'job_role_id', 'location_id', 'designation_id', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] } },
                { model: RequestType, attributes: { exclude: ['division_id', 'created_at', 'updated_at'] }, include: [{ model: Division, through: { attributes: [] }, attributes: { exclude: ['created_at', 'updated_at', 'department_id'] } }] },
                {
                    model: Tasks,
                    attributes: ['id', 'task_name', 'description', 'request_type_id', 'task_type_id', 'work_request_id', 'deadline', 'status', 'version', 'assignment_type', 'intimate_team', 'intimate_client', 'task_count', 'link', 'start_date', 'end_date', 'review', 'review_stage', 'created_at', 'updated_at'],
                    where: taskReviewIncludeWhere,
                    required: false,
                    include: [
                        {
                            model: User,
                            as: 'assignedUsers',
                            attributes: ['id', 'name', 'email'],
                            through: { attributes: [] }
                        },
                        {
                            model: TaskAssignments,
                            include: [
                                {
                                    model: TaskDocuments,
                                    attributes: ['id', 'document_name', 'document_path', 'uploaded_at', 'status', 'version', 'review']
                                }
                            ]
                        },
                        {
                            model: IssueAssignments,
                            as: 'issueAssignments',
                            where: issueReviewIncludeWhere,
                            required: false,
                            include: [
                                {
                                    model: IssueAssignmentTypes,
                                    as: 'issueTypeLinks',
                                    include: [
                                        {
                                            model: IssueRegister,
                                            as: 'issueRegister'
                                        }
                                    ]
                                },
                                {
                                    model: User,
                                    as: 'requester',
                                    attributes: ['id', 'name', 'email']
                                }
                            ]
                        }
                    ]
                }
            ],
            // limit=-1 = all rows (a raw LIMIT -1 was a SQL error -> 500)
            ...(req.pagination.limit === -1 ? {} : { limit: req.pagination.limit, offset: req.pagination.offset }),
            order
        });

        if (result.success) {
            const managerId = req.user.id;

            // Calculate total notification count: count of work requests with notification_alert = 1
            const totalNotificationAlert = result.data.filter(wr => wr.notification_alert == 1).length;

            // Collect unique user IDs
            const userIds = [...new Set(result.data.map(wr => wr.user_id))];

            // Fetch complete user details
            const users = await User.findAll({
                where: { id: { [Op.in]: userIds } },
                include: [
                    { model: Department, attributes: ['id', 'department_name'] },
                    { model: JobRole, attributes: ['id', 'role_title'] },
                    { model: Location, attributes: ['id', 'location_name'] },
                    { model: Designation, attributes: ['id', 'designation_name'] },
                    {
                        model: Division,
                        as: 'Divisions',
                        attributes: ['id', 'title'],
                        through: { attributes: [] }
                    }
                ],
                attributes: { exclude: ['password', 'created_at', 'updated_at', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] }
            });

            const userMap = new Map(users.map(u => [u.id, u.toJSON()]));

            // Add deadline field and complete user details for each work request
            for (const workRequest of result.data) {
                if (workRequest.Tasks && workRequest.Tasks.length > 0) {
                    const latestDeadline = workRequest.Tasks.reduce((latest, task) => {
                        return task.deadline && (!latest || task.deadline > latest) ? task.deadline : latest;
                    }, null);
                    workRequest.dataValues.deadline = latestDeadline;
                } else {
                    workRequest.dataValues.deadline = null;
                }

                // Replace users with complete details
                workRequest.dataValues.users = userMap.get(workRequest.user_id);
            }

            res.json({ success: true, data: result.data, pagination: req.pagination, notification_alert_count: totalNotificationAlert });
        } else {
            res.status(500).json({ success: false, error: result.error });
        }
    } catch (error) {
        console.error('Error fetching assigned work requests:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const getAssignedWorkRequestById = async (req, res) => {
    try {

        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }
        const user_id = req.user.id;
        const user_type = req.user.userType;

        let workRequest = null;
        let hasAccess = false;

        // First, try to get work request if user is a manager assigned to it
        if (user_type === 'user') {
            const managerResult = await workRequestService.getAll({
                where: { id },
                attributes: { exclude: ['request_type_id', 'requested_manager_link_id', 'updated_at'] },
                include: [
                    {
                        model: WorkRequestManagers,
                        where: { manager_id: user_id },
                        required: true,
                        attributes: []
                    },
                    {
                        model: User, as: 'users', attributes: { exclude: ['password', 'created_at', 'updated_at', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] },
                        include: [
                            { model: Department, attributes: ['id', 'department_name'] },
                            { model: JobRole, attributes: ['id', 'role_title'] },
                            { model: Location, attributes: ['id', 'location_name'] },
                            { model: Designation, attributes: ['id', 'designation_name'] },
                            {
                                model: Division,
                                as: 'Divisions',
                                attributes: ['id', 'title'],
                                through: { attributes: [] }
                            }
                        ]
                    },
                    { model: RequestType, attributes: { exclude: ['division_id', 'created_at', 'updated_at'] }, include: [{ model: Division, through: { attributes: [] }, attributes: { exclude: ['created_at', 'updated_at', 'department_id'] } }] },
                    { model: ProjectType, attributes: { exclude: ['created_at', 'updated_at'] } },
                    { model: WorkRequestDocuments, attributes: { exclude: ['created_at', 'updated_at'] } },
                    {
                        model: Tasks,
                        where: { is_deleted: 0 },
                        required: false,
                        attributes: ['id', 'task_name', 'description', 'request_type_id', 'task_type_id', 'work_request_id', 'deadline', 'status', 'version', 'assignment_type', 'intimate_team', 'intimate_client', 'task_count', 'link', 'start_date', 'end_date', 'review', 'review_stage', 'created_at', 'updated_at', 'shared_with_client_at'],
                        include: [
                            {
                                model: TaskAssignments,
                                include: [
                                    {
                                        model: User,
                                        attributes: ['id', 'name', 'email']
                                    },
                                    {
                                        model: TaskDocuments,
                                        attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'uploaded_at', 'status', 'version', 'review']
                                    }
                                ]
                            },
                            {
                                model: TaskType,
                                attributes: ['id', 'task_type', 'description']
                            },
                            {
                                model: RequestType,
                                attributes: ['id', 'request_type', 'description']
                            },
                            {
                                model: TaskDependencies,
                                as: 'dependencies',
                                include: [
                                    {
                                        model: Tasks,
                                        as: 'dependencyTask',
                                        attributes: ['id', 'task_name', 'deadline', 'status']
                                    }
                                ]
                            },
                            {
                                model: TaskReviewHistory,
                                as: 'reviewHistory',
                                attributes: ['id', 'reviewer_id', 'reviewer_type', 'action', 'comments', 'previous_stage', 'new_stage', 'created_at'],
                                include: [
                                    {
                                        model: User,
                                        as: 'reviewer',
                                        attributes: ['id', 'name', 'email']
                                    }
                                ]
                            },
                            {
                                model: IssueAssignments,
                                as: 'issueAssignments',
                                where: { is_deleted: 0 },
                                required: false,
                                include: [
                                    {
                                        model: IssueAssignmentTypes,
                                        as: 'issueTypeLinks',
                                        include: [
                                            {
                                                model: IssueRegister,
                                                as: 'issueRegister'
                                            }
                                        ]
                                    },
                                    {
                                        model: User,
                                        as: 'requester',
                                        attributes: ['id', 'name', 'email']
                                    },
                                    {
                                        model: IssueUserAssignments,
                                        as: 'userAssignments',
                                        attributes: ['id', 'user_id', 'created_at', 'updated_at'],
                                        include: [
                                            {
                                                model: User,
                                                as: 'user',
                                                attributes: ['id', 'name', 'email'],
                                                include: [
                                                    {
                                                        model: Division,
                                                        as: 'Divisions',
                                                        attributes: ['id', 'title'],
                                                        through: { attributes: [] }
                                                    }
                                                ]
                                            },
                                            {
                                                model: IssueDocuments,
                                                as: 'documents',
                                                attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'uploaded_at', 'status', 'version', 'review', 'uploaded_by']
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    }
                ],
                limit: 1
            });

            if (managerResult.success && managerResult.data.length > 0) {
                workRequest = managerResult.data[0];
                hasAccess = true;
            }
        }

        // If not a manager or manager access failed, check if user is assigned to tasks in this work request
        if (!hasAccess) {
            // Check if user is assigned to any tasks in this work request
            const taskCheck = await Tasks.findAll({
                where: { work_request_id: id, is_deleted: 0 },
                include: [
                    {
                        model: TaskAssignments,
                        where: { user_id: user_id },
                        required: true,
                        attributes: []
                    }
                ],
                limit: 1
            });

            if (taskCheck.length > 0) {
                // User is assigned to tasks, get the work request
                const userResult = await workRequestService.getAll({
                    where: { id },
                    attributes: { exclude: ['request_type_id', 'requested_manager_link_id', 'updated_at'] },
                    include: [
                        {
                            model: User, as: 'users', attributes: { exclude: ['password', 'created_at', 'updated_at', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] },
                            include: [
                                { model: Department, attributes: ['id', 'department_name'] },
                                { model: JobRole, attributes: ['id', 'role_title'] },
                                { model: Location, attributes: ['id', 'location_name'] },
                                { model: Designation, attributes: ['id', 'designation_name'] },
                                {
                                    model: Division,
                                    as: 'Divisions',
                                    attributes: ['id', 'title'],
                                    through: { attributes: [] }
                                }
                            ]
                        },
                        { model: RequestType, attributes: { exclude: ['division_id', 'created_at', 'updated_at'] }, include: [{ model: Division, through: { attributes: [] }, attributes: { exclude: ['created_at', 'updated_at', 'department_id'] } }] },
                        { model: ProjectType, attributes: { exclude: ['created_at', 'updated_at'] } },
                        { model: WorkRequestDocuments, attributes: { exclude: ['created_at', 'updated_at'] } },
                        {
                            model: Tasks,
                            where: { is_deleted: 0 },
                            required: false,
                            attributes: ['id', 'task_name', 'description', 'request_type_id', 'task_type_id', 'work_request_id', 'deadline', 'status', 'version', 'assignment_type', 'intimate_team', 'intimate_client', 'task_count', 'link', 'start_date', 'end_date', 'review', 'review_stage', 'created_at', 'updated_at'],
                            include: [
                                {
                                    model: TaskAssignments,
                                    include: [
                                        {
                                            model: User,
                                            attributes: ['id', 'name', 'email']
                                        },
                                        {
                                            model: TaskDocuments,
                                            attributes: ['id', 'document_name', 'document_path', 'document_size', 'uploaded_at', 'status', 'version', 'review']
                                        }
                                    ]
                                },
                                {
                                    model: TaskType,
                                    attributes: ['id', 'task_type', 'description']
                                },
                                {
                                    model: RequestType,
                                    attributes: ['id', 'request_type', 'description']
                                },
                                {
                                    model: TaskDependencies,
                                    as: 'dependencies',
                                    include: [
                                        {
                                            model: Tasks,
                                            as: 'dependencyTask',
                                            attributes: ['id', 'task_name', 'deadline', 'status']
                                        }
                                    ]
                                },
                                {
                                    model: TaskReviewHistory,
                                    as: 'reviewHistory',
                                    attributes: ['id', 'reviewer_id', 'reviewer_type', 'action', 'comments', 'previous_stage', 'new_stage', 'created_at'],
                                    include: [
                                        {
                                            model: User,
                                            as: 'reviewer',
                                            attributes: ['id', 'name', 'email']
                                        }
                                    ]
                                },
                                {
                                    model: IssueAssignments,
                                    as: 'issueAssignments',
                                    where: { is_deleted: 0 },
                                    required: false,
                                    include: [
                                        {
                                            model: IssueAssignmentTypes,
                                            as: 'issueTypeLinks',
                                            include: [
                                                {
                                                    model: IssueRegister,
                                                    as: 'issueRegister'
                                                }
                                            ]
                                        },
                                        {
                                            model: User,
                                            as: 'requester',
                                            attributes: ['id', 'name', 'email']
                                        },
                                        {
                                            model: IssueUserAssignments,
                                            as: 'userAssignments',
                                            attributes: ['id', 'user_id', 'created_at', 'updated_at'],
                                            include: [
                                                {
                                                    model: User,
                                                    as: 'user',
                                                    attributes: ['id', 'name', 'email'],
                                                    include: [
                                                        {
                                                            model: Division,
                                                            as: 'Divisions',
                                                            attributes: ['id', 'title'],
                                                            through: { attributes: [] }
                                                        }
                                                    ]
                                                },
                                                {
                                                    model: IssueDocuments,
                                                    as: 'documents',
                                                    attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'uploaded_at', 'status', 'version', 'review', 'uploaded_by']
                                                }
                                            ]
                                        }
                                    ]
                                }
                            ]
                        }
                    ],
                    limit: 1
                });

                if (userResult.success && userResult.data.length > 0) {
                    workRequest = userResult.data[0];
                    hasAccess = true;
                }
            }
        }

        // Check if logged in user is a creative manager in the same division as any task-assigned user
        if (!hasAccess) {
            const divisionManagerCheck = await sequelize.query(
                `SELECT COUNT(*) AS cnt
                 FROM task_assignments ta
                 JOIN tasks t ON t.id = ta.task_id AND t.is_deleted = 0 AND t.work_request_id = :workRequestId
                 JOIN user_divisions ud_assignee ON ud_assignee.user_id = ta.user_id
                 JOIN user_divisions ud_manager ON ud_manager.division_id = ud_assignee.division_id AND ud_manager.user_id = :userId
                 JOIN users u ON u.id = ud_manager.user_id AND u.job_role_id IN (2, 3)`,
                { replacements: { workRequestId: id, userId: user_id }, type: sequelize.QueryTypes.SELECT }
            );

            if (divisionManagerCheck[0].cnt > 0) {
                const divResult = await workRequestService.getAll({
                    where: { id },
                    attributes: { exclude: ['request_type_id', 'requested_manager_link_id', 'updated_at'] },
                    include: [
                        {
                            model: User, as: 'users', attributes: { exclude: ['password', 'created_at', 'updated_at', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] },
                            include: [
                                { model: Department, attributes: ['id', 'department_name'] },
                                { model: JobRole, attributes: ['id', 'role_title'] },
                                { model: Location, attributes: ['id', 'location_name'] },
                                { model: Designation, attributes: ['id', 'designation_name'] },
                                { model: Division, as: 'Divisions', attributes: ['id', 'title'], through: { attributes: [] } }
                            ]
                        },
                        { model: RequestType, attributes: { exclude: ['division_id', 'created_at', 'updated_at'] }, include: [{ model: Division, through: { attributes: [] }, attributes: { exclude: ['created_at', 'updated_at', 'department_id'] } }] },
                        { model: ProjectType, attributes: { exclude: ['created_at', 'updated_at'] } },
                        { model: WorkRequestDocuments, attributes: { exclude: ['created_at', 'updated_at'] } },
                        {
                            model: Tasks,
                            where: { is_deleted: 0 },
                            required: false,
                            attributes: ['id', 'task_name', 'description', 'request_type_id', 'task_type_id', 'work_request_id', 'deadline', 'status', 'version', 'assignment_type', 'intimate_team', 'intimate_client', 'task_count', 'link', 'start_date', 'end_date', 'review', 'review_stage', 'created_at', 'updated_at', 'shared_with_client_at'],
                            include: [
                                {
                                    model: TaskAssignments,
                                    include: [
                                        { model: User, attributes: ['id', 'name', 'email'] },
                                        { model: TaskDocuments, attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'uploaded_at', 'status', 'version', 'review'] }
                                    ]
                                },
                                { model: TaskType, attributes: ['id', 'task_type', 'description'] },
                                { model: RequestType, attributes: ['id', 'request_type', 'description'] },
                                { model: TaskDependencies, as: 'dependencies', include: [{ model: Tasks, as: 'dependencyTask', attributes: ['id', 'task_name', 'deadline', 'status'] }] },
                                { model: TaskReviewHistory, as: 'reviewHistory', attributes: ['id', 'reviewer_id', 'reviewer_type', 'action', 'comments', 'previous_stage', 'new_stage', 'created_at'], include: [{ model: User, as: 'reviewer', attributes: ['id', 'name', 'email'] }] },
                                {
                                    model: IssueAssignments,
                                    as: 'issueAssignments',
                                    where: { is_deleted: 0 },
                                    required: false,
                                    include: [
                                        { model: IssueAssignmentTypes, as: 'issueTypeLinks', include: [{ model: IssueRegister, as: 'issueRegister' }] },
                                        { model: User, as: 'requester', attributes: ['id', 'name', 'email'] },
                                        { model: IssueUserAssignments, as: 'userAssignments', attributes: ['id', 'user_id', 'created_at', 'updated_at'], include: [{ model: User, as: 'user', attributes: ['id', 'name', 'email'] }, { model: IssueDocuments, as: 'documents', attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'uploaded_at', 'status', 'version', 'review'] }] }
                                    ]
                                }
                            ]
                        }
                    ],
                    limit: 1
                });

                if (divResult.success && divResult.data.length > 0) {
                    workRequest = divResult.data[0];
                    hasAccess = true;
                }
            }
        }

        if (!hasAccess || !workRequest) {
            return res.status(404).json({ success: false, error: 'Assigned work request not found' });
        }

        // Fetch complete user details with associations
        if (workRequest.users) {
            const userDetails = await User.findByPk(workRequest.users.id, {
                include: [
                    { model: Department, attributes: ['id', 'department_name'] },
                    { model: JobRole, attributes: ['id', 'role_title'] },
                    { model: Location, attributes: ['id', 'location_name'] },
                    { model: Designation, attributes: ['id', 'designation_name'] },
                    {
                        model: Division,
                        as: 'Divisions',
                        attributes: ['id', 'title'],
                        through: { attributes: [] }
                    }
                ],
                attributes: { exclude: ['password', 'created_at', 'updated_at', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] }
            });
            workRequest.dataValues.users = userDetails.toJSON();
        }

        // Get user task counts (accepted + in_progress) for all assigned users
        const allAssignedUserIds = [];
        if (workRequest.Tasks && workRequest.Tasks.length > 0) {
            for (const task of workRequest.Tasks) {
                if (task.TaskAssignments && task.TaskAssignments.length > 0) {
                    for (const assignment of task.TaskAssignments) {
                        if (assignment.User && assignment.User.id) {
                            allAssignedUserIds.push(assignment.User.id);
                        }
                    }
                }
            }
        }

        // Remove duplicates
        const uniqueUserIds = [...new Set(allAssignedUserIds)];

        let userTaskCounts = {};
        if (uniqueUserIds.length > 0) {
            // Get pending tasks count (status: pending)
            const pendingCounts = await TaskAssignments.findAll({
                where: {
                    user_id: { [Op.in]: uniqueUserIds }
                },
                include: [
                    {
                        model: Tasks,
                        where: { status: 'pending', intimate_team: 1 },
                        attributes: []
                    }
                ],
                attributes: [
                    'user_id',
                    [Tasks.sequelize.fn('COUNT', Tasks.sequelize.col('task_id')), 'pending_count']
                ],
                group: ['user_id'],
                raw: true
            });

            // Get accepted tasks count (status: accepted)
            const acceptedCounts = await TaskAssignments.findAll({
                where: {
                    user_id: { [Op.in]: uniqueUserIds }
                },
                include: [
                    {
                        model: Tasks,
                        where: { status: 'accepted', intimate_team: 1 },
                        attributes: []
                    }
                ],
                attributes: [
                    'user_id',
                    [Tasks.sequelize.fn('COUNT', Tasks.sequelize.col('task_id')), 'accepted_count']
                ],
                group: ['user_id'],
                raw: true
            });

            // Get in_progress tasks count
            const inProgressCounts = await TaskAssignments.findAll({
                where: {
                    user_id: { [Op.in]: uniqueUserIds }
                },
                include: [
                    {
                        model: Tasks,
                        where: { status: 'in_progress', intimate_team: 1 },
                        attributes: []
                    }
                ],
                attributes: [
                    'user_id',
                    [Tasks.sequelize.fn('COUNT', Tasks.sequelize.col('task_id')), 'in_progress_count']
                ],
                group: ['user_id'],
                raw: true
            });

            // Get issue counts
            const issuePendingCounts = await IssueUserAssignments.findAll({
                where: { user_id: { [Op.in]: uniqueUserIds } },
                include: [{
                    model: IssueAssignments,
                    as: 'issueAssignment',
                    where: { status: 'm_pending', intimate_team: 1 },
                    attributes: []
                }],
                attributes: ['user_id', [IssueAssignments.sequelize.fn('COUNT', IssueAssignments.sequelize.col('issue_assignment_id')), 'pending_count']],
                group: ['user_id'],
                raw: true
            });

            const issueAcceptedCounts = await IssueUserAssignments.findAll({
                where: { user_id: { [Op.in]: uniqueUserIds } },
                include: [{
                    model: IssueAssignments,
                    as: 'issueAssignment',
                    where: { status: 'm_accepted', intimate_team: 1 },
                    attributes: []
                }],
                attributes: ['user_id', [IssueAssignments.sequelize.fn('COUNT', IssueAssignments.sequelize.col('issue_assignment_id')), 'accepted_count']],
                group: ['user_id'],
                raw: true
            });

            const issueInProgressCounts = await IssueUserAssignments.findAll({
                where: { user_id: { [Op.in]: uniqueUserIds } },
                include: [{
                    model: IssueAssignments,
                    as: 'issueAssignment',
                    where: { status: 'in_progress', intimate_team: 1 },
                    attributes: []
                }],
                attributes: ['user_id', [IssueAssignments.sequelize.fn('COUNT', IssueAssignments.sequelize.col('issue_assignment_id')), 'in_progress_count']],
                group: ['user_id'],
                raw: true
            });

            // Organize counts
            pendingCounts.forEach(count => {
                if (!userTaskCounts[count.user_id]) {
                    userTaskCounts[count.user_id] = { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                }
                userTaskCounts[count.user_id].pending = parseInt(count.pending_count);
            });

            acceptedCounts.forEach(count => {
                if (!userTaskCounts[count.user_id]) {
                    userTaskCounts[count.user_id] = { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                }
                userTaskCounts[count.user_id].accepted = parseInt(count.accepted_count);
            });

            inProgressCounts.forEach(count => {
                if (!userTaskCounts[count.user_id]) {
                    userTaskCounts[count.user_id] = { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                }
                userTaskCounts[count.user_id].in_progress = parseInt(count.in_progress_count);
            });

            issuePendingCounts.forEach(count => {
                if (!userTaskCounts[count.user_id]) {
                    userTaskCounts[count.user_id] = { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                }
                userTaskCounts[count.user_id].issuePending = parseInt(count.pending_count);
            });

            issueAcceptedCounts.forEach(count => {
                if (!userTaskCounts[count.user_id]) {
                    userTaskCounts[count.user_id] = { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                }
                userTaskCounts[count.user_id].issueAccepted = parseInt(count.accepted_count);
            });

            issueInProgressCounts.forEach(count => {
                if (!userTaskCounts[count.user_id]) {
                    userTaskCounts[count.user_id] = { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                }
                userTaskCounts[count.user_id].issueInProgress = parseInt(count.in_progress_count);
            });
        }

        // Add task counts to assigned users in the response
        if (workRequest.Tasks && workRequest.Tasks.length > 0) {
            for (const task of workRequest.Tasks) {
                if (task.TaskAssignments && task.TaskAssignments.length > 0) {
                    for (const assignment of task.TaskAssignments) {
                        if (assignment.User && assignment.User.id) {
                            const counts = userTaskCounts[assignment.User.id] || { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                            assignment.User.dataValues.pendingTasksCount = counts.pending;
                            assignment.User.dataValues.acceptedTasksCount = counts.accepted;
                            assignment.User.dataValues.inProgressTasksCount = counts.in_progress;
                            assignment.User.dataValues.totalActiveTasks = counts.pending + counts.accepted + counts.in_progress;
                            assignment.User.dataValues.issuePendingCount = counts.issuePending;
                            assignment.User.dataValues.issueAcceptedCount = counts.issueAccepted;
                            assignment.User.dataValues.issueInProgressCount = counts.issueInProgress;
                            assignment.User.dataValues.totalActiveIssues = counts.issuePending + counts.issueAccepted + counts.issueInProgress;
                        }
                    }
                }
            }
        }

        // Collect all unique users from tasks with their full details
        const taskUsers = [];
        const userIds = new Set();

        if (workRequest.Tasks && workRequest.Tasks.length > 0) {
            for (const task of workRequest.Tasks) {
                if (task.TaskAssignments && task.TaskAssignments.length > 0) {
                    for (const assignment of task.TaskAssignments) {
                        if (assignment.User && assignment.User.id && !userIds.has(assignment.User.id)) {
                            userIds.add(assignment.User.id);

                            // Get full user details with associations
                            const userDetails = await User.findByPk(assignment.User.id, {
                                include: [
                                    { model: Department, attributes: ['id', 'department_name'] },
                                    { model: JobRole, attributes: ['id', 'role_title'] },
                                    { model: Location, attributes: ['id', 'location_name'] },
                                    { model: Designation, attributes: ['id', 'designation_name'] },
                                    {
                                        model: Division,
                                        as: 'Divisions',
                                        attributes: ['id', 'title'],
                                        through: { attributes: [] }
                                    }
                                ],
                                attributes: { exclude: ['password', 'created_at', 'updated_at', 'department_id', 'job_role_id', 'location_id', 'designation_id', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] }
                            });

                            if (userDetails) {
                                const counts = userTaskCounts[assignment.User.id] || { pending: 0, accepted: 0, in_progress: 0, issuePending: 0, issueAccepted: 0, issueInProgress: 0 };
                                taskUsers.push({
                                    ...userDetails.toJSON(),
                                    pendingTasksCount: counts.pending,
                                    acceptedTasksCount: counts.accepted,
                                    inProgressTasksCount: counts.in_progress,
                                    totalActiveTasks: counts.pending + counts.accepted + counts.in_progress,
                                    issuePendingCount: counts.issuePending,
                                    issueAcceptedCount: counts.issueAccepted,
                                    issueInProgressCount: counts.issueInProgress,
                                    totalActiveIssues: counts.issuePending + counts.issueAccepted + counts.issueInProgress
                                });
                            }
                        }
                    }
                }
            }
        }

        // Add task users to the work request response
        workRequest.dataValues.taskUsers = taskUsers;

        // Calculate project deadline from tasks
        let projectDeadline = null;
        if (workRequest.Tasks && workRequest.Tasks.length > 0) {
            const deadlines = workRequest.Tasks
                .map(task => task.deadline)
                .filter(deadline => deadline !== null && deadline !== undefined)
                .map(deadline => new Date(deadline));
            if (deadlines.length > 0) {
                projectDeadline = new Date(Math.max(...deadlines));
            }
        }
        workRequest.dataValues.deadline = projectDeadline;

        // Reset notification_alert to 0 for all tasks in this work request where it is 1
        if (workRequest.Tasks && workRequest.Tasks.length > 0) {
            const taskIds = workRequest.Tasks.map(t => t.id);
            await Tasks.update(
                { notification_alert: 0 },
                { where: { id: { [Op.in]: taskIds }, notification_alert: 1 } }
            );
        }

        // Reset notification_alert to 0 for the work request
        await WorkRequests.update(
            { notification_alert: 0 },
            { where: { id, notification_alert: 1 } }
        );

        const responseData = workRequest.get({ plain: true });

        if (responseData.Tasks && Array.isArray(responseData.Tasks)) {
            responseData.Tasks = responseData.Tasks.map(task => {
                if (task.issueAssignments && Array.isArray(task.issueAssignments)) {
                    task.issueAssignments = task.issueAssignments.map(issue => {
                        const formattedIssue = { ...issue };
                        if (issue.userAssignments && Array.isArray(issue.userAssignments)) {
                            formattedIssue.assignedUsers = issue.userAssignments.map(ua => ({
                                id: ua.id,
                                user_id: ua.user_id,
                                user: ua.user ? {
                                    id: ua.user.id,
                                    name: ua.user.name,
                                    email: ua.user.email,
                                    divisions: ua.user.Divisions ? ua.user.Divisions.map(d => ({
                                        id: d.id,
                                        title: d.title
                                    })) : []
                                } : null,
                                documents: ua.documents
                            }));
                        }
                        return formattedIssue;
                    });
                }
                return task;
            });
        }

        res.json({ success: true, data: responseData });
    } catch (error) {
        console.error('Error fetching assigned work request:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const acceptWorkRequest = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }
        const manager_id = req.user.id;

        // Check if work request exists and is assigned to this manager, get all needed data in one query
        const existingResult = await workRequestService.getAll({
            where: { id },
            include: [
                {
                    model: WorkRequestManagers,
                    where: { manager_id: manager_id },
                    required: true,
                    attributes: []
                },
                {
                    model: User,
                    as: 'users',
                    attributes: ['id', 'name', 'email']
                },
                {
                    model: RequestType,
                    include: [{ model: Division, through: { attributes: [] }, attributes: ['id'] }]
                }
            ],
            limit: 1
        });

        if (!existingResult.success || existingResult.data.length === 0) {
            return res.status(404).json({ success: false, error: 'Work request not found or not assigned to you' });
        }

        const workRequest = existingResult.data[0];
        if (workRequest.status === 'accepted') {
            return res.status(400).json({ success: false, error: 'Work request is already accepted' });
        }
        // Only a new (or deferred and resubmitted) request can be accepted; accepting an
        // in-progress/completed/cancelled request would move its status backwards.
        if (!['pending', 'deferred'].includes(workRequest.status)) {
            return res.status(400).json({ success: false, error: `Work request cannot be accepted from status '${workRequest.status}'` });
        }

        const updateResult = await workRequestService.updateById(id, { status: 'accepted' });

        if (updateResult.success) {
            await recordWorkRequestHistory({
                req,
                workRequestId: id,
                action: 'manager_accepted',
                previousData: workRequest,
                nextData: { status: 'accepted' },
                previousStatus: workRequest.status,
                newStatus: 'accepted',
                comments: 'Work request accepted by manager',
                relatedUserId: workRequest.user_id,
                relatedManagerId: manager_id
            });

            const user = workRequest.users;
            const requestType = workRequest.RequestType || {};
            const divisionId = requestType.Divisions?.[0]?.id;

            if (user && divisionId) {
                // Find all Creative Managers and Creative Leads in the division
                const assigneeUserDivisions = await UserDivisions.findAll({
                    where: { division_id: divisionId },
                    include: [{
                        model: User,
                        where: {
                            job_role_id: { [Op.in]: [2, 3] }, // 2: Creative Manager, 3: Creative Lead
                            account_status: 'active'
                        },
                        attributes: ['email']
                    }],
                    attributes: []
                });

                const ccEmails = assigneeUserDivisions.map(ud => ud.User.email);

                const html = renderTemplate('workRequestAcceptanceNotification', {
                    project_name: workRequest.project_name,
                    brand: workRequest.brand,
                    request_type_type: requestType.request_type,
                    priority: workRequest.priority,
                    request_id: workRequest.id,
                    accepted_at: new Date().toLocaleDateString('en-IN', {
                        year: 'numeric',
                        month: 'long',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit'
                    }),
                    project_details: workRequest.project_details || 'No detailed description provided.',
                    frontend_url: process.env.FRONTEND_URL
                });

                const mailOptions = {
                    to: user.email,
                    subject: 'Work Request Accepted',
                    html
                };

                // CC all managers and leads in the division
                if (ccEmails.length > 0) {
                    mailOptions.cc = ccEmails.join(',');
                }

                await sendMail(mailOptions);
            }

            res.json({ success: true, message: 'Work request accepted successfully' });
        } else {
            res.status(404).json({ success: false, error: 'Work request not found or update failed' });
        }
    } catch (error) {
        console.error('Error accepting work request:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const deferWorkRequest = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);

        if (isNaN(id)) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }

        const manager_id = req.user.id;
        const { reason, message } = req.body; // reason: 'insufficient_details' or 'incorrect_request_type', message for insufficient_details

        if (!reason || !['insufficient_details', 'incorrect_request_type'].includes(reason)) {
            return res.status(400).json({ success: false, error: 'Invalid reason' });
        }

        if (reason === 'insufficient_details' && !message) {
            return res.status(400).json({ success: false, error: 'message is required for insufficient_details reason' });
        }

        if (reason === 'incorrect_request_type' && (!req.body.new_request_type_id || !req.body.new_project_type_id)) {
            return res.status(400).json({ success: false, error: 'new_request_type_id and new_project_type_id are required for incorrect_request_type reason' });
        }

        // Check if work request exists and is assigned to this manager, get all needed data in one query
        const existingResult = await workRequestService.getAll({
            where: { id },
            include: [
                {
                    model: WorkRequestManagers,
                    where: { manager_id: manager_id },
                    required: true,
                    attributes: []
                },
                {
                    model: User,
                    as: 'users',
                    attributes: ['id', 'name', 'email']
                },
                {
                    model: RequestType,
                    include: [{ model: Division, through: { attributes: [] }, attributes: ['id'] }]
                }
            ],
            limit: 1
        });

        if (!existingResult.success || existingResult.data.length === 0) {
            return res.status(404).json({ success: false, error: 'Work request not found or not assigned to you' });
        }

        const workRequest = existingResult.data[0];

        if (workRequest.status === 'accepted') {
            return res.status(400).json({ success: false, error: 'Work request is already accepted and cannot be deferred' });
        }
        if (!['pending', 'deferred'].includes(workRequest.status)) {
            return res.status(400).json({ success: false, error: `Work request cannot be deferred from status '${workRequest.status}'` });
        }

        if (reason === 'insufficient_details') {
            // Update work request status and remarks to insufficient_details
            const updateResult = await workRequestService.updateById(id, {
                // status: 'deferred',
                remarks: 'insufficient_details'
            });

            if (!updateResult.success) {
                return res.status(500).json({ success: false, error: 'Failed to update work request' });
            }

            await WorkRequestDeferrals.create({
                work_request_id: id,
                manager_id,
                reason,
                message,
                old_request_type_id: workRequest.request_type_id,
                old_project_type_id: workRequest.project_id,
                deferred_at: new Date()
            });

            await recordWorkRequestHistory({
                req,
                workRequestId: id,
                action: 'manager_deferred',
                previousStatus: workRequest.status,
                newStatus: workRequest.status, // a deferred request keeps its status (see work_request_deferrals)
                previousData: workRequest,
                comments: message,
                relatedUserId: workRequest.user_id,
                relatedManagerId: manager_id
            });

            // Send email to user
            const user = workRequest.users;
            const currentUser = req.user;
            const requestType = workRequest.RequestType || {};
            const divisionId = requestType.Divisions?.[0]?.id;

            // Find all Creative Managers and Creative Leads in the division
            let ccEmails = [];
            if (divisionId) {
                const assigneeUserDivisions = await UserDivisions.findAll({
                    where: { division_id: divisionId },
                    include: [{
                        model: User,
                        where: {
                            job_role_id: { [Op.in]: [2, 3] }, // 2: Creative Manager, 3: Creative Lead
                            account_status: 'active'
                        },
                        attributes: ['email']
                    }],
                    attributes: []
                });
                ccEmails = assigneeUserDivisions.map(ud => ud.User.email);
            }

            const html = renderTemplate('workRequestDeferNotification', {
                user_name: user.name,
                user_email: user.email,
                manager_name: currentUser.name,
                manager_email: currentUser.email,
                project_name: workRequest.project_name,
                brand: workRequest.brand,
                message: message,
                request_id: workRequest.id,
                request_date: new Date(workRequest.created_at).toLocaleDateString('en-IN', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                })
            });

            const mailOptions = {
                to: user.email,
                subject: 'Work Request Deferred - Insufficient Details',
                html
            };

            // CC all managers and leads in the division
            if (ccEmails.length > 0) {
                mailOptions.cc = ccEmails.join(',');
            }

            await sendMail(mailOptions);

        } else if (reason === 'incorrect_request_type') {
            // Reassign to new request type and project type - assign all managers and leads
            const newRequestTypeId = parseInt(req.body.new_request_type_id);
            const newProjectTypeId = parseInt(req.body.new_project_type_id);
            if (isNaN(newRequestTypeId)) {
                return res.status(400).json({ success: false, error: 'Invalid new_request_type_id' });
            }
            if (isNaN(newProjectTypeId)) {
                return res.status(400).json({ success: false, error: 'Invalid new_project_type_id' });
            }

            // Get new request type
            const newRequestType = await RequestType.findByPk(newRequestTypeId, {
                include: [{ model: Division, through: { attributes: [] } }]
            });
            if (!newRequestType) {
                return res.status(400).json({ success: false, error: 'Invalid request type ID' });
            }

            // Find all Creative Managers and Creative Leads in the new division
            const newManagersAndLeads = await UserDivisions.findAll({
                where: { division_id: newRequestType.Divisions?.[0]?.id },
                include: [{
                    model: User,
                    where: {
                        job_role_id: { [Op.in]: [2, 3] }, // 2: Creative Manager, 3: Creative Lead
                        account_status: 'active'
                    },
                    attributes: ['id', 'name', 'email', 'job_role_id']
                }],
                attributes: []
            });

            if (!newManagersAndLeads || newManagersAndLeads.length === 0) {
                return res.status(400).json({ success: false, error: 'No managers or leads found for the new request type' });
            }

            // Update work request
            const updateResult = await workRequestService.updateById(id, {
                request_type_id: newRequestTypeId,
                project_id: newProjectTypeId
            });

            if (!updateResult.success) {
                return res.status(500).json({ success: false, error: 'Failed to reassign work request' });
            }

            // Delete existing WorkRequestManagers entries
            await WorkRequestManagers.destroy({
                where: { work_request_id: id }
            });

            // Create new WorkRequestManagers entries for all managers and leads
            const newAssignments = newManagersAndLeads.map(managerDivision => ({
                work_request_id: id,
                manager_id: managerDivision.User.id
            }));

            await WorkRequestManagers.bulkCreate(newAssignments);

            await WorkRequestDeferrals.create({
                work_request_id: id,
                manager_id,
                reason,
                message: message || null,
                old_request_type_id: workRequest.request_type_id,
                new_request_type_id: newRequestTypeId,
                old_project_type_id: workRequest.project_id,
                new_project_type_id: newProjectTypeId,
                deferred_at: new Date()
            });

            await recordWorkRequestHistory({
                req,
                workRequestId: id,
                action: 'manager_deferred_reassigned',
                previousStatus: workRequest.status,
                newStatus: workRequest.status,
                previousData: workRequest,
                nextData: {
                    request_type_id: newRequestTypeId,
                    project_id: newProjectTypeId
                },
                comments: message || 'Work request reassigned to new request/project type',
                relatedUserId: workRequest.user_id,
                relatedManagerId: manager_id
            });

            // Transfer email to every new Creative Manager and Creative Lead (a lead is treated
            // exactly like a manager, owner 2026-12-04; before, only one manager got it)
            const newManagerEmails = [...new Set(newManagersAndLeads.map(m => m.User.email).filter(Boolean))];

            // Send transfer email to new manager
            const user = await User.findByPk(workRequest.user_id, {
                include: [
                    { model: Department, as: 'Department' },
                    { model: Division, as: 'Divisions' },
                    { model: JobRole, as: 'JobRole' },
                    { model: Location, as: 'Location' },
                    { model: Designation, as: 'Designation' }
                ]
            });
            if (user) {
                const transferManager = req.user;

                const html = renderTemplate('workRequestTransferNotification', {
                    transfer_manager_name: transferManager.name,
                    transfer_manager_email: transferManager.email,
                    project_name: workRequest.project_name,
                    brand: workRequest.brand,
                    request_type_type: newRequestType.request_type,
                    priority: workRequest.priority,
                    division_name: newRequestType.Divisions?.[0]?.title,
                    request_id: workRequest.id,
                    request_date: new Date(workRequest.created_at).toLocaleDateString('en-IN', {
                        year: 'numeric',
                        month: 'long',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit'
                    }),
                    user_name: user.name,
                    user_email: user.email,
                    user_department: user.Department?.department_name || 'Not specified',
                    user_division: user.Divisions?.[0]?.title || 'Not specified',
                    user_job_role: user.JobRole?.role_title || 'Not specified',
                    user_location: user.Location?.location_name || 'Not specified',
                    user_designation: user.Designation?.designation_name || 'Not specified',
                    project_details: workRequest.project_details || 'No detailed description provided.',
                    priority_capitalized: workRequest.priority.charAt(0).toUpperCase() + workRequest.priority.slice(1),
                    frontend_url: process.env.FRONTEND_URL
                });

                const ccEmails = [user.email];
                if (transferManager.id !== user.id) {
                    ccEmails.push(transferManager.email);
                }

                await sendMail({
                    to: newManagerEmails.join(','),
                    cc: ccEmails.filter(email => !newManagerEmails.includes(email)).join(','),
                    subject: 'Work Request Transferred to You',
                    html
                });
            }

        }

        res.json({ success: true, message: 'Work request deferred successfully' });
    } catch (error) {
        console.error('Error deferring work request:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const getTaskTypesByWorkRequest = async (req, res) => {
    try {
        const manager_id = req.user.id;
        let projectId;
        // Check if project_id is provided as query parameter
        if (req.query.project_id) {
            projectId = parseInt(req.query.project_id, 10);
            if (isNaN(projectId)) {
                return res.status(400).json({ success: false, error: 'Invalid project ID' });
            }
        } else {
            // Use work_request_id from params
            const workRequestId = parseInt(req.query.work_request_id, 10);
            if (isNaN(workRequestId)) {
                return res.status(400).json({ success: false, error: 'Invalid work request ID' });
            }

            // Get work request with project_id, ensuring it's assigned to this manager
            const workRequestResult = await workRequestService.getAll({
                where: { id: workRequestId },
                include: [
                    {
                        model: WorkRequestManagers,
                        where: { manager_id: manager_id },
                        required: true,
                        attributes: []
                    }
                ],
                attributes: ['id', 'project_id'],
                limit: 1,
                order: []
            });

            if (!workRequestResult.success || workRequestResult.data.length === 0) {
                return res.status(404).json({
                    success: false,
                    error: 'Work request not found or not assigned to you'
                });
            }

            const workRequest = workRequestResult.data[0];
            projectId = workRequest.project_id;
        }

        if (!projectId) {
            return res.json({
                success: true,
                data: [],
                message: 'No project type associated'
            });
        }

        // Get project type with associated task types
        const projectType = await ProjectType.findByPk(projectId, {
            include: [{
                model: TaskType,
                through: { attributes: [] },
                attributes: { exclude: ['created_at', 'updated_at'] }
            }],
            attributes: { exclude: ['created_at', 'updated_at'] }
        });

        if (!projectType) {
            return res.status(404).json({
                success: false,
                error: 'Project type not found'
            });
        }


        res.json({
            success: true,
            data: projectType.TaskTypes,
            message: 'Task types retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching task types:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to fetch task types'
        });
    }
};

const createTask = async (req, res) => {
    try {
        const manager_id = req.user.id;
        const { task_name, description, deadline, dependencies, project_type_id } = req.body;

        // Validate required fields
        if (!req.body.work_request_id || !task_name || !req.body.assigned_to_ids || !req.body.task_type_id || !req.body.request_type_id) {
            return res.status(400).json({
                success: false,
                error: 'work_request_id, task_name, assigned_to_ids, task_type_id, and request_type_id are required'
            });
        }

        const work_request_id = parseId(req.body.work_request_id);
        const task_type_id = parseId(req.body.task_type_id);
        const request_type_id = parseId(req.body.request_type_id);
        if (!work_request_id || !task_type_id || !request_type_id) {
            return res.status(400).json({
                success: false,
                error: 'work_request_id, task_type_id and request_type_id must be valid IDs'
            });
        }

        if (typeof task_name !== 'string' || !task_name.trim() || task_name.length > 255) {
            return res.status(400).json({
                success: false,
                error: 'task_name must be a non-empty string of at most 255 characters'
            });
        }

        // Validate assigned_to_ids is an array of integers (duplicates are ignored)
        const assigned_to_ids = parseIdArray(req.body.assigned_to_ids);
        if (!assigned_to_ids) {
            return res.status(400).json({
                success: false,
                error: 'assigned_to_ids must be a non-empty array of user IDs'
            });
        }

        let dependencyIds = [];
        if (Array.isArray(dependencies)) {
            if (dependencies.length > 0) {
                dependencyIds = parseIdArray(dependencies);
                if (!dependencyIds) {
                    return res.status(400).json({
                        success: false,
                        error: 'dependencies must be an array of task IDs'
                    });
                }
            }
        } else if (dependencies !== undefined && dependencies !== null && dependencies !== '' && dependencies !== false) {
            // If dependencies is sent but not in expected format
            return res.status(400).json({
                success: false,
                error: 'dependencies must be an array of task IDs'
            });
        }

        // Validate deadline: must be a real calendar date in YYYY-MM-DD format
        let formattedDeadline = null;
        if (deadline) {
            formattedDeadline = parseDateOnly(deadline);
            if (!formattedDeadline) {
                return res.status(400).json({
                    success: false,
                    error: 'Deadline must be a valid date in YYYY-MM-DD format'
                });
            }
            // A new task cannot be overdue from the start (the app's calendar already blocks past days)
            if (formattedDeadline < todayDateOnly()) {
                return res.status(400).json({
                    success: false,
                    error: 'Deadline cannot be before today'
                });
            }
        }

        // Check if work request exists and is assigned to this manager
        const workRequestResult = await workRequestService.getAll({
            where: { id: work_request_id },
            include: [
                {
                    model: WorkRequestManagers,
                    where: { manager_id: manager_id },
                    required: true,
                    attributes: []
                },
                {
                    model: RequestType,
                    attributes: ['request_type']
                }
            ],
            limit: 1
        });

        if (!workRequestResult.success || workRequestResult.data.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Work request not found or not assigned to you'
            });
        }

        const workRequest = workRequestResult.data[0];

        if (workRequest.is_deleted) {
            return res.status(404).json({
                success: false,
                error: 'Work request not found or not assigned to you'
            });
        }

        // Check if work request is accepted (a completed request is re-opened by adding a task)
        if (!['accepted', 'assigned', 'in_progress', 'completed'].includes(workRequest.status)) {
            return res.status(400).json({
                success: false,
                error: 'Work request must be accepted before creating tasks'
            });
        }

        // All assignees must exist and be active
        const assignedUsers = await User.findAll({
            where: { id: { [Op.in]: assigned_to_ids }, account_status: 'active' },
            attributes: ['id', 'name', 'email', 'job_role_id']
        });

        if (assignedUsers.length !== assigned_to_ids.length) {
            const foundIds = new Set(assignedUsers.map(u => u.id));
            return res.status(400).json({
                success: false,
                error: `Assigned users not found or inactive: ${assigned_to_ids.filter(id => !foundIds.has(id)).join(', ')}`
            });
        }

        // A task can only be assigned to creative team members (Creative Manager / Lead / User), never to PMT / requester
        const nonCreativeAssignees = assignedUsers.filter(u => ![2, 3, 4].includes(Number(u.job_role_id)));
        if (nonCreativeAssignees.length > 0) {
            return res.status(403).json({
                success: false,
                error: `Tasks can only be assigned to creative team members, not to a PMT / requester (user ${nonCreativeAssignees.map(u => u.id).join(', ')})`
            });
        }

        // Owner's rule (R2): a request manager gives a task to an artist of their own team, or
        // delegates it to a manager of another Digilabs division (who then assigns their own artist)
        if (!isSuperAdmin(req.user)) {
            for (const assigneeId of assigned_to_ids) {
                const targetError = await assignTargetError(req.user, { work_request_id, request_type_id }, assigneeId, { isRequestManager: true });
                if (targetError) {
                    return res.status(403).json({ success: false, error: `${targetError} (user ${assigneeId})` });
                }
            }
        }

        // Validate dependencies if provided
        if (dependencyIds.length > 0) {
            // Check if all dependency tasks exist and belong to the same work_request
            const dependencyTasks = await Tasks.findAll({
                where: {
                    id: { [Op.in]: dependencyIds },
                    work_request_id: work_request_id,
                    is_deleted: 0
                },
                attributes: ['id', 'deadline']
            });

            if (dependencyTasks.length !== dependencyIds.length) {
                return res.status(400).json({
                    success: false,
                    error: 'Some dependency tasks not found or do not belong to this work request'
                });
            }

            // Check if deadline is on or after the latest dependency deadline
            if (formattedDeadline) {
                const latestDependencyDeadline = dependencyTasks.reduce((latest, task) => {
                    return task.deadline && (!latest || task.deadline > latest) ? task.deadline : latest;
                }, null);

                if (latestDependencyDeadline && formattedDeadline < String(latestDependencyDeadline).slice(0, 10)) {
                    return res.status(400).json({
                        success: false,
                        error: 'Task deadline cannot be before the latest dependency deadline'
                    });
                }
            }
        }

        // Create the task
        const taskData = {
            work_request_id,
            task_name: task_name.trim(),
            description,
            request_type_id,
            task_type_id,
            deadline: formattedDeadline,
            status: 'pending',
            notification_alert: 1,
            intimate_team: 1
        };

        // Add project_type_id if provided
        if (project_type_id) {
            taskData.project_type_id = project_type_id;
        }

        // Task, assignments, dependencies and the work request re-open are saved together,
        // so a failure part-way never leaves a task without assignees.
        const taskResult = await sequelize.transaction(async (transaction) => {
            // If work request is completed, automatically change status back to accepted
            if (workRequest.status === 'completed') {
                await WorkRequests.update({ status: 'accepted' }, { where: { id: work_request_id }, transaction });
            }

            const task = await Tasks.create(taskData, { transaction });

            await TaskAssignments.bulkCreate(
                assigned_to_ids.map(userId => ({ task_id: task.id, user_id: userId })),
                { transaction }
            );

            if (dependencyIds.length > 0) {
                await TaskDependencies.bulkCreate(
                    dependencyIds.map(depTaskId => ({ task_id: task.id, dependency_task_id: depTaskId })),
                    { transaction }
                );
            }

            return task;
        });

        // Re-opening a completed request is the only allowed way back; record it (projects.md step 11)
        if (workRequest.status === 'completed') {
            await recordWorkRequestHistory({
                req,
                workRequestId: work_request_id,
                action: 'reopened',
                previousStatus: 'completed',
                newStatus: 'accepted',
                relatedTaskId: taskResult.id,
                comments: 'Work request re-opened: new task added'
            });
        }

        await recordTaskHistory({
            req,
            taskId: taskResult.id,
            workRequestId: work_request_id,
            action: 'created',
            previousData: null,
            nextData: {
                work_request_id,
                task_name: taskData.task_name,
                description,
                request_type_id,
                task_type_id,
                deadline: formattedDeadline,
                status: 'pending'
            },
            newStatus: 'pending',
            comments: 'Task created by manager',
            relatedManagerId: manager_id
        });

        // Send email notification to assigned users
        const assignedAt = new Date().toLocaleDateString('en-IN', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });

        await Promise.all(assignedUsers.map(user => {
            const html = renderTemplate('taskAssignmentNotification', {
                project_name: workRequest.project_name,
                brand: workRequest.brand,
                request_type: workRequest.RequestType?.request_type || 'N/A',
                priority: workRequest.priority,
                request_id: workRequest.id,
                assigned_at: assignedAt,
                tasks: [{
                    id: taskResult.id,
                    task_name: taskResult.task_name,
                    description: taskResult.description,
                    deadline: taskResult.deadline
                }],
                frontend_url: process.env.FRONTEND_URL
            });

            return sendMail({
                to: user.email,
                subject: 'Tasks Assigned - D-Map',
                html
            });
        }));

        // Create folder structure under existing project folder: project_name/task_name/user_folders
        try {
            const uploadDir = path.join(__dirname, '../../uploads');
            const sanitizedProjectName = workRequest.project_name.replace(/[^a-zA-Z0-9]/g, '_');
            const projectFolder = path.join(uploadDir, sanitizedProjectName);
            const taskFolder = path.join(projectFolder, safePathSegment(taskData.task_name));

            // Check if project folder exists (should be created by createWorkRequest)
            if (!fs.existsSync(projectFolder)) {
                console.error(`Project folder does not exist: ${projectFolder}`);
                // Don't fail the task creation if folder creation fails
            } else {
                // Create user folders for each assigned user
                for (const user of assignedUsers) {
                    if (user.name) {
                        fs.mkdirSync(path.join(taskFolder, safePathSegment(user.name)), { recursive: true });
                    }
                }
            }
        } catch (folderError) {
            console.error('Error creating folders:', folderError);
            // Don't fail the task creation if folder creation fails
        }


        res.status(201).json({
            success: true,
            data: taskResult,
            message: 'Task created successfully'
        });
    } catch (error) {
        console.error('Error creating task:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to create task'
        });
    }
};

const getTasksByWorkRequestId = async (req, res) => {
    try {

        const workRequestId = parseInt(req.params.work_request_id, 10);
        if (isNaN(workRequestId)) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }

        const manager_id = req.user.id;

        // The request's managers, a manager a task of it was delegated to, and super admin
        // (before, a delegated manager got 404 here)
        const allowed = isSuperAdmin(req.user) || (await sequelize.query(
            `SELECT 1 AS ok FROM work_requests w WHERE w.id = :workRequestId AND w.id IN ${managerProjectIdsSql(manager_id)} LIMIT 1`,
            { replacements: { workRequestId }, type: sequelize.QueryTypes.SELECT }
        )).length > 0;

        if (!allowed) {
            return res.status(404).json({
                success: false,
                error: 'Work request not found or not assigned to you'
            });
        }

        // Get all tasks for this work request with basic details, dependencies, assigned users, request type, and task type
        const tasksResult = await Tasks.findAll({
            where: { work_request_id: workRequestId, is_deleted: 0 },
            // status, pages and dates added (2026-11-27); the old fields are unchanged
            attributes: ['id', 'task_name', 'deadline', 'status', 'review', 'review_stage', 'task_count', 'start_date', 'end_date'],
            include: [
                {
                    model: TaskDependencies,
                    as: 'dependencies',
                    include: [
                        {
                            model: Tasks,
                            as: 'dependencyTask',
                            where: { is_deleted: 0 },
                            required: false,
                            attributes: ['id', 'task_name']
                        }
                    ]
                },
                {
                    model: TaskAssignments,
                    include: [
                        {
                            model: User,
                            attributes: ['id', 'name', 'email'],
                            include: [
                                {
                                    model: Division,
                                    as: 'Divisions',
                                    attributes: ['id', 'title'],
                                    through: { attributes: [] }
                                }
                            ]
                        },
                        {
                            model: TaskDocuments,
                            attributes: ['id', 'document_name', 'document_path', 'uploaded_at', 'status', 'version', 'review']
                        }
                    ]
                },
                {
                    model: RequestType,
                    attributes: ['id', 'request_type', 'description']
                },
                {
                    model: TaskType,
                    attributes: ['id', 'task_type', 'description']
                },
                {
                    model: IssueAssignments,
                    as: 'issueAssignments',
                    include: [
                        {
                            model: IssueAssignmentTypes,
                            as: 'issueTypeLinks',
                            include: [
                                {
                                    model: IssueRegister,
                                    as: 'issueRegister',
                                    attributes: ['id', 'change_issue_type', 'description']
                                }
                            ]
                        }
                    ]
                }
            ],
            order: [['created_at', 'ASC']]
        });

        // Transform the data to flatten dependencies and include users with divisions, request type, and task type
        const transformedTasks = tasksResult.map(task => ({
            id: task.id,
            task_name: task.task_name,
            deadline: task.deadline,
            status: task.status,
            review: task.review,
            review_stage: task.review_stage,
            task_count: task.task_count,
            start_date: task.start_date,
            end_date: task.end_date,
            requestType: task.RequestType ? {
                id: task.RequestType.id,
                request_type: task.RequestType.request_type,
                description: task.RequestType.description
            } : null,
            taskType: task.TaskType ? {
                id: task.TaskType.id,
                task_type: task.TaskType.task_type,
                description: task.TaskType.description
            } : null,
            dependencies: task.dependencies.map(dep => ({
                id: dep.dependencyTask.id,
                task_name: dep.dependencyTask.task_name,
                deadline: dep.dependencyTask.deadline
            })),
            assignedUsers: task.TaskAssignments.map(assignment => ({
                id: assignment.User.id,
                name: assignment.User.name,
                email: assignment.User.email,
                divisions: assignment.User.Divisions.map(division => ({
                    id: division.id,
                    title: division.title
                })),
                documents: assignment.TaskDocuments
            })),
            issueAssignments: task.issueAssignments ? task.issueAssignments.map(issue => ({
                id: issue.id,
                version: issue.version,
                description: issue.description,
                status: issue.status,
                review: issue.review,
                intimate_client: issue.intimate_client,
                issueTypes: issue.issueTypeLinks ? issue.issueTypeLinks.map(issueType => ({
                    id: issueType.id,
                    issue_register_id: issueType.issue_register_id,
                    issueRegister: issueType.issueRegister ? {
                        id: issueType.issueRegister.id,
                        change_issue_type: issueType.issueRegister.change_issue_type,
                        description: issueType.issueRegister.description
                    } : null
                })) : [],
                assignedUsers: issue.userAssignments ? issue.userAssignments.map(ua => ({
                    id: ua.id,
                    user_id: ua.user_id,
                    user: ua.user ? {
                        id: ua.user.id,
                        name: ua.user.name,
                        email: ua.user.email,
                        divisions: ua.user.Divisions ? ua.user.Divisions.map(d => ({
                            id: d.id,
                            title: d.title
                        })) : []
                    } : null,
                    documents: ua.documents
                })) : []
            })) : []
        }));



        res.json({
            success: true,
            data: transformedTasks,
            message: 'Tasks retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching tasks:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to fetch tasks'
        });
    }
};

const getTaskAnalytics = async (req, res) => {
    try {
        const workRequestId = parseInt(req.params.id, 10);
        if (isNaN(workRequestId)) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }

        const manager_id = req.user.id;

        // Check if work request is assigned to this manager and get complete work request details
        const workRequestResult = await workRequestService.getAll({
            where: { id: workRequestId },
            include: [
                {
                    model: WorkRequestManagers,
                    where: { manager_id: manager_id },
                    required: true,
                    attributes: []
                },
                {
                    model: User,
                    as: 'users',
                    foreignKey: 'user_id',
                    attributes: ['id', 'name', 'email', 'job_role_id', 'department_id', 'location_id', 'designation_id']
                },
                {
                    model: RequestType,
                    attributes: ['id', 'request_type', 'description']
                },
                {
                    model: ProjectType,
                    attributes: ['id', 'project_type', 'description']
                },
                {
                    model: WorkRequestDocuments,
                    attributes: ['id', 'document_name', 'document_path', 'uploaded_at', 'status']
                }
            ],
            limit: 1
        });

        if (!workRequestResult.success || workRequestResult.data.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Work request not found or not assigned to you'
            });
        }

        // Get the work request details to access updated_at date
        const workRequest = workRequestResult.data[0];

        // 1. Total tasks
        const totalTasks = await Tasks.count({
            where: { work_request_id: workRequestId }
        });

        // 2. Publish date (latest deadline of all tasks)
        const latestDeadlineTask = await Tasks.findOne({
            where: { work_request_id: workRequestId },
            order: [['deadline', 'DESC']],
            attributes: ['deadline']
        });
        const publishDate = latestDeadlineTask && latestDeadlineTask.deadline ? latestDeadlineTask.deadline : null;

        // 3. Estimated TAT (from work request updated_at to latest task deadline, excluding weekends)
        let estimatedTAT = null;

        // Only calculate if work request is not pending and has an updated_at date
        if (workRequest.status !== 'pending' && workRequest.updated_at) {
            const latestDeadlineTaskForTAT = await Tasks.findOne({
                where: { work_request_id: workRequestId },
                order: [['deadline', 'DESC']],
                attributes: ['deadline']
            });

            if (latestDeadlineTaskForTAT && latestDeadlineTaskForTAT.deadline) {
                const startDate = new Date(workRequest.updated_at);
                const endDate = new Date(latestDeadlineTaskForTAT.deadline);

                // Calculate business days (excluding weekends)
                let businessDays = 0;
                const currentDate = new Date(startDate);

                while (currentDate <= endDate) {
                    const dayOfWeek = currentDate.getDay();
                    // 0 = Sunday, 6 = Saturday - skip these
                    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
                        businessDays++;
                    }
                    currentDate.setDate(currentDate.getDate() + 1);
                }

                estimatedTAT = businessDays;
            }
        }

        // 4. Team Members Assigned
        const assignedUsers = await TaskAssignments.findAll({
            where: {},
            include: [
                {
                    model: Tasks,
                    where: { work_request_id: workRequestId },
                    attributes: []
                },
                {
                    model: User,
                    attributes: ['id', 'name', 'email']
                }
            ],
            attributes: []
        });

        // Get unique users by user id
        const uniqueUserMap = new Map();
        assignedUsers.forEach(ta => {
            if (ta.User && !uniqueUserMap.has(ta.User.id)) {
                uniqueUserMap.set(ta.User.id, ta.User);
            }
        });

        const teamMembers = Array.from(uniqueUserMap.values()).map(user => ({
            id: user.id,
            name: user.name,
            email: user.email
        }));

        // 5. SME Request (total request type count - 1)
        const requestTypeCount = await Tasks.findAll({
            where: { work_request_id: workRequestId },
            attributes: ['request_type_id'],
            group: ['request_type_id']
        });
        const smeRequest = requestTypeCount.length - 1;

        // Format work request details
        const workRequestDetails = {
            id: workRequest.id,
            project_name: workRequest.project_name,
            brand: workRequest.brand,
            description: workRequest.description,
            about_project: workRequest.about_project,
            priority: workRequest.priority,
            status: workRequest.status,
            requested_at: workRequest.requested_at,
            remarks: workRequest.remarks,
            created_at: workRequest.created_at,
            updated_at: workRequest.updated_at,
            user: workRequest.users ? {
                id: workRequest.users.id,
                name: workRequest.users.name,
                email: workRequest.users.email,
                job_role_id: workRequest.users.job_role_id,
                department_id: workRequest.users.department_id,
                location_id: workRequest.users.location_id,
                designation_id: workRequest.users.designation_id
            } : null,
            request_type: workRequest.RequestType ? {
                id: workRequest.RequestType.id,
                request_type: workRequest.RequestType.request_type,
                description: workRequest.RequestType.description
            } : null,
            project_type: workRequest.ProjectType ? {
                id: workRequest.ProjectType.id,
                project_type: workRequest.ProjectType.project_type,
                description: workRequest.ProjectType.description
            } : null,
            documents: workRequest.WorkRequestDocuments || []
        };

        const analytics = {
            workRequest: workRequestDetails,
            totalTasks,
            totalUsers: teamMembers.length,
            publishDate,
            estimatedTAT,
            teamMembers,
            smeRequest
        };

        res.json({
            success: true,
            data: analytics,
            message: 'Task analytics retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching task analytics:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to fetch task analytics'
        });
    }
};

const getMyTeam = async (req, res) => {
    try {
        const manager_id = req.user.id;

        // Get all divisions the manager belongs to
        const managerDivisions = await UserDivisions.findAll({
            where: { user_id: manager_id },
            include: [
                {
                    model: Division,
                    as: 'division',
                    attributes: ['id', 'title', 'department_id']
                }
            ],
            attributes: []
        });

        if (!managerDivisions || managerDivisions.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'No divisions found for this manager'
            });
        }

        const teamData = [];
        const openManagerReview = {
            review: { [Op.in]: ['pending', 'change_request'] },
            review_stage: 'manager_review'
        };

        // For each division, get creative users and their task counts
        for (const managerDivision of managerDivisions) {
            const division = managerDivision.division;

            // Get all creative users and creative leads in this division (job_role_id = 3 for Creative Lead, 4 for Creative User)
            const creativeUsers = await UserDivisions.findAll({
                where: { division_id: division.id },
                include: [
                    {
                        model: User,
                        where: {
                            // id: { [Op.ne]: manager_id },
                            // job_role_id: { [Op.in]: [3, 4] }, // Creative Lead and Creative User
                            account_status: 'active'
                        },
                        attributes: ['id', 'name', 'email', 'job_role_id']
                    }
                ],
                attributes: []
            });

            const divisionTeam = {
                division: {
                    id: division.id,
                    name: division.title,
                    department_id: division.department_id
                },
                teamMembers: []
            };

            // For each creative user, count their assigned tasks
            for (const userDivision of creativeUsers) {
                const user = userDivision.User;

                // Count active tasks and tasks awaiting manager review.
                const taskCount = await TaskAssignments.count({
                    where: { user_id: user.id },
                    include: [
                        {
                            model: Tasks,
                            where: {
                                intimate_team: 1,
                                is_deleted: 0,
                                [Op.or]: [
                                    { status: { [Op.in]: ['pending', 'accepted', 'in_progress'] } },
                                    openManagerReview
                                ]
                            },
                            attributes: []
                        }
                    ]
                });

                // Count active issues and issues awaiting manager review.
                const issueCount = await IssueUserAssignments.count({
                    where: { user_id: user.id },
                    include: [
                        {
                            model: IssueAssignments,
                            as: 'issueAssignment',
                            where: {
                                intimate_team: 1,
                                is_deleted: 0,
                                [Op.or]: [
                                    { status: { [Op.in]: ['m_accepted', 'u_accepted', 'in_progress'] } },
                                    openManagerReview
                                ]
                            },
                            attributes: []
                        }
                    ]
                });

                divisionTeam.teamMembers.push({
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    jobRole: user.job_role_id,
                    taskCount: taskCount,
                    issueCount: issueCount
                });
            }

            // Apply search filter if provided
            if (req.search && req.search.term) {
                const searchTerm = req.search.term.toLowerCase();
                divisionTeam.teamMembers = divisionTeam.teamMembers.filter(member =>
                    member.name.toLowerCase().includes(searchTerm) ||
                    member.email.toLowerCase().includes(searchTerm)
                );
            }

            // Only add division if it has team members
            if (divisionTeam.teamMembers.length > 0) {
                teamData.push(divisionTeam);
            }
        }

        res.json({
            success: true,
            data: teamData,
            message: 'My team retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching my team:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to fetch my team'
        });
    }
};

const getAssignedRequestsWithStatus = async (req, res) => {
    try {
        const manager_id = req.user.id;
        const { status } = req.query; // Optional status query parameter

        let where = { status: { [Op.ne]: 'draft' } };

        // Apply status filter if provided
        if (status) {
            if (!['pending', 'accepted', 'in_progress', 'assigned'].includes(status)) {
                return res.status(400).json({ success: false, error: 'Invalid status. Allowed values: pending, accepted, in_progress' });
            }
            where.status = status;
        }

        // Apply filters
        if (req.filters) {
            const { status, review, review_stages, review_stage, assigned_to, ...otherFilters } = req.filters;
            where = { ...where, ...pickModelFilters(WorkRequests, otherFilters) };
        }

        // Handle array values for status (from comma-separated)
        if (where.status && Array.isArray(where.status)) {
            where.status = { [Op.in]: where.status };
        }

        // Apply search
        const searchFields = pickModelFields(WorkRequests, req.search.fields);
        if (req.search.term && searchFields.length > 0) {
            where[Op.or] = searchFields.map(field => ({
                [field]: { [Op.like]: `%${req.search.term}%` }
            }));
        }

        // Prepare includes
        const includes = [
            {
                model: WorkRequestManagers,
                where: { manager_id: manager_id },
                required: true,
                attributes: []
            },
            {
                model: User, as: 'users', attributes: { exclude: ['password', 'created_at', 'updated_at', 'last_login', 'login_attempts', 'lock_until', 'password_changed_at', 'password_expires_at'] },
                include: [
                    { model: Department, attributes: ['id', 'department_name'] },
                    { model: JobRole, attributes: ['id', 'role_title'] },
                    { model: Location, attributes: ['id', 'location_name'] },
                    { model: Designation, attributes: ['id', 'designation_name'] },
                    {
                        model: Division,
                        as: 'Divisions',
                        attributes: ['id', 'title'],
                        through: { attributes: [] }
                    }
                ]
            },
            { model: RequestType, attributes: { exclude: ['division_id', 'created_at', 'updated_at'] }, include: [{ model: Division, through: { attributes: [] }, attributes: { exclude: ['created_at', 'updated_at', 'department_id'] } }] },
        ];

        // If status is in_progress, include tasks with deadline
        if (status === 'in_progress' || status === 'assigned') {
            includes.push({
                model: Tasks,
                attributes: ['id', 'task_name', 'description', 'request_type_id', 'task_type_id', 'work_request_id', 'deadline', 'status', 'version', 'assignment_type', 'intimate_team', 'intimate_client', 'task_count', 'link', 'start_date', 'end_date', 'review', 'review_stage', 'created_at', 'updated_at'],
                include: [
                    {
                        model: User,
                        as: 'assignedUsers',
                        attributes: ['id', 'name', 'email'],
                        through: { attributes: [] }
                    }
                ]
            });
        }

        const result = await workRequestService.getAll({
            where,
            attributes: { exclude: ['request_type_id', 'requested_manager_link_id', 'updated_at'] },
            include: includes,
            limit: req.pagination.limit,
            offset: req.pagination.offset,
            order: [['created_at', 'DESC']]
        });

        if (result.success) {
            // If status is in_progress, add latestTaskDeadline to each work request
            if (status === 'in_progress') {
                for (const workRequest of result.data) {
                    if (workRequest.Tasks && workRequest.Tasks.length > 0) {
                        const latestDeadline = workRequest.Tasks.reduce((latest, task) => {
                            return task.deadline && (!latest || task.deadline > latest) ? task.deadline : latest;
                        }, null);
                        workRequest.dataValues.latestTaskDeadline = latestDeadline;
                    } else {
                        workRequest.dataValues.latestTaskDeadline = null;
                    }
                }
            }

            res.json({ success: true, data: result.data, pagination: req.pagination });
        } else {
            res.status(500).json({ success: false, error: result.error });
        }
    } catch (error) {
        console.error('Error fetching assigned requests with status:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};



const updateWorkRequestProject = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }
        const manager_id = req.user.id;
        const { project_id, project_name } = req.body;

        // Validate required fields
        if (!project_id || !project_name) {
            return res.status(400).json({
                success: false,
                error: 'project_id and project_name are required'
            });
        }

        // Check if work request exists and is assigned to this manager
        const existingResult = await workRequestService.getAll({
            where: { id },
            include: [
                {
                    model: WorkRequestManagers,
                    where: { manager_id: manager_id },
                    required: true,
                    attributes: []
                }
            ],
            limit: 1
        });

        if (!existingResult.success || existingResult.data.length === 0) {
            return res.status(404).json({ success: false, error: 'Work request not found or not assigned to you' });
        }

        const workRequest = existingResult.data[0];

        // Update the work request
        const updateResult = await workRequestService.updateById(id, { project_id, project_name });

        if (updateResult.success) {
            await recordWorkRequestHistory({
                req,
                workRequestId: id,
                action: 'project_updated',
                previousData: workRequest,
                nextData: { project_id, project_name },
                comments: 'Work request project updated by manager',
                relatedUserId: workRequest.user_id,
                relatedManagerId: manager_id
            });

            res.json({ success: true, message: 'Work request project updated successfully' });
        } else {
            res.status(500).json({ success: false, error: 'Failed to update work request project' });
        }
    } catch (error) {
        console.error('Error updating work request project:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const deleteWorkRequest = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }
        const manager_id = req.user.id;

        // Check if work request exists and is assigned to this manager
        const existingResult = await workRequestService.getAll({
            where: { id },
            include: [
                {
                    model: WorkRequestManagers,
                    where: { manager_id: manager_id },
                    required: true,
                    attributes: []
                }
            ],
            limit: 1
        });

        if (!existingResult.success || existingResult.data.length === 0) {
            return res.status(404).json({ success: false, error: 'Work request not found or not assigned to you' });
        }

        const workRequest = existingResult.data[0];

        // Get all task IDs for this work request (only non-deleted tasks)
        const tasks = await Tasks.findAll({ where: { work_request_id: id, is_deleted: 0 }, attributes: ['id'] });
        const taskIds = tasks.map(t => t.id);

        // Get all task assignment IDs for these tasks
        const taskAssignments = await TaskAssignments.findAll({ where: { task_id: { [Op.in]: taskIds } }, attributes: ['id'] });
        const taskAssignmentIds = taskAssignments.map(ta => ta.id);

        // Record deletion before soft deleting
        await recordWorkRequestHistory({
            req,
            workRequestId: id,
            action: 'deleted',
            previousStatus: workRequest.status,
            newStatus: workRequest.status, // soft delete: is_deleted = 1, status unchanged
            previousData: workRequest,
            comments: 'Work request deleted by manager',
            relatedUserId: workRequest.user_id,
            relatedManagerId: manager_id
        });

        // Soft delete - Set is_deleted flag instead of actually deleting
        if (taskIds.length > 0) {
            await Tasks.update({ is_deleted: 1 }, { where: { work_request_id: id } });
            await IssueAssignments.update({ is_deleted: 1 }, { where: { task_id: { [Op.in]: taskIds } } });
        }

        // Soft delete the work request
        await WorkRequests.update({ is_deleted: 1 }, { where: { id } });

        res.json({ success: true, message: 'Work request and all related tasks soft deleted successfully' });
    } catch (error) {
        console.error('Error deleting work request:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

// Cancel a project (owner's rules in services/projectCancellationService.js): requester, request's managers and
// Super Admin, reason required, cancellation date = today; started work gets the cancellation date
// as end date, every non-completed task and issue is cancelled; audit + emails.
// Response keeps { success, message } and adds `data` (summary and every affected item).
const cancelWorkRequest = async (req, res) => {
    try {
        const id = parseId(req.params.id);
        if (!id) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }
        const data = await projectCancellation.cancel(req, id, req.body || {});
        res.json({ success: true, message: 'Work request and all related tasks/issues cancelled successfully', data });
    } catch (error) {
        if (error instanceof projectCancellation.CancelError) {
            return res.status(error.status).json({ success: false, error: error.message });
        }
        console.error('Error cancelling work request:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

// What a cancellation today would do (shown before confirming): counts of started, not started,
// waiting for approval and completed tasks / changes, every item, blockers, who is notified
const getCancelPreview = async (req, res) => {
    try {
        const id = parseId(req.params.id);
        if (!id) {
            return res.status(400).json({ success: false, error: 'Invalid work request ID' });
        }
        const data = await projectCancellation.preview(req.user, id);
        res.json({ success: true, data });
    } catch (error) {
        if (error instanceof projectCancellation.CancelError) {
            return res.status(error.status).json({ success: false, error: error.message });
        }
        console.error('Error previewing work request cancellation:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const deleteTask = async (req, res) => {
    try {
        const taskId = parseInt(req.params.taskId, 10);
        if (isNaN(taskId)) {
            return res.status(400).json({ success: false, error: 'Invalid task ID' });
        }
        const manager_id = req.user.id;

        const task = await Tasks.findOne({
            where: { id: taskId, is_deleted: 0 },
            include: [{ model: WorkRequests, required: true }]
        });

        const canDelete = task && (
            await isWorkRequestManager(manager_id, task.work_request_id) ||
            (!isSuperAdmin(req.user) && await canActOnTask(req.user, task.id))
        );
        if (!canDelete) {
            return res.status(404).json({ success: false, error: 'Task not found or not assigned to you' });
        }

        // Record deletion before soft deleting
        await recordTaskHistory({
            req,
            taskId,
            workRequestId: task.WorkRequest?.id,
            action: 'deleted',
            previousStatus: task.status,
            newStatus: task.status, // soft delete: is_deleted = 1, status unchanged
            previousData: task,
            comments: 'Task soft deleted by manager',
            relatedManagerId: manager_id
        });

        // The task's live changes are deleted with it: give each one its own history row
        const liveChanges = await IssueAssignments.findAll({
            where: { task_id: taskId, is_deleted: 0 },
            attributes: ['id', 'status', 'review', 'review_stage']
        });
        for (const change of liveChanges) {
            await recordIssueHistory({
                req,
                issueAssignmentId: change.id,
                taskId,
                workRequestId: task.WorkRequest?.id,
                action: 'deleted_with_task',
                previousStatus: change.status,
                newStatus: change.status,
                comments: 'Change deleted together with its task',
                relatedManagerId: manager_id
            });
        }

        // Soft delete - Set is_deleted flag instead of actually deleting
        await Tasks.update({ is_deleted: 1 }, { where: { id: taskId } });
        await IssueAssignments.update({ is_deleted: 1 }, { where: { task_id: taskId } });

        res.json({
            success: true,
            message: `Task ${taskId} soft deleted successfully`
        });
    } catch (error) {
        console.error('Error deleting task:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

const getMyTasks = async (req, res) => {
    try {
        const user_id = req.user.id;
        const { status } = req.query;

        // Build where condition for tasks
        let whereCondition = { is_deleted: 0 };

        // Apply status filter if provided
        if (status) {
            const statusArray = status.split(',').map(s => s.trim());

            const validStatuses = ['pending', 'accepted', 'in_progress', 'completed'];
            const invalidStatuses = statusArray.filter(s => !validStatuses.includes(s));

            if (invalidStatuses.length > 0) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid status values: ${invalidStatuses.join(', ')}. Valid values are: ${validStatuses.join(', ')}`
                });
            }

            if (statusArray.length > 1) {
                whereCondition.status = { [Op.in]: statusArray };
            } else {
                whereCondition.status = statusArray[0];
                if (statusArray[0] === 'pending') {
                    whereCondition.intimate_team = 1;
                }
            }
        } else {
            whereCondition.status = 'pending';
            whereCondition.intimate_team = 1;
        }

        // Get tasks assigned to the user
        const tasks = await Tasks.findAll({
            where: whereCondition,
            include: [
                {
                    model: User,
                    as: 'assignedUsers',
                    where: { id: user_id },
                    attributes: ['id', 'name', 'email'],
                    through: { attributes: [] },
                    required: true
                },
                {
                    model: TaskType,
                    attributes: ['id', 'task_type', 'description']
                },
                {
                    model: WorkRequests,
                    attributes: ['id', 'project_name', 'brand', 'priority', 'status', 'created_at', 'updated_at'],
                    include: [
                        {
                            model: User,
                            as: 'users',
                            attributes: ['id', 'name', 'email']
                        },
                        {
                            model: RequestType,
                            attributes: ['id', 'request_type', 'description']
                        },
                        {
                            model: WorkRequestManagers,
                            attributes: ['id'],
                            include: [
                                {
                                    model: User,
                                    as: 'manager',
                                    attributes: ['id', 'name', 'email']
                                }
                            ]
                        }
                    ]
                },
                {
                    model: TaskDependencies,
                    as: 'dependencies',
                    include: [
                        {
                            model: Tasks,
                            as: 'dependencyTask',
                            attributes: ['id', 'task_name', 'deadline', 'status']
                        }
                    ]
                },
                {
                    model: IssueAssignments,
                    as: 'issueAssignments',
                    include: [
                        {
                            model: IssueAssignmentTypes,
                            as: 'issueTypeLinks',
                            include: [
                                {
                                    model: IssueRegister,
                                    as: 'issueRegister',
                                    attributes: ['id', 'change_issue_type', 'description']
                                }
                            ]
                        }
                    ]
                }
            ],
            attributes: { exclude: [] },
            order: [['deadline', 'ASC']]
        });

        // Get task counts for the user
        let userTaskCounts = {};

        // Get accepted tasks count
        const acceptedCounts = await TaskAssignments.findAll({
            where: { user_id: user_id },
            include: [
                {
                    model: Tasks,
                    where: { status: 'accepted' },
                    attributes: []
                }
            ],
            attributes: [
                'user_id',
                [Tasks.sequelize.fn('COUNT', Tasks.sequelize.col('task_id')), 'accepted_count']
            ],
            group: ['user_id'],
            raw: true
        });

        // Get in_progress tasks count
        const inProgressCounts = await TaskAssignments.findAll({
            where: { user_id: user_id },
            include: [
                {
                    model: Tasks,
                    where: { status: 'in_progress' },
                    attributes: []
                }
            ],
            attributes: [
                'user_id',
                [Tasks.sequelize.fn('COUNT', Tasks.sequelize.col('task_id')), 'in_progress_count']
            ],
            group: ['user_id'],
            raw: true
        });

        // Get completed tasks count
        const completedCounts = await TaskAssignments.findAll({
            where: { user_id: user_id },
            include: [
                {
                    model: Tasks,
                    where: { status: 'completed' },
                    attributes: []
                }
            ],
            attributes: [
                'user_id',
                [Tasks.sequelize.fn('COUNT', Tasks.sequelize.col('task_id')), 'completed_count']
            ],
            group: ['user_id'],
            raw: true
        });

        // Organize counts
        acceptedCounts.forEach(count => {
            userTaskCounts[count.user_id] = { accepted: 0, in_progress: 0, completed: 0 };
            userTaskCounts[count.user_id].accepted = parseInt(count.accepted_count);
        });

        inProgressCounts.forEach(count => {
            if (!userTaskCounts[count.user_id]) {
                userTaskCounts[count.user_id] = { accepted: 0, in_progress: 0, completed: 0 };
            }
            userTaskCounts[count.user_id].in_progress = parseInt(count.in_progress_count);
        });

        completedCounts.forEach(count => {
            if (!userTaskCounts[count.user_id]) {
                userTaskCounts[count.user_id] = { accepted: 0, in_progress: 0, completed: 0 };
            }
            userTaskCounts[count.user_id].completed = parseInt(count.completed_count);
        });

        // Add task counts to assigned users in tasks
        tasks.forEach(task => {
            task.assignedUsers.forEach(user => {
                const counts = userTaskCounts[user.id] || { accepted: 0, in_progress: 0, completed: 0 };
                user.dataValues.acceptedTasksCount = counts.accepted;
                user.dataValues.inProgressTasksCount = counts.in_progress;
                user.dataValues.completedTasksCount = counts.completed;
            });
        });

        res.json({
            success: true,
            data: tasks,
            message: 'My tasks retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching my tasks:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to fetch my tasks'
        });
    }
};

// GET /user/:user_id/tasks  -> { user, tasks }   (tasks assigned to the user, no changes)
// GET /user/:user_id/issues -> { user, issues }  (changes assigned to the user)
// Same access check, filters, search, sort and pagination for both.
const getUserWork = async (req, res, kind) => {
    const label = kind === 'issues' ? 'issues' : 'tasks';
    try {
        const manager_id = req.user.id;
        const user_id = parseInt(req.params.user_id, 10);

        if (isNaN(user_id)) {
            return res.status(400).json({ success: false, error: 'Invalid user ID' });
        }

        // Check if the user is a creative user and the manager is assigned to them
        // First, get the user with their divisions
        const user = await User.findByPk(user_id, {
            include: [
                {
                    model: Division,
                    as: 'Divisions',
                    through: { attributes: [] },
                    attributes: ['id']
                }
            ],
            attributes: ['id', 'name', 'email', 'job_role_id']
        });

        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        // Check if the user is a creative user (job_role_id = 4) or creative lead (job_role_id = 3)
        if (user.job_role_id !== 4 && user.job_role_id !== 3 && user.job_role_id !== 2 && user.job_role_id !== 1) {
            return res.status(403).json({ success: false, error: 'User is not a creative user or creative lead' });
        }

        // Get manager's division IDs
        const managerDivisions = await UserDivisions.findAll({
            where: { user_id: manager_id },
            attributes: ['division_id']
        });

        const managerDivisionIds = managerDivisions.map(md => md.division_id);

        // If manager has no divisions, they can't have any team members
        if (managerDivisionIds.length === 0) {
            return res.status(403).json({ success: false, error: 'Manager is not assigned to any divisions' });
        }

        // Get user's division IDs
        const userDivisionIds = user.Divisions && user.Divisions.length > 0
            ? user.Divisions.map(d => d.id)
            : [];

        // Check if manager and user share at least one common division
        const hasCommonDivision = userDivisionIds.length > 0 && managerDivisionIds.length > 0 &&
            userDivisionIds.some(divisionId =>
                managerDivisionIds.includes(divisionId)
            );

        if (!hasCommonDivision) {
            return res.status(403).json({ success: false, error: 'User is not assigned to you' });
        }

        const { deadline, review, review_stages, assigned_to, sort } = req.query;
        const {
            status = req.query.status,
            user_name, username, assigned_to: assignedToFilter, assinged_to,
            deadline: deadlineFilter, review: reviewFilter, review_stages: reviewStagesFilter,
            ...otherFilters
        } = req.filters || {};
        const parseValues = value => [].concat(value ?? []).flatMap(item => String(item).split(',')).map(item => item.trim());
        const statuses = parseValues(status).filter(Boolean);
        const reviews = parseValues(review ?? reviewFilter);
        const reviewStages = parseValues(review_stages ?? reviewStagesFilter);
        const allTasks = kind === 'tasks' && (statuses.length === 0 || statuses.includes('all'))
            && !reviews.length && !reviewStages.length;
        const taskStatuses = ['pending', 'accepted', 'assigned', 'in_progress', 'completed', 'rejected', 'deferred', 'cancelled'];
        const issueStatuses = ['m_pending', 'u_pending', 'm_accepted', 'u_accepted', 'in_progress', 'completed', 'rejected', 'on_hold', 'cancelled'];
        const issueStatusAliases = { pending: 'u_pending', accepted: 'u_accepted' };
        const toFilter = values => values.length === 1 ? values[0] : { [Op.in]: values };

        for (const [label, values, valid] of [
            ['status', statuses, [...new Set([...taskStatuses, ...issueStatuses, 'overdue', ...(kind === 'tasks' ? ['all'] : [])])]],
            ['review', reviews, ['pending', 'approved', 'change_request']],
            ['review_stage', reviewStages, ['not_started', 'manager_review', 'pm_review', 'change_requested', 'final_approved']]
        ]) {
            const invalid = values.filter(value => !valid.includes(value));
            if (invalid.length) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid ${label} values: ${invalid.join(', ')}. Valid values are: ${valid.join(', ')}`
                });
            }
        }

        let deadlineCondition;
        const requestedDeadline = deadline ?? deadlineFilter;
        if (requestedDeadline === 'null') {
            deadlineCondition = null;
        } else if (requestedDeadline) {
            const date = new Date(requestedDeadline);
            if (Number.isNaN(date.getTime())) {
                return res.status(400).json({ success: false, error: 'Invalid deadline format. Use YYYY-MM-DD format.' });
            }
            const start = new Date(date);
            const end = new Date(date);
            start.setHours(0, 0, 0, 0);
            end.setHours(23, 59, 59, 999);
            deadlineCondition = { [Op.between]: [start, end] };
        }

        const projectConditions = {};
        if (otherFilters.work_request_id !== undefined) {
            projectConditions.work_request_id = otherFilters.work_request_id;
        }
        if ((assigned_to ?? assignedToFilter ?? assinged_to) === 'self') {
            const managedProjects = await WorkRequestManagers.findAll({
                where: { manager_id: user_id },
                attributes: ['work_request_id'],
                raw: true
            });
            projectConditions[Op.and] = [
                { work_request_id: { [Op.in]: managedProjects.map(project => project.work_request_id) } }
            ];
        }

        // Search: ?search=<text> alone searches every field below (before, nothing was searched unless
        // the app also sent searchFields). ?searchFields=a,b narrows it to those fields; besides the
        // task / change columns these names work: project_name, brand, user_name / username
        // (requester), task_type, request_type, task_name (changes: their task), change_type.
        const term = String(req.search?.term || '').trim();
        const SEARCH_ALL = ['task_name', 'description', 'version', 'project_name', 'brand', 'user_name', 'task_type', 'request_type', 'change_type'];
        const fields = term ? (req.search?.fields?.length ? req.search.fields.map(f => String(f).trim()) : SEARCH_ALL) : [];
        const searchMatch = { [Op.like]: `%${term.replace(/[\\%_]/g, ch => '\\' + ch)}%` };
        const wants = (...names) => names.some(name => fields.includes(name));
        const searchRequester = term && wants('user_name', 'username');
        const ids = rows => rows.map(row => row.id);
        let matchingProjectIds = [];
        let matchingTaskTypeIds = [];
        let matchingRequestTypeIds = [];
        let matchingChangeTypeIssueIds = [];
        if (term) {
            const projectOr = [];
            if (wants('project_name')) projectOr.push({ project_name: searchMatch });
            if (wants('brand')) projectOr.push({ brand: searchMatch });
            if (searchRequester) {
                const matchingUsers = await User.findAll({ where: { name: searchMatch }, attributes: ['id'], raw: true });
                if (matchingUsers.length) projectOr.push({ user_id: { [Op.in]: ids(matchingUsers) } });
            }
            if (projectOr.length) {
                matchingProjectIds = ids(await WorkRequests.findAll({ where: { [Op.or]: projectOr }, attributes: ['id'], raw: true }));
            }
            if (wants('task_type')) matchingTaskTypeIds = ids(await TaskType.findAll({ where: { task_type: searchMatch }, attributes: ['id'], raw: true }));
            if (wants('request_type')) matchingRequestTypeIds = ids(await RequestType.findAll({ where: { request_type: searchMatch }, attributes: ['id'], raw: true }));
            if (kind === 'issues' && wants('change_type')) {
                const links = await IssueAssignmentTypes.findAll({
                    include: [{ model: IssueRegister, as: 'issueRegister', attributes: [], where: { change_issue_type: searchMatch }, required: true }],
                    attributes: ['issue_assignment_id'],
                    raw: true
                });
                matchingChangeTypeIssueIds = [...new Set(links.map(link => link.issue_assignment_id))];
            }
        }

        const overdue = statuses.includes('overdue');
        const overdueWhere = {
            deadline: { [Op.lt]: new Date() },
            status: { [Op.notIn]: ['completed', 'cancelled'] },
            review: { [Op.ne]: 'approved' },
            review_stage: { [Op.ne]: 'final_approved' },
            [Op.or]: [
                { review: { [Op.ne]: 'change_request' } },
                { review_stage: { [Op.ne]: 'pm_review' } }
            ]
        };
        const buildWhere = (model, validStatuses, statusAliases = {}) => {
            const where = { is_deleted: 0, ...pickModelFilters(model, otherFilters) };
            if (!reviews.length && !reviewStages.length) {
                where[Op.not] = [{ review: 'approved', review_stage: 'final_approved' }];
            }

            const matchingStatuses = statuses.map(value => statusAliases[value] ?? value)
                .filter(value => validStatuses.includes(value));
            if (allTasks) {
                where[Op.or] = [
                    { status: { [Op.in]: ['pending', 'accepted', 'assigned', 'in_progress'] } },
                    overdueWhere,
                    { review: { [Op.in]: ['pending', 'change_request'] }, review_stage: 'manager_review' }
                ];
            } else if (overdue) {
                const { [Op.or]: overdueReview, ...overdueFields } = overdueWhere;
                Object.assign(where, overdueFields);
                where[Op.and] = [{ [Op.or]: overdueReview }];
            } else if (statuses.length && !statuses.includes('all')) {
                where.status = toFilter(matchingStatuses);
                if (model === Tasks && statuses.length === 1 && statuses[0] === 'pending') {
                    where.intimate_team = 1;
                }
            }

            if (reviews.length) where.review = toFilter(reviews);
            if (reviewStages.length) where.review_stage = toFilter(reviewStages);
            if (deadlineCondition !== undefined) where.deadline = deadlineCondition;

            if (term && fields.length) {
                const searchFields = pickModelFields(model, fields)
                    .filter(field => !['deadline', 'created_at', 'updated_at', 'start_date', 'end_date'].includes(field));
                const searchConditions = searchFields.map(field => ({ [field]: searchMatch }));
                const isTask = model === Tasks;
                if (!isTask && wants('task_name')) searchConditions.push({ '$task.task_name$': searchMatch });
                if (matchingProjectIds.length) searchConditions.push({ [isTask ? 'work_request_id' : '$task.work_request_id$']: { [Op.in]: matchingProjectIds } });
                if (matchingTaskTypeIds.length) searchConditions.push({ [isTask ? 'task_type_id' : '$task.task_type_id$']: { [Op.in]: matchingTaskTypeIds } });
                if (matchingRequestTypeIds.length) searchConditions.push({ [isTask ? 'request_type_id' : '$task.request_type_id$']: { [Op.in]: matchingRequestTypeIds } });
                if (!isTask && matchingChangeTypeIssueIds.length) searchConditions.push({ id: { [Op.in]: matchingChangeTypeIssueIds } });
                // a search term that matches nothing returns no rows (before, it was ignored)
                where[Op.and] = [...(where[Op.and] || []), searchConditions.length ? { [Op.or]: searchConditions } : sequelize.literal('1 = 0')];
            }
            return where;
        };


        // Sorting: ?sort_by=<key>&order=asc|desc (sort=asc|desc also sets the direction). Without
        // sort_by the order is unchanged: deadline, then alerts first, then id.
        const directionParam = req.query.order ?? sort;
        const sortDirection = String(directionParam || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const sortBy = String(req.query.sort_by || '').trim();
        const taskPath = kind === 'issues' ? [{ model: Tasks, as: 'task' }] : [];
        const SORTS = {
            deadline: ['deadline'], id: ['id'], status: ['status'], created_at: ['created_at'], updated_at: ['updated_at'],
            start_date: ['start_date'], end_date: ['end_date'], review_stage: ['review_stage'],
            task_name: kind === 'issues' ? [...taskPath, 'task_name'] : ['task_name'],
            project_name: [...taskPath, { model: WorkRequests }, 'project_name'],
            // V2 < V9 < V10 (shorter text first, then the text itself)
            ...(kind === 'issues' ? { version: [sequelize.fn('LENGTH', sequelize.col('IssueAssignments.version'))] } : {})
        };
        if (sortBy && !SORTS[sortBy]) {
            return res.status(400).json({ success: false, error: `Invalid sort_by. Valid values are: ${Object.keys(SORTS).join(', ')}` });
        }
        const order = sortBy
            ? [[...SORTS[sortBy], sortDirection], ...(sortBy === 'version' ? [['version', sortDirection]] : []), ['id', sortDirection]]
            : [['deadline', sortDirection], ['notification_alert', 'DESC'], ['id', sortDirection]];
        const { limit, offset } = req.pagination;
        const pageOptions = limit === -1 ? {} : { limit, offset };

        const taskIncludes = () => [
            { model: RequestType, attributes: ['id', 'request_type', 'description'] },
            { model: TaskType, attributes: ['id', 'task_type', 'description'] },
            { model: WorkRequests, attributes: ['id', 'project_name', 'brand', 'status'] }
        ];
        const formatTask = task => ({
            id: task.id,
            task_name: task.task_name,
            description: task.description,
            deadline: task.deadline,
            status: task.status,
            review: task.review,
            review_stage: task.review_stage,
            requestType: task.RequestType ?? null,
            taskType: task.TaskType ?? null,
            workRequest: task.WorkRequest ?? null
        });
        const userInfo = { id: user.id, name: user.name, email: user.email };
        // pagination adds total / total_pages (count of all matching rows, search included)
        const pagination = total => ({
            ...req.pagination,
            total,
            total_pages: limit === -1 ? (total ? 1 : 0) : Math.ceil(total / limit)
        });

        if (kind === 'issues') {
            // Same response as GET /issue-assignments (data = the change objects, notification_alert_count,
            // pagination { page, limit, total, total_pages }) plus user. Filters / search / sort pick the
            // page's ids first; the rows are then loaded and formatted exactly like that list.
            const isManager = !!(req.user.jobRole && [2, 3].includes(Number(req.user.jobRole.id)));
            const issueLinks = await IssueUserAssignments.findAll({ where: { user_id }, attributes: ['issue_assignment_id'], raw: true });
            const issueWhere = {
                ...buildWhere(IssueAssignments, issueStatuses, issueStatusAliases),
                id: { [Op.in]: issueLinks.map(link => link.issue_assignment_id) }
            };
            const filterIncludes = () => [{
                model: Tasks,
                as: 'task',
                required: true,
                attributes: [],
                where: { is_deleted: 0, ...projectConditions },
                include: taskIncludes().map(include => ({ ...include, attributes: [] }))
            }];
            const [{ rows: pageRows, count: issueTotal }, alertCount] = await Promise.all([
                IssueAssignments.findAndCountAll({
                    distinct: true,
                    col: 'id',
                    attributes: ['id'],
                    where: issueWhere,
                    include: filterIncludes(),
                    order,
                    ...pageOptions
                }),
                IssueAssignments.count({
                    distinct: true,
                    col: 'id',
                    where: { [Op.and]: [issueWhere, managerAlertWhere(isManager)] },
                    include: filterIncludes()
                })
            ]);
            const pageIds = pageRows.map(row => row.id);
            const fullRows = pageIds.length
                ? await IssueAssignments.findAll({ where: { id: { [Op.in]: pageIds } }, include: issueAssignmentListIncludes(false) })
                : [];
            const byId = new Map(fullRows.map(row => [row.id, row]));
            const divisionLeads = await loadDivisionLeads(fullRows);
            const data = maskManagerAlerts(
                pageIds.map(id => byId.get(id)).filter(Boolean).map(issue => formatIssueAssignment(issue, { divisionLeads })),
                isManager
            );
            return res.json({
                success: true,
                user: userInfo,
                data,
                notification_alert_count: alertCount,
                pagination: {
                    page: req.pagination.page,
                    limit,
                    total: issueTotal,
                    total_pages: limit === -1 ? 1 : Math.ceil(issueTotal / limit)
                },
                message: 'User issues retrieved successfully'
            });
        }

        const taskLinks = await TaskAssignments.findAll({ where: { user_id }, attributes: ['task_id'], raw: true });
        const taskWhere = buildWhere(Tasks, taskStatuses);
        // Keep the managed-project condition alongside the overdue and search conditions.
        if (projectConditions[Op.and]) {
            taskWhere[Op.and] = [...(taskWhere[Op.and] || []), ...projectConditions[Op.and]];
        }
        const { rows: tasks, count: taskTotal } = await Tasks.findAndCountAll({
            distinct: true,
            col: 'id',
            where: { ...taskWhere, id: { [Op.in]: taskLinks.map(link => link.task_id) } },
            include: taskIncludes(),
            order,
            ...pageOptions
        });

        res.json({
            success: true,
            data: {
                user: userInfo,
                tasks: tasks.map(formatTask)
            },
            pagination: pagination(taskTotal),
            message: 'User tasks retrieved successfully'
        });
    } catch (error) {
        console.error(`Error fetching user ${label}:`, error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: `Failed to fetch user ${label}`
        });
    }
};

const getUserTask = (req, res) => getUserWork(req, res, 'tasks');
const getUserIssues = (req, res) => getUserWork(req, res, 'issues');

const updateTask = async (req, res) => {
    try {
        const taskId = parseInt(req.params.taskId, 10);
        if (isNaN(taskId)) {
            return res.status(400).json({ success: false, error: 'Invalid task ID' });
        }

        const manager_id = req.user.id;
        const { task_name, deadline, description, user_id } = req.body;

        // Validate that at least one field is provided
        if (!task_name && !deadline && description === undefined && user_id === undefined) {
            return res.status(400).json({
                success: false,
                error: 'At least one of task_name, deadline, description, or user_id is required'
            });
        }

        // Find the task with its work request; access is checked below with isTaskManager
        const task = await Tasks.findByPk(taskId, {
            include: [
                {
                    model: WorkRequests,
                    required: true
                },
                {
                    model: TaskAssignments,
                    attributes: ['id', 'user_id']
                },
                {
                    model: IssueAssignments,
                    as: 'issueAssignments',
                    include: [
                        {
                            model: IssueAssignmentTypes,
                            as: 'issueTypeLinks',
                            include: [
                                {
                                    model: IssueRegister,
                                    as: 'issueRegister',
                                    attributes: ['id', 'change_issue_type', 'description']
                                }
                            ]
                        }
                    ]
                }
            ]
        });

        if (!task) {
            return res.status(404).json({
                success: false,
                error: 'Task not found or not assigned to you'
            });
        }

        // Access (R2): a task manager may edit the task: the request's manager(s), the manager the
        // task was delegated to, or the manager of the artist it is assigned to (shares a division).
        if (!(await canActOnTask(req.user, task.id))) {
            return res.status(404).json({
                success: false,
                error: 'Task not found or not assigned to you'
            });
        }

        // Build update data for task
        const taskUpdateData = {};

        if (task_name) {
            // Validate task_name
            if (typeof task_name !== 'string' || task_name.trim().length === 0) {
                return res.status(400).json({
                    success: false,
                    error: 'Task name must be a non-empty string'
                });
            }
            taskUpdateData.task_name = task_name.trim();
        }

        if (deadline) {
            const parsedDeadline = parseDateOnly(deadline);
            if (!parsedDeadline) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid deadline. Use YYYY-MM-DD format.'
                });
            }

            taskUpdateData.deadline = parsedDeadline;
        }

        if (description !== undefined) {
            taskUpdateData.description = description;
        }

        // A finished task cannot be given to someone else (same rule as assign-task): moving it back
        // to pending kept its old end date, so the new start date ended up after it. Checked before
        // anything is written.
        if (user_id !== undefined) {
            const currentUserId = task.TaskAssignments && task.TaskAssignments.length ? task.TaskAssignments[0].user_id : null;
            const newUserId = user_id === null || user_id === '' ? null : parseInt(user_id, 10);
            if (newUserId !== currentUserId && ['completed', 'cancelled', 'rejected'].includes(task.status)) {
                return res.status(400).json({
                    success: false,
                    error: `Cannot reassign a ${task.status} task`
                });
            }
        }

        // Update task if there are updates
        if (Object.keys(taskUpdateData).length > 0) {
            await Tasks.update(taskUpdateData, { where: { id: taskId } });
        }

        // Update user assignment if user_id is provided
        let userChanged = false;
        let previousUserId = null;

        if (user_id !== undefined) {
            // Get current user_id before any changes
            if (task.TaskAssignments && task.TaskAssignments.length > 0) {
                previousUserId = task.TaskAssignments[0].user_id;
            }

            if (user_id === null || user_id === '') {
                // Remove all assignments for this task
                await TaskAssignments.destroy({ where: { task_id: taskId } });
                if (previousUserId !== null) {
                    userChanged = true;
                }
            } else {
                // Validate user_id
                const userIdInt = parseInt(user_id, 10);
                if (isNaN(userIdInt)) {
                    return res.status(400).json({
                        success: false,
                        error: 'user_id must be a valid integer'
                    });
                }

                // Check if user exists
                const user = await User.findByPk(userIdInt, {
                    attributes: ['id', 'name', 'account_status']
                });

                if (!user) {
                    return res.status(404).json({
                        success: false,
                        error: 'User not found'
                    });
                }

                if (user.account_status !== 'active') {
                    return res.status(400).json({
                        success: false,
                        error: 'User is not active'
                    });
                }

                // Same rule as createTask / assign-task: own team, or (request manager) a Digilabs manager
                if (previousUserId !== userIdInt) {
                    const targetError = await assignTargetError(req.user, task, userIdInt);
                    if (targetError) {
                        return res.status(403).json({ success: false, error: targetError });
                    }
                }

                // Check if user_id is different from previous
                if (previousUserId !== userIdInt) {
                    userChanged = true;
                }

                // Check if assignment already exists
                const existingAssignment = await TaskAssignments.findOne({
                    where: { task_id: taskId, user_id: userIdInt }
                });

                if (existingAssignment) {
                    // Assignment already exists, no need to create new one
                } else {
                    // Remove existing assignments and create new one
                    await TaskAssignments.destroy({ where: { task_id: taskId } });
                    await TaskAssignments.create({ task_id: taskId, user_id: userIdInt });
                }
            }
        }

        // If user was changed, update task status to pending; the new user starts from scratch, so
        // the previous start / end dates go too (as in assign-task)
        if (userChanged) {
            await Tasks.update({ status: 'pending', start_date: null, end_date: null }, { where: { id: taskId } });
        }

        // Fetch updated task with assignments
        const updatedTask = await Tasks.findByPk(taskId, {
            include: [
                {
                    model: TaskAssignments,
                    include: [
                        {
                            model: User,
                            attributes: ['id', 'name', 'email']
                        }
                    ]
                }
            ]
        });

        await recordTaskHistory({
            req,
            taskId,
            workRequestId: task.WorkRequest?.id,
            action: 'updated',
            previousStatus: task.status,
            newStatus: updatedTask?.status ?? task.status,
            previousData: task,
            nextData: updatedTask,
            comments: 'Task updated by manager',
            relatedManagerId: manager_id,
            assignedToUserId: updatedTask?.TaskAssignments?.[0]?.user_id || null
        });

        res.json({
            success: true,
            data: updatedTask,
            message: 'Task updated successfully'
        });
    } catch (error) {
        console.error('Error updating task:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to update task'
        });
    }
};

const reviewTaskDocument = async (req, res) => {
    try {
        const documentId = parseInt(req.params.documentId, 10);
        if (isNaN(documentId)) {
            return res.status(400).json({ success: false, error: 'Invalid document ID' });
        }

        const manager_id = req.user.id;
        const { review } = req.body;

        // Validate review value
        if (!review || !['approved', 'change_request'].includes(review)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid review value. Allowed values: approved, change_request'
            });
        }

        // Find the document with its task assignment and verify manager access
        const document = await TaskDocuments.findByPk(documentId, {
            include: [
                {
                    model: TaskAssignments,
                    required: true,
                    include: [
                        {
                            model: Tasks,
                            required: true,
                            include: [
                                {
                                    model: WorkRequests,
                                    required: true
                                }
                            ]
                        }
                    ]
                }
            ]
        });

        if (!document || !(await canActOnTask(req.user, document.TaskAssignments.Task.id, [document.TaskAssignments.user_id]))) {
            return res.status(404).json({
                success: false,
                error: 'Document not found or not assigned to you'
            });
        }

        // Update the review status
        await TaskDocuments.update({ review }, { where: { id: documentId } });

        // Fetch updated document
        const updatedDocument = await TaskDocuments.findByPk(documentId, {
            attributes: ['id', 'document_name', 'document_path', 'uploaded_at', 'status', 'version', 'review']
        });

        await recordTaskHistory({
            req,
            taskId: document.TaskAssignments.Task.id,
            workRequestId: document.TaskAssignments.Task.WorkRequest?.id,
            action: 'document_reviewed',
            previousData: document,
            nextData: updatedDocument,
            changes: { review },
            comments: `Task document marked ${review} by manager`,
            relatedManagerId: manager_id
        });

        res.json({
            success: true,
            data: updatedDocument,
            message: `Document review status updated to ${review}`
        });
    } catch (error) {
        console.error('Error reviewing task document:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to review task document'
        });
    }
};

const reviewIssueDocument = async (req, res) => {
    try {
        const documentId = parseInt(req.params.documentId, 10);
        if (isNaN(documentId)) {
            return res.status(400).json({ success: false, error: 'Invalid document ID' });
        }

        const manager_id = req.user.id;
        const { review } = req.body;

        // Validate review value
        if (!review || !['approved', 'change_request'].includes(review)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid review value. Allowed values: approved, change_request'
            });
        }

        // Find the document with its issue user assignment and verify manager access
        const document = await IssueDocuments.findByPk(documentId, {
            include: [
                {
                    model: IssueUserAssignments,
                    as: 'issueUserAssignment',
                    required: true,
                    include: [
                        {
                            model: IssueAssignments,
                            as: 'issueAssignment',
                            required: true,
                            include: [
                                {
                                    model: Tasks,
                                    as: 'task',
                                    required: true,
                                    include: [
                                        {
                                            model: WorkRequests,
                                            required: true
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                }
            ]
        });

        if (!document || !(await canActOnTask(req.user, document.issueUserAssignment.issueAssignment.task.id, [document.issueUserAssignment.user_id]))) {
            return res.status(404).json({
                success: false,
                error: 'Issue document not found or not assigned to you'
            });
        }

        // Update the review status
        await IssueDocuments.update({ review }, { where: { id: documentId } });

        // Fetch updated document
        const updatedDocument = await IssueDocuments.findByPk(documentId, {
            attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'uploaded_at', 'status', 'version', 'review']
        });

        await recordIssueHistory({
            req,
            issueAssignmentId: document.issueUserAssignment.issue_assignment_id,
            taskId: document.issueUserAssignment.issueAssignment.task?.id,
            workRequestId: document.issueUserAssignment.issueAssignment.task?.WorkRequest?.id,
            action: 'document_reviewed',
            previousData: document,
            nextData: updatedDocument,
            changes: { review },
            comments: `Issue document marked ${review} by manager`,
            relatedManagerId: manager_id
        });

        res.json({
            success: true,
            data: updatedDocument,
            message: `Issue document review status updated to ${review}`
        });
    } catch (error) {
        console.error('Error reviewing issue document:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to review issue document'
        });
    }
};

const reviewTask = async (req, res) => {
    try {
        const manager_id = req.user.id;
        const { task_id, issue_id, action, comments } = req.body;

        // Validate action value
        if (!action || !['approved', 'change_request'].includes(action)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid action value. Allowed values: approved, change_request'
            });
        }

        // Check if either task_id or issue_id is provided
        if (!task_id && !issue_id) {
            return res.status(400).json({
                success: false,
                error: 'Either task_id or issue_id is required'
            });
        }

        // If task_id is provided, handle task review
        if (task_id) {
            const taskId = parseInt(task_id, 10);
            if (isNaN(taskId)) {
                return res.status(400).json({ success: false, error: 'Invalid task ID' });
            }

                // Find the task with its work request and verify manager access
                const task = await Tasks.findByPk(taskId, {
                    include: [
                        {
                            model: WorkRequests,
                            required: true,
                            include: [
                                {
                                    model: User,
                                    as: 'users',
                                    attributes: ['id', 'name', 'email']
                                }
                            ]
                        },
                        {
                            model: User,
                            as: 'assignedUsers',
                            attributes: ['id', 'name', 'email'],
                            through: { attributes: [] }
                        },
                        {
                            model: IssueAssignments,
                            as: 'issueAssignments',
                            where: { is_deleted: 0 },
                            required: false,
                            include: [
                                {
                                    model: IssueAssignmentTypes,
                                    as: 'issueTypeLinks',
                                    include: [
                                        {
                                            model: IssueRegister,
                                            as: 'issueRegister',
                                            attributes: ['id', 'change_issue_type', 'description']
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                });

                if (!task) {
                    return res.status(404).json({
                        success: false,
                        error: 'Task not found'
                    });
                }

                // Verify manager access - super admin, assigned to work request, or manager/lead of assigned users
                const workRequestIdTask = task.work_request_id;
                const assignedUserIdsTask = task.assignedUsers ? task.assignedUsers.map(u => u.id) : [];
                const hasManagerAccess = await hasManagerAccessForWorkItem(req.user, workRequestIdTask, assignedUserIdsTask);

                if (!hasManagerAccess) {
                    return res.status(404).json({
                        success: false,
                        error: 'Task not found or not assigned to you'
                    });
                }
                // delegated to another manager: only the manager(s) of whoever is doing the task review it
                if (await isDelegatedAway(req.user, task.id, assignedUserIdsTask)) {
                    return res.status(403).json({ success: false, error: 'This task was delegated to another manager; only that manager can review it' });
                }

            // Validation: Task must be completed for manager to review
            if (task.status !== 'completed') {
                return res.status(400).json({
                    success: false,
                    error: 'Task must be completed before review. Current status: ' + task.status
                });
            }

            // Validation: Check if manager has already reviewed (review_stage should not be past manager_review)
            const currentReviewStage = task.review_stage || 'not_started';
            const stagesAfterManagerReview = ['pm_review', 'change_requested', 'final_approved'];

            if (stagesAfterManagerReview.includes(currentReviewStage)) {
                return res.status(400).json({
                    success: false,
                    error: 'Manager has already reviewed this task. Current review stage: ' + currentReviewStage + '. Waiting for next level review.'
                });
            }

            // Store previous stage for history
            const previousStage = currentReviewStage;
            let newStatus = task.status;
            let newReview = task.review; // Track review field changes
            let newStage = currentReviewStage; // For history tracking

            // Update the task
            const updateData = {};

            // Determine what to update based on action
            if (action === 'approved') {
                // Manager approved, move to pm_review stage (next level)
                updateData.review_stage = 'pm_review';
                updateData.review = 'pending'; // Reset to pending for next level review (PM)
                newStage = 'pm_review';
            } else if (action === 'change_request') {
                // Change request - only update review field, keep review_stage as is
                // updateData.review = 'change_request';
                updateData.review = 'pending';
                // If task is completed, change status back to in_progress; the end date is set again
                // when the artist resubmits (an open task has no end date, UAT ISSUES #4)
                if (task.status === 'completed') {
                    newStatus = 'in_progress';
                    updateData.status = newStatus;
                    updateData.end_date = null;
                }
            }

            // updateData.notification_alert = 0;
            await Tasks.update(updateData, { where: { id: taskId } });

            // If action is change_request, delete all related task documents
            if (action === 'change_request') {
                // Find all task assignments for this task
                const taskAssignments = await TaskAssignments.findAll({
                    where: { task_id: taskId }
                });

                const taskAssignmentIds = taskAssignments.map(ta => ta.id);

                // Delete all documents for these task assignments
                if (taskAssignmentIds.length > 0) {
                    await TaskDocuments.destroy({
                        where: { task_assignment_id: { [Op.in]: taskAssignmentIds } }
                    });
                }
            }

            // Create review history entry
            await TaskReviewHistory.create({
                task_id: taskId,
                reviewer_id: manager_id,
                reviewer_type: 'manager',
                action: action,
                comments: comments || null,
                previous_stage: previousStage,
                new_stage: newStage
            });

            // Send email to assigned creative users
            if (task.assignedUsers && task.assignedUsers.length > 0) {
                const manager = req.user;
                const workRequest = task.WorkRequest;

                for (const user of task.assignedUsers) {
                    const html = renderTemplate('taskReviewNotification', {
                        user_name: user.name,
                        manager_name: manager.name,
                        manager_email: manager.email,
                        task_name: task.task_name,
                        project_name: workRequest?.project_name || 'N/A',
                        brand: workRequest?.brand || 'N/A',
                        action: action === 'approved' ? 'Approved' : 'Change Requested',
                        comments: comments || 'No comments provided',
                        review_date: new Date().toLocaleDateString('en-IN', {
                            year: 'numeric',
                            month: 'long',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit'
                        }),
                        frontend_url: process.env.FRONTEND_URL
                    });

                    await sendMail({
                        to: user.email,
                        subject: `Task Review Update - ${action === 'approved' ? 'Approved' : 'Change Requested'}`,
                        html
                    });
                }
            }

            // Fetch updated task
            const updatedTask = await Tasks.findByPk(taskId, {
                attributes: ['id', 'task_name', 'status', 'review_stage', 'deadline'],
                include: [
                    {
                        model: User,
                        as: 'assignedUsers',
                        attributes: ['id', 'name', 'email'],
                        through: { attributes: [] }
                    }
                ]
            });

            await recordTaskHistory({
                req,
                taskId,
                workRequestId: task.WorkRequest?.id,
                action: action === 'approved' ? 'manager_approved' : 'manager_change_requested',
                previousData: task,
                nextData: updatedTask,
                // real before/after values (before: `review: action` contradicted new_review)
                changes: {
                    manager_action: action,
                    review: { before: task.review, after: updateData.review !== undefined ? updateData.review : task.review },
                    review_stage: { before: previousStage, after: newStage },
                    status: { before: task.status, after: newStatus }
                },
                previousStatus: task.status,
                newStatus,
                previousReview: task.review,
                newReview: updateData.review !== undefined ? updateData.review : task.review,
                previousReviewStage: previousStage,
                newReviewStage: newStage,
                comments: comments || null,
                relatedManagerId: manager_id,
                relatedUserId: updatedTask?.assignedUsers?.[0]?.id || null
            });

            return res.json({
                success: true,
                data: {
                    type: 'task',
                    task: updatedTask,
                    reviewAction: {
                        action,
                        previousStage,
                        newStage,
                        statusChanged: newStatus !== task.status,
                        previousStatus: task.status,
                        newStatus
                    }
                },
                message: `Task review ${action === 'approved' ? 'approved' : 'change requested'} successfully`
            });
        }

        // If issue_id is provided, handle issue review
        if (issue_id) {
            const issueId = parseInt(issue_id, 10);
            if (isNaN(issueId)) {
                return res.status(400).json({ success: false, error: 'Invalid issue ID' });
            }

            // Find the issue with its task and work request and verify manager access
            const issueAssignment = await IssueAssignments.findByPk(issueId, {
                include: [
                    {
                        model: Tasks,
                        as: 'task',
                        required: true,
                        attributes: ['id', 'task_name', 'work_request_id', 'status', 'review_stage'],
                        include: [
                            {
                                model: WorkRequests,
                                required: true,
                                include: [
                                    {
                                        model: User,
                                        as: 'users',
                                        attributes: ['id', 'name', 'email']
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        model: IssueUserAssignments,
                        as: 'userAssignments',
                        include: [
                            {
                                model: User,
                                as: 'user',
                                attributes: ['id', 'name', 'email']
                            }
                        ]
                    },
                    {
                        model: IssueAssignmentTypes,
                        as: 'issueTypeLinks',
                        include: [
                            {
                                model: IssueRegister,
                                as: 'issueRegister',
                                attributes: ['id', 'change_issue_type', 'description']
                            }
                        ]
                    },
                    {
                        model: User,
                        as: 'requester',
                        attributes: ['id', 'name', 'email']
                    }
                ]
            });

            if (!issueAssignment) {
                return res.status(404).json({
                    success: false,
                    error: 'Issue not found'
                });
            }

            // Verify manager access - super admin, assigned to work request, or manager/lead of assigned issue users
            const issueWorkRequestId = issueAssignment.task?.work_request_id;
            const requesterId = issueAssignment.requested_by_user_id ? Number(issueAssignment.requested_by_user_id) : null;
            const assignedIssueUserIds = (issueAssignment.userAssignments || [])
                .map(iua => Number(iua.user_id))
                .filter(uid => uid && uid !== requesterId);
            const hasIssueManagerAccess = await hasManagerAccessForWorkItem(req.user, issueWorkRequestId, assignedIssueUserIds);

            if (!hasIssueManagerAccess) {
                return res.status(404).json({
                    success: false,
                    error: 'Issue not found or not assigned to you'
                });
            }
            // Whoever is doing the change (or parent task if unassigned), their manager may review it
            if (issueAssignment.task_id && await isDelegatedAway(req.user, issueAssignment.task_id, assignedIssueUserIds)) {
                return res.status(403).json({ success: false, error: 'This task was delegated to another manager; only that manager can review its changes' });
            }

            // Validation: Issue must be completed for manager to review
            if (issueAssignment.status !== 'completed') {
                return res.status(400).json({
                    success: false,
                    error: 'Issue must be completed before review. Current status: ' + issueAssignment.status
                });
            }

            // Validation: Check if manager has already reviewed (review_stage should not be past manager_review)
            const currentReviewStage = issueAssignment.review_stage || 'not_started';
            const stagesAfterManagerReview = ['pm_review', 'change_requested', 'final_approved'];

            if (stagesAfterManagerReview.includes(currentReviewStage)) {
                return res.status(400).json({
                    success: false,
                    error: 'Manager has already reviewed this issue. Current review stage: ' + currentReviewStage + '. Waiting for next level review.'
                });
            }

            // Store previous stage for history
            const previousStage = currentReviewStage;
            let newStatus = issueAssignment.status;
            let newReview = issueAssignment.review;
            let newStage = currentReviewStage;

            // Update the issue
            const updateData = {};

            // Determine what to update based on action
            if (action === 'approved') {
                // Manager approved, move to pm_review stage (next level)
                updateData.review_stage = 'pm_review';
                updateData.review = 'pending'; // Reset to pending for next level review (PM)
                newStage = 'pm_review';
            } else if (action === 'change_request') {
                // Change request - only update review field, keep review_stage as is
                updateData.review = 'change_request';
                // If issue is completed, change status back to in_progress; the end date is set again
                // when the artist resubmits (an open change has no end date, UAT ISSUES #4)
                if (issueAssignment.status === 'completed') {
                    newStatus = 'in_progress';
                    updateData.status = newStatus;
                    updateData.end_date = null;
                }
            }

            updateData.notification_alert = 0;
            await IssueAssignments.update(updateData, { where: { id: issueId } });

            // If action is change_request, delete all related issue documents
            if (action === 'change_request') {
                // Find all issue user assignments for this issue
                const issueUserAssignments = await IssueUserAssignments.findAll({
                    where: { issue_assignment_id: issueId }
                });

                const issueUserAssignmentIds = issueUserAssignments.map(iua => iua.id);

                // Delete the artist's output documents; the PMT's reference files stay
                if (issueUserAssignmentIds.length > 0) {
                    await IssueDocuments.destroy({
                        where: {
                            issue_user_assignment_id: { [Op.in]: issueUserAssignmentIds },
                            [Op.or]: [{ uploaded_by: { [Op.ne]: 'pmt' } }, { uploaded_by: null }]
                        }
                    });
                }
            }

            // Create review history entry for issue (using task_id)
            if (issueAssignment.task_id) {
                await TaskReviewHistory.create({
                    task_id: issueAssignment.task_id,
                    reviewer_id: manager_id,
                    reviewer_type: 'manager',
                    action: action,
                    comments: comments || null,
                    previous_stage: previousStage,
                    new_stage: newStage
                });
            }

            // Send email to assigned users about the review
            if (issueAssignment.userAssignments && issueAssignment.userAssignments.length > 0) {
                const manager = req.user;
                const task = issueAssignment.task;
                const workRequest = task ? task.WorkRequest : null;

                for (const userAssignment of issueAssignment.userAssignments) {
                    const user = userAssignment.user;
                    if (user && user.email) {
                        const html = renderTemplate('taskReviewNotification', {
                            user_name: user.name,
                            manager_name: manager.name,
                            manager_email: manager.email,
                            task_name: issueAssignment.version ? `Issue ${issueAssignment.version}` : 'Issue',
                            project_name: workRequest?.project_name || 'N/A',
                            brand: workRequest?.brand || 'N/A',
                            action: action === 'approved' ? 'Approved' : 'Change Requested',
                            comments: comments || 'No comments provided',
                            review_date: new Date().toLocaleDateString('en-IN', {
                                year: 'numeric',
                                month: 'long',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit'
                            }),
                            frontend_url: process.env.FRONTEND_URL
                        });

                        await sendMail({
                            to: user.email,
                            subject: `Issue Review Update - ${action === 'approved' ? 'Approved' : 'Change Requested'}`,
                            html
                        });
                    }
                }
            }

            // Fetch updated issue
            const updatedIssue = await IssueAssignments.findByPk(issueId, {
                attributes: ['id', 'issue_id', 'version', 'status', 'review_stage', 'deadline', 'description'],
                include: [
                    {
                        model: IssueUserAssignments,
                        as: 'userAssignments',
                        include: [
                            {
                                model: User,
                                as: 'user',
                                attributes: ['id', 'name', 'email']
                            }
                        ]
                    }
                ]
            });

            await recordIssueHistory({
                req,
                issueAssignmentId: issueId,
                taskId: issueAssignment.task_id,
                workRequestId: issueAssignment.task_id ? issueAssignment.task?.work_request_id : null,
                action: action === 'approved' ? 'manager_approved' : 'manager_change_requested',
                previousData: issueAssignment,
                nextData: updatedIssue,
                // real before/after values (before: `review: action` contradicted new_review)
                changes: {
                    manager_action: action,
                    review: { before: issueAssignment.review, after: updateData.review !== undefined ? updateData.review : issueAssignment.review },
                    review_stage: { before: previousStage, after: newStage },
                    status: { before: issueAssignment.status, after: newStatus }
                },
                previousStatus: issueAssignment.status,
                newStatus,
                previousReview: issueAssignment.review,
                newReview: updateData.review !== undefined ? updateData.review : issueAssignment.review,
                previousReviewStage: previousStage,
                newReviewStage: newStage,
                comments: comments || null,
                relatedManagerId: manager_id,
                relatedUserId: updatedIssue?.userAssignments?.[0]?.user?.id || null
            });

            return res.json({
                success: true,
                data: {
                    type: 'issue',
                    issue: updatedIssue,
                    reviewAction: {
                        action,
                        previousStage,
                        newStage,
                        statusChanged: newStatus !== issueAssignment.status,
                        previousStatus: issueAssignment.status,
                        newStatus
                    }
                },
                message: `Issue review ${action === 'approved' ? 'approved' : 'change requested'} successfully`
            });
        }
    } catch (error) {
        console.error('Error reviewing:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to review'
        });
    }
};

// Share task or issue for client review (PM Review stage)
const shareForClientReview = async (req, res) => {
    try {
        const manager_id = req.user.id;
        const { work_request_id, task_ids, issue_ids, task_document_ids, issue_document_ids, share_link } = req.body;
        const shouldShareLink = share_link !== false && share_link !== 'false' && share_link !== 0 && share_link !== '0';
        const hasExplicitTaskDocs = task_document_ids !== undefined && task_document_ids !== null;
        const hasExplicitIssueDocs = issue_document_ids !== undefined && issue_document_ids !== null;

        if (hasExplicitTaskDocs && !Array.isArray(task_document_ids)) {
            return res.status(400).json({ success: false, error: 'task_document_ids must be an array' });
        }
        if (hasExplicitIssueDocs && !Array.isArray(issue_document_ids)) {
            return res.status(400).json({ success: false, error: 'issue_document_ids must be an array' });
        }
        if (!shouldShareLink
            && (!hasExplicitTaskDocs || task_document_ids.length === 0)
            && (!hasExplicitIssueDocs || issue_document_ids.length === 0)
            && (hasExplicitTaskDocs || hasExplicitIssueDocs)) {
            return res.status(400).json({
                success: false,
                error: 'Select at least one document or link to share with client'
            });
        }

        // Check if either task_ids or issue_ids is provided
        if ((!task_ids || !Array.isArray(task_ids) || task_ids.length === 0) &&
            (!issue_ids || !Array.isArray(issue_ids) || issue_ids.length === 0)) {
            return res.status(400).json({
                success: false,
                error: 'Either task_ids (array) or issue_ids (array) is required'
            });
        }

        if (!work_request_id) {
            return res.status(400).json({
                success: false,
                error: 'work_request_id is required'
            });
        }

        // Access (R2): the caller must be a task manager (request manager, delegated manager or the
        // artist's manager) of every task / of the task of every change being shared
        const parsedShareTaskIds = (Array.isArray(task_ids) ? task_ids : []).map(id => parseId(id));
        const parsedShareIssueIds = (Array.isArray(issue_ids) ? issue_ids : []).map(id => parseId(id));
        if (parsedShareTaskIds.includes(null) || parsedShareIssueIds.includes(null)) {
            return res.status(400).json({ success: false, error: 'task_ids and issue_ids must contain valid IDs' });
        }
        let hasAccess = parsedShareTaskIds.length > 0 || parsedShareIssueIds.length > 0;
        for (const shareTaskId of new Set(parsedShareTaskIds)) {
            if (!shareTaskId || !(await canActOnTask(req.user, shareTaskId))) {
                hasAccess = false;
                break;
            }
        }
        if (hasAccess && parsedShareIssueIds.length > 0) {
            const shareIssues = await IssueAssignments.findAll({
                where: { id: { [Op.in]: [...new Set(parsedShareIssueIds)] } },
                attributes: ['id', 'task_id', 'requested_by_user_id'],
                include: [{ model: IssueUserAssignments, as: 'userAssignments', attributes: ['user_id'] }]
            });
            if (shareIssues.length !== new Set(parsedShareIssueIds).size) {
                return res.status(404).json({ success: false, error: 'Issue not found' });
            }
            for (const issue of shareIssues) {
                const reqId = issue.requested_by_user_id ? Number(issue.requested_by_user_id) : null;
                const issueWorkers = (issue.userAssignments || []).map(u => Number(u.user_id)).filter(uid => uid && uid !== reqId);
                if (!issue.task_id || !(await canActOnTask(req.user, issue.task_id, issueWorkers))) {
                    hasAccess = false;
                    break;
                }
            }
        }

        if (!hasAccess) {
            return res.status(403).json({
                success: false,
                error: 'You are not authorized to share this. Only a manager of this task/issue can share for client review.'
            });
        }

        // Get work request details now
        const workRequest = await WorkRequests.findOne({
            where: { id: work_request_id },
            include: [
                {
                    model: User,
                    as: 'users',
                    attributes: ['id', 'name', 'email']
                }
            ]
        });

        if (!workRequest) {
            return res.status(404).json({
                success: false,
                error: 'Work request not found'
            });
        }

        // Get manager details
        const manager = req.user;

        // Get client (work request creator) details
        const client = workRequest.users;

        if (!client) {
            return res.status(404).json({
                success: false,
                error: 'Client (work request creator) not found'
            });
        }

        // Collect all items to share and their documents
        const itemsToShare = [];
        let allDocuments = [];
        const sharedTaskIds = [];
        const sharedIssueIds = [];

        // Handle task sharing if task_ids is provided
        if (task_ids && Array.isArray(task_ids) && task_ids.length > 0) {
            for (const taskId of task_ids) {
                const taskIdInt = parseInt(taskId, 10);
                if (isNaN(taskIdInt)) {
                    return res.status(400).json({ success: false, error: 'Invalid task ID: ' + taskId });
                }

                // Get the task details
                const task = await Tasks.findOne({
                    where: { id: taskIdInt, work_request_id: work_request_id },
                    include: [
                        {
                            model: User,
                            as: 'assignedUsers',
                            attributes: ['id', 'name', 'email'],
                            through: { attributes: [] }
                        },
                        {
                            model: IssueAssignments,
                            as: 'issueAssignments',
                            include: [
                                {
                                    model: IssueAssignmentTypes,
                                    as: 'issueTypeLinks',
                                    include: [
                                        {
                                            model: IssueRegister,
                                            as: 'issueRegister',
                                            attributes: ['id', 'change_issue_type', 'description']
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                });

                if (!task) {
                    return res.status(404).json({
                        success: false,
                        error: 'Task not found or does not belong to this work request: ' + taskId
                    });
                }

                // Check if task is in correct stage for client review
                if (task.review_stage !== 'pm_review') {
                    return res.status(400).json({
                        success: false,
                        error: 'Task must be in pm_review stage to share with client. Current stage: ' + (task.review_stage || 'not_started') + ' for task: ' + taskId
                    });
                }

                // Get task assignment IDs for document lookup
                const taskAssignments = await TaskAssignments.findAll({
                    where: { task_id: taskIdInt },
                    attributes: ['id']
                });
                const taskAssignmentIds = taskAssignments.map(ta => ta.id);

                // Get documents for this task: when task_document_ids is explicitly passed (even []),
                // honour that exact selection so the manager can share only link, only files, or both.
                let taskDocuments = [];
                if (hasExplicitTaskDocs) {
                    if (task_document_ids.length > 0 && taskAssignmentIds.length > 0) {
                        taskDocuments = await TaskDocuments.findAll({
                            where: {
                                id: { [Op.in]: task_document_ids },
                                task_assignment_id: { [Op.in]: taskAssignmentIds }
                            },
                            attributes: ['id', 'document_name', 'document_path']
                        });
                    }
                } else if (taskAssignmentIds.length > 0) {
                    taskDocuments = await TaskDocuments.findAll({
                        where: {
                            task_assignment_id: { [Op.in]: taskAssignmentIds }
                        },
                        attributes: ['id', 'document_name', 'document_path']
                    });
                }

                if (hasExplicitTaskDocs && taskDocuments.length === 0 && (!shouldShareLink || !task.link)) {
                    return res.status(400).json({
                        success: false,
                        error: `Task "${task.task_name}" has no deliverable link to share; select at least one document`
                    });
                }

                itemsToShare.push({
                    type: 'task',
                    id: task.id,
                    name: task.task_name,
                    deadline: task.deadline,
                    link: shouldShareLink ? (task.link || null) : null
                });

                allDocuments = [...allDocuments, ...taskDocuments];

                // Update intimate_client to 1 (shared with client for review)
                // Also set the shared_with_client_at date
                await Tasks.update(
                    { intimate_client: 1, shared_with_client_at: new Date() },
                    { where: { id: taskIdInt } }
                );

                sharedTaskIds.push({ taskId: taskIdInt, workRequestId: work_request_id });

                await recordTaskHistory({
                    req,
                    taskId: taskIdInt,
                    workRequestId: work_request_id,
                    action: 'shared_for_client_review',
                    previousData: task,
                    nextData: { intimate_client: 1, shared_with_client_at: new Date(), share_link: shouldShareLink, shared_document_ids: taskDocuments.map(d => d.id) },
                    previousStatus: task.status,
                    newStatus: task.status,
                    previousReviewStage: task.review_stage,
                    newReviewStage: task.review_stage,
                    comments: 'Task shared with client by manager',
                    relatedManagerId: manager_id
                });

                // Update intimate_client to 1 for the documents that are being shared
                if (taskDocuments.length > 0) {
                    await TaskDocuments.update(
                        { intimate_client: 1 },
                        { where: { id: { [Op.in]: taskDocuments.map(d => d.id) } } }
                    );
                }
            }
        }

        // Handle issue sharing if issue_ids is provided
        if (issue_ids && Array.isArray(issue_ids) && issue_ids.length > 0) {
            for (const issueId of issue_ids) {
                const issueIdInt = parseInt(issueId, 10);
                if (isNaN(issueIdInt)) {
                    return res.status(400).json({ success: false, error: 'Invalid issue ID: ' + issueId });
                }

                // Get the issue details
                const issueAssignment = await IssueAssignments.findByPk(issueIdInt, {
                    include: [
                        {
                            model: Tasks,
                            as: 'task',
                            attributes: ['id', 'task_name', 'work_request_id'],
                            where: { work_request_id: work_request_id }
                        },
                        {
                            model: IssueUserAssignments,
                            as: 'userAssignments',
                            include: [
                                {
                                    model: User,
                                    as: 'user',
                                    attributes: ['id', 'name', 'email']
                                }
                            ]
                        },
                        {
                            model: IssueAssignmentTypes,
                            as: 'issueTypeLinks',
                            include: [
                                {
                                    model: IssueRegister,
                                    as: 'issueRegister',
                                    attributes: ['id', 'change_issue_type', 'description']
                                }
                            ]
                        },
                        {
                            model: User,
                            as: 'requester',
                            attributes: ['id', 'name', 'email']
                        }
                    ]
                });

                if (!issueAssignment) {
                    return res.status(404).json({
                        success: false,
                        error: 'Issue not found or does not belong to this work request: ' + issueId
                    });
                }

                // Check if issue is in correct stage for client review
                if (issueAssignment.review_stage !== 'pm_review') {
                    return res.status(400).json({
                        success: false,
                        error: 'Issue must be in pm_review stage to share with client. Current stage: ' + (issueAssignment.review_stage || 'not_started') + ' for issue: ' + issueId
                    });
                }

                // Get issue user assignment IDs for document lookup
                const issueUserAssignments = await IssueUserAssignments.findAll({
                    where: { issue_assignment_id: issueIdInt },
                    attributes: ['id']
                });
                const issueUserAssignmentIds = issueUserAssignments.map(iua => iua.id);

                // Get documents for this issue: when issue_document_ids is explicitly passed (even []),
                // honour that exact selection so the manager can share only link, only files, or both.
                let issueDocuments = [];
                if (hasExplicitIssueDocs) {
                    if (issue_document_ids.length > 0 && issueUserAssignmentIds.length > 0) {
                        issueDocuments = await IssueDocuments.findAll({
                            where: {
                                id: { [Op.in]: issue_document_ids },
                                issue_user_assignment_id: { [Op.in]: issueUserAssignmentIds },
                                // the PMT's own reference files are never shared back as output (B-09)
                                [Op.or]: [{ uploaded_by: { [Op.ne]: 'pmt' } }, { uploaded_by: null }],
                            },
                            attributes: ['id', 'document_name', 'document_path']
                        });
                    }
                } else if (issueUserAssignmentIds.length > 0) {
                    issueDocuments = await IssueDocuments.findAll({
                        where: {
                            issue_user_assignment_id: { [Op.in]: issueUserAssignmentIds },
                            // the PMT's own reference files are never shared back as output (B-09)
                            [Op.or]: [{ uploaded_by: { [Op.ne]: 'pmt' } }, { uploaded_by: null }],
                        },
                        attributes: ['id', 'document_name', 'document_path']
                    });
                }

                if (hasExplicitIssueDocs && issueDocuments.length === 0 && (!shouldShareLink || !issueAssignment.link)) {
                    return res.status(400).json({
                        success: false,
                        error: `Issue ${issueAssignment.version || issueAssignment.id} has no deliverable link to share; select at least one document`
                    });
                }

                itemsToShare.push({
                    type: 'issue',
                    id: issueAssignment.id,
                    name: issueAssignment.version ? `Issue ${issueAssignment.version}` : `Issue ${issueAssignment.id}`,
                    description: issueAssignment.description,
                    deadline: issueAssignment.deadline,
                    link: shouldShareLink ? (issueAssignment.link || null) : null
                });

                allDocuments = [...allDocuments, ...issueDocuments];

                // Update intimate_client to 1 (shared with client for review)
                // Also set the shared_with_client_at date
                await IssueAssignments.update(
                    { intimate_client: 1, shared_with_client_at: new Date() },
                    { where: { id: issueIdInt } }
                );

                sharedIssueIds.push({ issueAssignmentId: issueIdInt, taskId: issueAssignment.task_id, workRequestId: work_request_id });

                await recordIssueHistory({
                    req,
                    issueAssignmentId: issueIdInt,
                    taskId: issueAssignment.task_id,
                    workRequestId: issueAssignment.task?.work_request_id || work_request_id,
                    action: 'shared_for_client_review',
                    previousData: issueAssignment,
                    nextData: { intimate_client: 1, shared_with_client_at: new Date(), share_link: shouldShareLink, shared_document_ids: issueDocuments.map(d => d.id) },
                    previousStatus: issueAssignment.status,
                    newStatus: issueAssignment.status,
                    previousReviewStage: issueAssignment.review_stage,
                    newReviewStage: issueAssignment.review_stage,
                    comments: 'Issue shared with client by manager',
                    relatedManagerId: manager_id
                });

                // Update intimate_client to 1 for the documents that are being shared
                if (issueDocuments.length > 0) {
                    await IssueDocuments.update(
                        { intimate_client: 1 },
                        { where: { id: { [Op.in]: issueDocuments.map(d => d.id) } } }
                    );
                }
            }
        }

        await recordWorkRequestHistory({
            req,
            workRequestId: work_request_id,
            action: 'shared_for_client_review',
            previousData: workRequest,
            nextData: {
                shared_task_ids: sharedTaskIds.map(item => item.taskId),
                shared_issue_ids: sharedIssueIds.map(item => item.issueAssignmentId)
            },
            previousStatus: workRequest.status,
            newStatus: workRequest.status,
            comments: 'Items shared with client by manager',
            relatedUserId: workRequest.user_id,
            relatedManagerId: manager_id
        });

        // Send email to client with all items and documents
        const html = renderTemplate('clientReviewNotification', {
            client_name: client.name,
            manager_name: manager.name,
            manager_email: manager.email,
            task_name: itemsToShare.map(item => item.name).join(', '),
            task_id: itemsToShare.length > 0 ? itemsToShare[0].id : null,
            project_name: workRequest.project_name || 'N/A',
            brand: workRequest.brand || 'N/A',
            work_request_id: workRequest.id,
            deadline: itemsToShare.length > 0 && itemsToShare[0].deadline
                ? new Date(itemsToShare[0].deadline).toLocaleDateString('en-IN', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric'
                }) : 'Not set',
            documents: allDocuments.map(doc => ({
                document_name: doc.document_name,
                document_path: `${String(process.env.BACKEND_URL || '').replace(/\/+$/, '')}/${String(doc.document_path || '').replace(/^\/+/, '')}`
            })),
            frontend_url: process.env.FRONTEND_URL
        });

        await sendMail({
            to: client.email,
            subject: `Review Request - ${itemsToShare.map(item => item.name).join(', ')}`,
            html
        });

        return res.json({
            success: true,
            data: {
                items: itemsToShare,
                work_request: {
                    id: workRequest.id,
                    project_name: workRequest.project_name
                },
                client: {
                    id: client.id,
                    name: client.name,
                    email: client.email
                },
                documents: allDocuments,
                email_sent: true
            },
            message: 'Items shared with client for review successfully'
        });
    } catch (error) {
        console.error('Error sharing for client review:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to share for client review'
        });
    }
};

const acceptIssueRequest = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) {
            return res.status(400).json({ success: false, error: 'Invalid issue assignment ID' });
        }
        const manager_id = req.user.id;

        // ✅ SIMPLE DIRECT METHOD as requested:
        // 1. Get issue with task only
        const issueAssignment = await IssueAssignments.findByPk(id, {
            include: [
                {
                    model: Tasks,
                    as: 'task',
                    attributes: ['id', 'task_name', 'work_request_id', 'request_type_id']
                },
                { model: User, as: 'requester', attributes: ['id', 'name', 'email'] }
            ]
        });

        if (!issueAssignment) {
            return res.status(404).json({ success: false, error: 'Issue assignment not found' });
        }

        if (!issueAssignment.task) {
            return res.status(400).json({ success: false, error: 'Issue assignment is not linked to a valid task' });
        }

        const task = issueAssignment.task;

        // 2. Access (R2): a task manager of the change's task (request manager, delegated manager
        //    or the artist's manager)
        if (!(await canActOnTask(req.user, task.id))) {
            return res.status(403).json({
                success: false,
                error: 'You are not authorized to accept this issue request. Only a manager of this task can accept.'
            });
        }

        // Divisions of the task's request type: still returned as `division_ids` (response contract)
        const requestType = await RequestType.findByPk(task.request_type_id, {
            include: [{ model: Division, through: { attributes: [] }, attributes: ['id'] }]
        });
        const divisionIds = requestType?.Divisions?.map(d => d.id) || [];

        if (issueAssignment.status === 'm_accepted') {
            return res.status(400).json({ success: false, error: 'Issue request is already accepted by manager' });
        }
        if (issueAssignment.is_deleted || issueAssignment.status !== 'm_pending') {
            return res.status(400).json({ success: false, error: `Issue request cannot be accepted from status '${issueAssignment.status}'` });
        }

        // Update status to m_accepted and reset notification_alert
        await IssueAssignments.update({ status: 'm_accepted', notification_alert: 0 }, { where: { id } });

        await recordIssueHistory({
            req,
            issueAssignmentId: id,
            taskId: task.id,
            workRequestId: task.work_request_id,
            action: 'manager_accepted',
            previousData: issueAssignment,
            nextData: { status: 'm_accepted', notification_alert: 0 },
            previousStatus: issueAssignment.status,
            newStatus: 'm_accepted',
            comments: 'Issue request accepted by manager',
            relatedUserId: issueAssignment.requested_by_user_id
        });

        // Get work request details for email
        let workRequest = null;
        if (task.work_request_id) {
            workRequest = await WorkRequests.findByPk(task.work_request_id, {
                attributes: ['id', 'project_name', 'brand']
            });
        }

        // Send email notification
        const requester = issueAssignment.requester;
        if (requester) {
            const html = renderTemplate('issueAcceptanceNotification', {
                user_name: requester.name,
                issue_version: issueAssignment.version,
                issue_description: issueAssignment.description,
                task_name: task.task_name,
                project_name: workRequest ? workRequest.project_name : 'N/A',
                brand: workRequest ? workRequest.brand : 'N/A',
                request_type: requestType?.request_type || 'N/A',
                accepted_at: new Date().toLocaleDateString('en-IN', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                }),
                frontend_url: process.env.FRONTEND_URL
            });

            await sendMail({
                to: requester.email,
                subject: 'Issue Request Accepted',
                html
            });
        }

        res.json({
            success: true,
            message: 'Issue request accepted successfully',
            data: {
                task_id: task.id,
                request_type_id: task.request_type_id,
                division_ids: divisionIds,
                authorized_manager: manager_id
            }
        });
    } catch (error) {
        console.error('Error accepting issue request:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

// When the PM asked for changes, the task / previous version was re-opened (in_progress +
// change_requested). Cancelling that change puts it back as it was: completed, with valid dates
// (UAT ISSUES #3: before, the review went back to the PM but the status stayed in_progress, so the
// PM approval was refused for good).
const reopenedBack = (row) => {
    if (!row || row.status !== 'in_progress' || row.review_stage !== 'change_requested') return {};
    const today = todayDateOnly();
    const start = row.start_date && String(row.start_date).slice(0, 10) <= today ? String(row.start_date).slice(0, 10) : today;
    const back = { status: 'completed' };
    if (!row.start_date || String(row.start_date).slice(0, 10) !== start) back.start_date = start;
    if (!row.end_date || String(row.end_date).slice(0, 10) < start) back.end_date = today;
    return back;
};

const cancelIssueRequest = async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (isNaN(id)) {
            return res.status(400).json({ success: false, error: 'Invalid issue assignment ID' });
        }
        const manager_id = req.user.id;
        const cancelReason = req.body.reason || req.body.comments || 'Cancelled by manager';

        // 1. Get issue assignment with its task and requester (PMT)
        const issueAssignment = await IssueAssignments.findByPk(id, {
            include: [
                {
                    model: Tasks,
                    as: 'task',
                    attributes: ['id', 'task_name', 'work_request_id', 'request_type_id']
                },
                { model: User, as: 'requester', attributes: ['id', 'name', 'email'] }
            ]
        });

        if (!issueAssignment) {
            return res.status(404).json({ success: false, error: 'Issue assignment not found' });
        }

        // Child issues (issue_id set) have task_id = null; resolve the context task
        // through the parent issue for authorization, history and email details
        let task = issueAssignment.task;
        if (!task && issueAssignment.issue_id) {
            const parentIssue = await IssueAssignments.findByPk(issueAssignment.issue_id, {
                include: [{
                    model: Tasks,
                    as: 'task',
                    attributes: ['id', 'task_name', 'work_request_id', 'request_type_id']
                }]
            });
            if (parentIssue && parentIssue.task) {
                task = parentIssue.task;
            }
        }

        if (!task) {
            return res.status(400).json({ success: false, error: 'Issue assignment is not linked to a valid task or parent issue' });
        }

        // 2. Authorization (R2): a task manager of the change's task
        if (!(await canActOnTask(req.user, task.id))) {
            return res.status(403).json({
                success: false,
                error: 'You are not authorized to cancel this issue request. Only a manager of this task can cancel.'
            });
        }

        if (issueAssignment.status === 'cancelled') {
            return res.status(400).json({ success: false, error: 'Issue request is already cancelled' });
        }

        // 3. Soft delete + cancel the issue assignment
        const previousStatus = issueAssignment.status;
        await IssueAssignments.update(
            { is_deleted: 1, status: 'cancelled', notification_alert: 0 },
            { where: { id } }
        );

        await recordIssueHistory({
            req,
            issueAssignmentId: id,
            taskId: task.id,
            workRequestId: task.work_request_id,
            parentIssueId: issueAssignment.issue_id,
            action: 'manager_cancelled',
            previousData: issueAssignment,
            nextData: { is_deleted: 1, status: 'cancelled', notification_alert: 0 },
            previousStatus: previousStatus,
            newStatus: 'cancelled',
            comments: `Issue request cancelled by manager. Reason: ${cancelReason}`,
            relatedUserId: issueAssignment.requested_by_user_id
        });

        // 4. Reset the related record (parent issue or task) back to PM review
        let parentIssueReset = false;
        let taskReviewReset = false;

        if (issueAssignment.issue_id) {
            // Linked to a parent issue -> reset that issue's review back to PM review
            const parentIssue = await IssueAssignments.findByPk(issueAssignment.issue_id, {
                include: [{ model: User, as: 'requester', attributes: ['id', 'name', 'email'] }]
            });

            if (parentIssue) {
                const parentBack = reopenedBack(parentIssue);
                await IssueAssignments.update(
                    Object.assign({ review: 'pending', review_stage: 'pm_review' }, parentBack),
                    { where: { id: issueAssignment.issue_id } }
                );

                await recordIssueHistory({
                    req,
                    issueAssignmentId: parentIssue.id,
                    taskId: task.id,
                    workRequestId: task.work_request_id,
                    parentIssueId: parentIssue.issue_id,
                    action: 'review_reset_to_pm',
                    previousData: parentIssue,
                    nextData: Object.assign({ review: 'pending', review_stage: 'pm_review' }, parentBack),
                    previousStatus: parentIssue.status,
                    newStatus: parentBack.status || parentIssue.status,
                    previousReview: parentIssue.review,
                    newReview: 'pending',
                    previousReviewStage: parentIssue.review_stage,
                    newReviewStage: 'pm_review',
                    comments: `Issue review reset to PM review after linked change was cancelled. Reason: ${cancelReason}`,
                    relatedUserId: parentIssue.requested_by_user_id
                });

                parentIssueReset = true;
            }
        } else if (issueAssignment.task_id) {
            // No parent issue but linked to a task -> reset that task's review back to PM review
            const relatedTask = await Tasks.findByPk(issueAssignment.task_id, {
                attributes: ['id', 'task_name', 'status', 'review', 'review_stage', 'start_date', 'end_date', 'work_request_id']
            });

            if (relatedTask) {
                // other open changes on the task keep it re-opened
                const otherOpen = await IssueAssignments.count({
                    where: { task_id: issueAssignment.task_id, is_deleted: 0, id: { [Op.ne]: id }, status: { [Op.notIn]: ['completed', 'cancelled', 'rejected'] } }
                });
                const taskBack = otherOpen ? {} : reopenedBack(relatedTask);
                await Tasks.update(
                    Object.assign({ review: 'pending', review_stage: 'pm_review' }, taskBack),
                    { where: { id: issueAssignment.task_id } }
                );

                await recordTaskHistory({
                    req,
                    taskId: issueAssignment.task_id,
                    workRequestId: relatedTask.work_request_id,
                    action: 'review_reset_to_pm',
                    previousData: relatedTask,
                    nextData: Object.assign({ review: 'pending', review_stage: 'pm_review' }, taskBack),
                    previousStatus: relatedTask.status,
                    newStatus: taskBack.status || relatedTask.status,
                    previousReview: relatedTask.review,
                    newReview: 'pending',
                    previousReviewStage: relatedTask.review_stage,
                    newReviewStage: 'pm_review',
                    comments: `Task review reset to PM review after linked issue change was cancelled. Reason: ${cancelReason}`,
                    relatedUserId: issueAssignment.requested_by_user_id
                });

                taskReviewReset = true;
            }
        }

        // 5. Get work request details for email
        let workRequest = null;
        if (task.work_request_id) {
            workRequest = await WorkRequests.findByPk(task.work_request_id, {
                attributes: ['id', 'project_name', 'brand']
            });
        }

        // 6. Send email to the PMT (requester) with the cancellation reason
        const pmt = issueAssignment.requester;
        let emailSentTo = null;
        if (pmt && pmt.email) {
            const html = renderTemplate('issueCancellationNotification', {
                user_name: pmt.name,
                issue_version: issueAssignment.version,
                issue_description: issueAssignment.description,
                task_name: task.task_name,
                project_name: workRequest ? workRequest.project_name : 'N/A',
                brand: workRequest ? workRequest.brand : 'N/A',
                request_type: (await RequestType.findByPk(task.request_type_id, { attributes: ['request_type'] }))?.request_type || 'N/A',
                cancel_reason: cancelReason,
                cancelled_at: new Date().toLocaleDateString('en-IN', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                }),
                frontend_url: process.env.FRONTEND_URL
            });

            await sendMail({
                to: pmt.email,
                subject: 'Issue Request Cancelled',
                html
            });
            emailSentTo = pmt.email;
        }

        res.json({
            success: true,
            message: 'Issue request cancelled successfully',
            data: {
                id,
                issue_id: issueAssignment.issue_id,
                task_id: task.id,
                status: 'cancelled',
                is_deleted: 1,
                parent_review_reset: parentIssueReset,
                task_review_reset: taskReviewReset,
                email_sent_to: emailSentTo
            }
        });
    } catch (error) {
        console.error('Error cancelling issue request:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

// One issue (change) as listed by GET /issue-assignments; GET /user/:user_id/issues returns the
// same objects. assignedSelf = the list was asked with assigned_to=self (only the caller's rows).
const issueAssignmentListIncludes = (assignedSelf = false) => [
        {
            model: Tasks,
            as: 'task',
            attributes: ['id', 'task_name', 'work_request_id', 'deadline', 'status', 'task_type_id'],
            include: [
                {
                    model: WorkRequests,
                    attributes: ['id', 'project_name', 'brand', 'priority', 'status'],
                    include: [
                        {
                            model: User,
                            as: 'users',
                            attributes: ['id', 'name', 'email']
                        },
                        {
                            model: RequestType,
                            attributes: ['id', 'request_type']
                        },
                        {
                            model: WorkRequestManagers,
                            attributes: ['id', 'manager_id'],
                            include: [
                                {
                                    model: User,
                                    as: 'manager',
                                    attributes: ['id', 'name', 'email']
                                }
                            ]
                        }
                    ]
                },
                {
                    model: TaskType,
                    attributes: ['id', 'task_type', 'description']
                },
                {
                    model: TaskAssignments,
                    attributes: ['id', 'user_id'],
                    include: [
                        {
                            model: User,
                            attributes: ['id', 'name', 'email', 'job_role_id']
                        }
                    ]
                }
            ]
        },
        {
            model: IssueAssignmentTypes,
            as: 'issueTypeLinks',
            include: [
                {
                    model: IssueRegister,
                    as: 'issueRegister',
                    attributes: ['id', 'change_issue_type', 'description']
                }
            ]
        },
        {
            model: User,
            as: 'requester',
            attributes: ['id', 'name', 'email']
        },
        {
            model: IssueUserAssignments,
            as: 'userAssignments',
            required: assignedSelf,
            include: [
                {
                    model: User,
                    as: 'user',
                    attributes: ['id', 'name', 'email'],
                    include: [
                        {
                            model: Division,
                            as: 'Divisions',
                            attributes: ['id', 'title'],
                            through: { attributes: [] }
                        }
                    ]
                },
                {
                    model: IssueDocuments,
                    as: 'documents',
                    attributes: ['id', 'document_name', 'document_path', 'document_type', 'document_size', 'uploaded_at', 'status', 'version', 'review', 'uploaded_by']
                }
            ]
        }
    ];

// Active Creative Leads (role 3) of the divisions that handle each request type: { request_type_id: [lead] }.
// A lead has the manager's rights on every request of their division, also on requests raised before
// they became a lead (not yet in work_request_managers), so the change's managers list shows them too.
const loadDivisionLeads = async issues => {
    const requestTypeIds = [...new Set(issues
        .map(issue => issue.task?.WorkRequest?.RequestType?.id)
        .filter(Boolean))];
    if (!requestTypeIds.length) return {};
    const rows = await sequelize.query(
        `SELECT DISTINCT rdr.request_id, u.id, u.name, u.email
         FROM request_division_reference rdr
         JOIN user_divisions ud ON ud.division_id = rdr.division_id
         JOIN users u ON u.id = ud.user_id
         WHERE rdr.request_id IN (:requestTypeIds) AND u.job_role_id = 3 AND u.account_status = 'active'
         ORDER BY u.name, u.id`,
        { replacements: { requestTypeIds }, type: sequelize.QueryTypes.SELECT }
    );
    const byType = {};
    for (const row of rows) (byType[row.request_id] ||= []).push({ id: row.id, name: row.name, email: row.email });
    return byType;
};

const formatIssueAssignment = (issue, { assignedSelf = false, managerId = null, divisionLeads = {} } = {}) => {
        const wrManagers = issue.task && issue.task.WorkRequest && issue.task.WorkRequest.WorkRequestManagers
            ? issue.task.WorkRequest.WorkRequestManagers.map(wm => ({
                id: wm.manager_id,
                name: wm.manager ? wm.manager.name : null,
                email: wm.manager ? wm.manager.email : null,
                source: 'work_request'
            }))
            : [];

        const taskManagers = issue.task && issue.task.TaskAssignments
            ? issue.task.TaskAssignments
                .filter(ta => ta.User && [1, 2, 3].includes(ta.User.job_role_id))
                .map(ta => ({
                    id: ta.user_id,
                    name: ta.User.name,
                    email: ta.User.email,
                    source: 'task'
                }))
            : [];

        // Creative Leads of the request type's divisions (same rights as the managers)
        const requestTypeId = issue.task?.WorkRequest?.RequestType?.id;
        const leadManagers = (divisionLeads[requestTypeId] || []).map(lead => ({ ...lead, source: 'division_lead' }));

        // Merge, deduplicate by id (request managers first, then task managers, then leads)
        const allManagerIds = new Set(wrManagers.map(m => m.id));
        const mergedManagers = [
            ...wrManagers,
            ...taskManagers.filter(m => !allManagerIds.has(m.id))
        ];
        mergedManagers.forEach(m => allManagerIds.add(m.id));
        mergedManagers.push(...leadManagers.filter(m => !allManagerIds.has(m.id)));

        return {
            id: issue.id,
            issue_id: issue.issue_id,
            version: issue.version,
            description: issue.description,
            notification_alert: issue.notification_alert,
            deadline: issue.deadline,
            start_date: issue.start_date,
            end_date: issue.end_date,
            assignment_type: issue.assignment_type,
            intimate_team: issue.intimate_team,
            intimate_client: issue.intimate_client,
            task_count: issue.task_count,
            link: issue.link,
            status: issue.status,
            review: issue.review,
            review_stage: issue.review_stage,
            created_at: issue.created_at,
            updated_at: issue.updated_at,
            no_of_options_provided: issue.no_of_options_provided,
            no_of_words_written: issue.no_of_words_written,
            options_submitted: issue.options_submitted,
            concept_work: issue.concept_work,
            resize_work: issue.resize_work,
            no_of_concepts: issue.no_of_concepts,
            duration_minutes: issue.duration_minutes,
            duration_seconds: issue.duration_seconds,
            product_shoot: issue.product_shoot,
            no_of_products_shot: issue.no_of_products_shot,
            shoot_setup: issue.shoot_setup,
            no_of_resize: issue.no_of_resize,
            responsive_screen: issue.responsive_screen,
            no_of_responsive_screen: issue.no_of_responsive_screen,
            no_of_images_videos_audio: issue.no_of_images_videos_audio,
            comments: issue.comments,
            task_type: issue.task && issue.task.TaskType ? {
                id: issue.task.TaskType.id,
                task_type: issue.task.TaskType.task_type,
                description: issue.task.TaskType.description
            } : null,
            task_type_name: issue.task && issue.task.TaskType ? issue.task.TaskType.task_type : null,
            task_type_id: issue.task ? issue.task.task_type_id : null,
            task: issue.task ? {
                id: issue.task.id,
                task_name: issue.task.task_name,
                work_request_id: issue.task.work_request_id,
                // Task deadline
                deadline: issue.task.deadline,
                status: issue.task.status,
                task_type_id: issue.task.task_type_id,
                // Task type info at task level
                task_type: issue.task.TaskType ? {
                    id: issue.task.TaskType.id,
                    task_type: issue.task.TaskType.task_type,
                    description: issue.task.TaskType.description
                } : null,
                task_type_name: issue.task.TaskType ? issue.task.TaskType.task_type : null,
                // Include assigned users from the task
                assignedUsers: issue.task.TaskAssignments ? issue.task.TaskAssignments.map(ta => ({
                    id: ta.id,
                    user_id: ta.user_id,
                    user: ta.User ? {
                        id: ta.User.id,
                        name: ta.User.name,
                        email: ta.User.email
                    } : null
                })) : [],
                workRequest: issue.task.WorkRequest ? {
                    id: issue.task.WorkRequest.id,
                    project_name: issue.task.WorkRequest.project_name,
                    brand: issue.task.WorkRequest.brand,
                    priority: issue.task.WorkRequest.priority,
                    status: issue.task.WorkRequest.status,
                    user: issue.task.WorkRequest.users ? {
                        id: issue.task.WorkRequest.users.id,
                        name: issue.task.WorkRequest.users.name,
                        email: issue.task.WorkRequest.users.email
                    } : null,
                    requestType: issue.task.WorkRequest.RequestType ? {
                        id: issue.task.WorkRequest.RequestType.id,
                        request_type: issue.task.WorkRequest.RequestType.request_type
                    } : null,
                    managers: issue.task.WorkRequest.WorkRequestManagers ? issue.task.WorkRequest.WorkRequestManagers.map(wm => ({
                        id: wm.manager_id,
                        name: wm.manager ? wm.manager.name : null,
                        email: wm.manager ? wm.manager.email : null
                    })) : []
                } : null
            } : null,
            requester: issue.requester ? {
                id: issue.requester.id,
                name: issue.requester.name,
                email: issue.requester.email
            } : null,
            issueTypes: issue.issueTypeLinks ? issue.issueTypeLinks.map(link => ({
                id: link.id,
                issue_register_id: link.issue_register_id,
                issueRegister: link.issueRegister ? {
                    id: link.issueRegister.id,
                    change_issue_type: link.issueRegister.change_issue_type,
                    description: link.issueRegister.description
                } : null
            })) : [],
            pmt_documents: issue.userAssignments ? issue.userAssignments.flatMap(ua => ua.documents || []).filter(doc => doc.uploaded_by === 'pmt').map(doc => ({
                id: doc.id,
                document_name: doc.document_name,
                document_path: doc.document_path,
                document_type: doc.document_type,
                document_size: doc.document_size,
                version: doc.version,
                status: doc.status,
                review: doc.review,
                uploaded_at: doc.uploaded_at,
                uploaded_by: doc.uploaded_by
            })) : [],
            assignedUsers: issue.userAssignments ? issue.userAssignments
                .filter(ua => !assignedSelf || ua.user_id === managerId)
                .map(ua => ({
                    id: ua.id,
                    user_id: ua.user_id,
                    user: ua.user ? {
                        id: ua.user.id,
                        name: ua.user.name,
                        email: ua.user.email,
                        divisions: ua.user.Divisions ? ua.user.Divisions.map(d => ({
                            id: d.id,
                            title: d.title
                        })) : []
                    } : null,
                    documents: ua.documents
                })) : [],
            managers: mergedManagers
        };
    };

// A Creative Manager / Lead sees the alert only for changes waiting for their review
const maskManagerAlerts = (issues, isManager) => {
    if (!isManager) return issues;
    issues.forEach(issue => {
        if (!(issue.notification_alert == 1 && issue.review === 'pending' && issue.review_stage === 'manager_review')) {
            issue.notification_alert = 0;
        }
    });
    return issues;
};
const managerAlertWhere = isManager => (isManager
    ? { notification_alert: 1, review: 'pending', review_stage: 'manager_review' }
    : { notification_alert: 1 });

const getIssueAssignments = async (req, res) => {
    try {

        const manager_id = req.user.id;
        // Creative Manager (2) or Creative Lead (3, same rights as the manager)
        const isManager = !!(req.user.jobRole && [2, 3].includes(Number(req.user.jobRole.id)));
        const { status, review_stage, review, intimate_team, sort, assigned_to } = req.query;


        // Define valid enum values
        const validStatuses = ['m_pending', 'u_pending', 'm_accepted', 'u_accepted', 'in_progress', 'completed', 'rejected', 'on_hold', 'cancelled', 'overdue'];
        const validReviewStages = ['not_started', 'manager_review', 'pm_review', 'change_requested', 'final_approved'];
        const validReviews = ['pending', 'approved', 'change_request'];

        // Build where condition
        let where = {};
        let userSearchTaskIds = null; // Store user search task IDs separately
        let wrProjectNameBrandTaskIds = null; // Store task IDs for project_name/brand searches

        // Apply search - handle fields from related tables
        if (req.search && req.search.term && req.search.fields && req.search.fields.length > 0) {
            const searchFields = req.search.fields;
            const searchTerm = req.search.term;

            // Categorize search fields by which table they belong to
            const directFields = []; // On IssueAssignments
            const wrFields = []; // On WorkRequests (via task)
            const userNameFields = []; // On User (via WorkRequest)

            searchFields.forEach(field => {
                if (field === 'user_name' || field === 'username') {
                    userNameFields.push(field);
                } else if (field === 'project_name' || field === 'brand') {
                    wrFields.push(field);
                } else if (pickModelFields(IssueAssignments, [field]).length > 0) {
                    directFields.push(field);
                }
            });

            // Build OR condition array
            const orConditions = [];

            // Add direct field conditions (on IssueAssignments)
            if (directFields.length > 0) {
                directFields.forEach(field => {
                    orConditions.push({
                        [field]: { [Op.like]: `%${searchTerm}%` }
                    });
                });
            }

            // Handle WorkRequest fields (project_name, brand) - need to get task IDs from work requests matching these
            if (wrFields.length > 0) {
                // Build where for WorkRequests search
                const wrOrConditions = [];
                wrFields.forEach(field => {
                    wrOrConditions.push({
                        [field]: { [Op.like]: `%${searchTerm}%` }
                    });
                });

                // Find work requests matching the term on these fields
                const matchingWorkRequests = await WorkRequests.findAll({
                    where: {
                        [Op.or]: wrOrConditions
                    },
                    attributes: ['id']
                });

                if (matchingWorkRequests.length > 0) {
                    const wrIds = matchingWorkRequests.map(wr => wr.id);
                    // Get task IDs for these work requests
                    const tasksFromWr = await Tasks.findAll({
                        attributes: ['id'],
                        where: { work_request_id: { [Op.in]: wrIds } },
                        raw: true
                    });
                    const taskIdsFromWr = tasksFromWr.map(t => t.id);
                    if (taskIdsFromWr.length > 0) {
                        orConditions.push({ task_id: { [Op.in]: taskIdsFromWr } });
                        // Also store these for later intersection with division tasks
                        wrProjectNameBrandTaskIds = taskIdsFromWr;
                    }
                }
            }

            // Handle user_name search - get task IDs from work requests belonging to users with matching name
            if (userNameFields.length > 0) {
                const matchingUsers = await User.findAll({
                    where: {
                        name: { [Op.like]: `%${searchTerm}%` }
                    },
                    attributes: ['id']
                });

                if (matchingUsers.length > 0) {
                    const userIds = matchingUsers.map(u => u.id);
                    const taskIdsFromUserSearch = await Tasks.findAll({
                        attributes: ['id'],
                        include: [{
                            model: WorkRequests,
                            where: { user_id: { [Op.in]: userIds } },
                            attributes: []
                        }],
                        raw: true
                    });

                    const taskIds = taskIdsFromUserSearch.map(t => t.id);
                    if (taskIds.length > 0) {
                        orConditions.push({ task_id: { [Op.in]: taskIds } });
                        userSearchTaskIds = taskIds;
                    }
                }
            }

            // Apply the combined OR condition if we have any conditions
            if (orConditions.length > 0) {
                where[Op.or] = orConditions;
            }
        }

        // Apply intimate_team filter if provided (only accept 0 or 1)
        if (intimate_team !== undefined && intimate_team !== null && intimate_team !== '') {
            const intimateTeamValue = parseInt(intimate_team, 10);
            if (isNaN(intimateTeamValue) || (intimateTeamValue !== 0 && intimateTeamValue !== 1)) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid intimate_team value. Allowed values are 0 or 1'
                });
            }
            where.intimate_team = intimateTeamValue;
        }

        // Apply status filter if provided (supports comma-separated values)
        if (status) {
            const statusArray = status.split(',').map(s => s.trim());

            // Validate status values
            const invalidStatuses = statusArray.filter(s => !validStatuses.includes(s));

            if (invalidStatuses.length > 0) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid status values: ${invalidStatuses.join(', ')}. Valid values are: ${validStatuses.join(', ')}`
                });
            }

            const hasOverdue = statusArray.includes('overdue');
            const normalStatuses = statusArray.filter(s => s !== 'overdue');

            if (normalStatuses.length > 0) {
                if (normalStatuses.length > 1) {
                    where.status = { [Op.in]: normalStatuses };
                } else {
                    where.status = normalStatuses[0];
                }
            }

            if (hasOverdue) {
                where.deadline = { [Op.lt]: new Date() };
                where.status = { [Op.notIn]: ['completed', 'cancelled'] };
                where.review = { [Op.ne]: 'approved' };
                where.review_stage = { [Op.ne]: 'final_approved' };
                // Op.and so this does not overwrite the search conditions in where[Op.or]
                where[Op.and] = [
                    ...(where[Op.and] || []),
                    {
                        [Op.or]: [
                            { review: { [Op.ne]: 'change_request' } },
                            { review_stage: { [Op.ne]: 'pm_review' } }
                        ]
                    }
                ];
            }
        }

        // Apply review_stage filter if provided (supports comma-separated values)
        if (review_stage) {
            const reviewStageArray = review_stage.split(',').map(rs => rs.trim());

            // Validate review_stage values
            const invalidReviewStages = reviewStageArray.filter(rs => !validReviewStages.includes(rs));

            if (invalidReviewStages.length > 0) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid review_stage values: ${invalidReviewStages.join(', ')}. Valid values are: ${validReviewStages.join(', ')}`
                });
            }

            // If multiple review_stages, use OR condition
            if (reviewStageArray.length > 1) {
                where.review_stage = { [Op.in]: reviewStageArray };
            } else {
                // Single review_stage
                where.review_stage = reviewStageArray[0];
            }
        }

        // Apply review filter if provided (supports comma-separated values)
        if (review) {
            const reviewArray = review.split(',').map(r => r.trim());

            // Validate review values
            const invalidReviews = reviewArray.filter(r => !validReviews.includes(r));

            if (invalidReviews.length > 0) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid review values: ${invalidReviews.join(', ')}. Valid values are: ${validReviews.join(', ')}`
                });
            }

            // If multiple reviews, use OR condition
            if (reviewArray.length > 1) {
                where.review = { [Op.in]: reviewArray };
            } else {
                // Single review
                where.review = reviewArray[0];
            }
        }

        // Get manager's divisions
        const managerDivisions = await UserDivisions.findAll({
            where: { user_id: manager_id },
            attributes: ['division_id']
        });

        const managerDivisionIds = managerDivisions.map(md => md.division_id);

        if (managerDivisionIds.length === 0) {
            return res.json({
                success: true,
                data: [],
                message: 'No divisions assigned to this manager'
            });
        }

        let selfIssueAssignmentIds = [];
        if (assigned_to === 'self') {
            const selfAssignments = await IssueUserAssignments.findAll({
                where: { user_id: manager_id },
                attributes: ['issue_assignment_id']
            });

            selfIssueAssignmentIds = selfAssignments.map(sa => sa.issue_assignment_id);

            if (selfIssueAssignmentIds.length === 0) {
                return res.json({
                    success: true,
                    data: [],
                    message: 'No issues assigned to you'
                });
            }
        }

        // Access (R2): only changes on tasks this manager manages (request manager, the manager a
        // task was delegated to, the artist's manager). Before, every manager of the request type's
        // division saw them. Super admin sees every task.
        const managedTasksSql = managedTaskIdsSubquery(req.user);
        const managedTasks = await sequelize.query(
            managedTasksSql ? `SELECT mt.id FROM ${managedTasksSql} AS mt` : 'SELECT t.id FROM tasks t',
            { type: sequelize.QueryTypes.SELECT }
        );
        const taskIds = managedTasks.map(t => t.id);

        if (taskIds.length === 0) {
            return res.json({
                success: true,
                data: [],
                message: 'No tasks found for you'
            });
        }

        // Get issue assignments with filters from manager's work requests
        // Only show issues where current manager is assigned to the task's work request
        // 🔒 Security: Only manager of the task's work request can view these issues

        const issueWhere = {
            ...where,
            task_id: { [Op.in]: taskIds },
            is_deleted: 0,
            ...(assigned_to === 'self' && selfIssueAssignmentIds.length > 0 ? { id: { [Op.in]: selfIssueAssignmentIds } } : {})
        };

        // Pagination (limit=-1 returns everything, as before). The total and the
        // notification count are computed over all matching issues, not just this page.
        const { page, limit, offset } = req.pagination;
        const sortDirection = String(sort || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
        const notificationWhere = managerAlertWhere(isManager);
        const [total, totalNotificationAlert] = await Promise.all([
            IssueAssignments.count({ where: issueWhere }),
            IssueAssignments.count({ where: { [Op.and]: [issueWhere, notificationWhere] } })
        ]);

        const issueAssignments = await IssueAssignments.findAll({
            where: issueWhere,
            ...(limit !== -1 ? { limit, offset } : {}),
            include: issueAssignmentListIncludes(assigned_to === 'self'),
            // id as a tie-breaker keeps pages stable
            order: [['notification_alert', 'DESC'], ['created_at', sortDirection], ['id', sortDirection]]
        });

        // Format the response
        const divisionLeads = await loadDivisionLeads(issueAssignments);
        const formattedData = issueAssignments.map(issue => formatIssueAssignment(issue, { assignedSelf: assigned_to === 'self', managerId: manager_id, divisionLeads }));

        maskManagerAlerts(formattedData, isManager);

        res.json({
            success: true,
            data: formattedData,
            notification_alert_count: totalNotificationAlert,
            pagination: {
                page,
                limit,
                total,
                total_pages: limit === -1 ? 1 : Math.ceil(total / limit)
            },
            message: 'Issue assignments retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching issue assignments:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to fetch issue assignments'
        });
    }
};

// Assign issue assignment to a user
const assignIssueToUser = async (req, res) => {
    
    try {
        const manager_id = req.user.id;
        const issue_assignment_id = parseId(req.body.issue_assignment_id);
        const user_id = parseId(req.body.user_id);

        if (!issue_assignment_id || !user_id) {
            return res.status(400).json({ success: false, error: 'issue_assignment_id and user_id are required and must be valid IDs' });
        }

        const hasDeadlineField = Object.prototype.hasOwnProperty.call(req.body, 'deadline');
        let deadline = null;
        if (req.body.deadline) {
            deadline = parseDateOnly(req.body.deadline);
            if (!deadline) {
                return res.status(400).json({ success: false, error: 'Invalid deadline. Use YYYY-MM-DD format.' });
            }
        }

        // Check if issue_assignment exists with issue_type_links for issue details
        const issueAssignment = await IssueAssignments.findByPk(issue_assignment_id, {
            include: [
                { model: Tasks, as: 'task', attributes: ['id', 'task_name', 'work_request_id', 'request_type_id'] },
                { model: User, as: 'requester', attributes: ['id', 'name', 'email'] },
                {
                    model: IssueAssignmentTypes,
                    as: 'issueTypeLinks',
                    include: [
                        {
                            model: IssueRegister,
                            as: 'issueRegister',
                            attributes: ['id', 'change_issue_type', 'description', 'quantification']
                        }
                    ]
                }
            ]
        });

        if (!issueAssignment || issueAssignment.is_deleted) {
            return res.status(404).json({ success: false, error: 'Issue assignment not found' });
        }

        // Same scoping as acceptIssueRequest (R2): a task manager of the change's task
        if (!issueAssignment.task || !(await canActOnTask(req.user, issueAssignment.task.id))) {
            return res.status(403).json({ success: false, error: 'You are not authorized to assign this issue' });
        }

        if (['completed', 'cancelled', 'rejected'].includes(issueAssignment.status)) {
            return res.status(400).json({ success: false, error: `Issue cannot be assigned from status '${issueAssignment.status}'` });
        }

        // Check if user exists
        const assignedUser = await User.findByPk(user_id, {
            attributes: ['id', 'name', 'email', 'job_role_id', 'account_status']
        });

        if (!assignedUser) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        if (assignedUser.account_status !== 'active') {
            return res.status(400).json({ success: false, error: 'User account is not active' });
        }

        // A change is done by a creative user (Creative Manager / Lead / User), never by the PMT /
        // requester side: the PMT raised it. (A PMT attachment is stored under an
        // issue_user_assignments row of the PMT, which made the PMT pass the "worked on" check below.)
        if (![2, 3, 4].includes(Number(assignedUser.job_role_id))
            || Number(assignedUser.id) === Number(issueAssignment.requested_by_user_id)) {
            return res.status(403).json({ success: false, error: 'A change can be assigned only to an artist of your team, not to the PMT / requester' });
        }

        // Assignee (R2): an artist of the manager's own team, or someone who already worked on this
        // task (its assignee or the assignee of one of its changes, e.g. the same artist again;
        // rows of the change's own requester, i.e. PMT attachments, do not count)
        if (!isSuperAdmin(req.user) && assignedUser.id !== manager_id && !(await sharesDivision(manager_id, assignedUser.id))) {
            const [workedOnTask] = await sequelize.query(
                `SELECT 1 AS ok FROM task_assignments WHERE task_id = :taskId AND user_id = :userId
                 UNION SELECT 1 FROM issue_assignments ia JOIN issue_user_assignments iu ON iu.issue_assignment_id = ia.id
                 WHERE ia.task_id = :taskId AND iu.user_id = :userId
                   AND iu.user_id <> COALESCE(ia.requested_by_user_id, 0) LIMIT 1`,
                { replacements: { taskId: issueAssignment.task.id, userId: assignedUser.id }, type: sequelize.QueryTypes.SELECT }
            );
            if (!workedOnTask) {
                return res.status(403).json({ success: false, error: 'You can assign this change only to an artist of your own team or to an artist who worked on this task' });
            }
        }

        // The artist's row of this change: any row that is not the requester's. The requester (PMT)
        // row holds the PMT's attachment and stays theirs; before, it was handed to the artist, so
        // the PMT file became the artist's "output" and was shared back to the client (B-09).
        // Reassigning updates the artist's row; the first assignment creates it.
        let issueUserAssignment;
        const existingAssignmentForIssue = await IssueUserAssignments.findOne({
            where: {
                issue_assignment_id,
                ...(issueAssignment.requested_by_user_id ? { user_id: { [Op.ne]: issueAssignment.requested_by_user_id } } : {})
            },
            order: [['id', 'ASC']]
        });

        const isSameUser = Boolean(
            existingAssignmentForIssue && Number(existingAssignmentForIssue.user_id) === Number(user_id)
        );

        if (existingAssignmentForIssue) {
            if (!isSameUser) {
                await existingAssignmentForIssue.update({ user_id });
            }
            issueUserAssignment = existingAssignmentForIssue;
        } else {
            issueUserAssignment = await IssueUserAssignments.create({
                issue_assignment_id,
                user_id
            });
        }

        const nextDeadline = hasDeadlineField
            ? deadline
            : (isSameUser ? issueAssignment.deadline : null);

        const selfAssignedLead = Number(assignedUser.job_role_id) === 3 && user_id === Number(manager_id);
        const acceptSelfAssignment = selfAssignedLead && (!isSameUser
            || ['m_accepted', 'u_pending'].includes(issueAssignment.status));
        const acceptance = acceptSelfAssignment ? {
            status: 'u_accepted',
            intimate_team: 1,
            start_date: todayDateOnly(),
            end_date: null,
            notification_alert: 0
        } : {};

        // If the same user is already assigned (e.g. manager only updated the deadline after
        // the artist accepted), keep their current status/progress and only update the fields;
        // A pending self-assignment can also be accepted here when retried.
        if (isSameUser) {
            const status = acceptance.status ?? issueAssignment.status;
            await IssueAssignments.update(
                { deadline: nextDeadline, ...acceptance },
                { where: { id: issue_assignment_id } }
            );

            await recordIssueHistory({
                req,
                issueAssignmentId: issue_assignment_id,
                taskId: issueAssignment.task?.id,
                workRequestId: issueAssignment.task?.work_request_id,
                action: acceptSelfAssignment ? 'accepted' : 'updated',
                previousData: { deadline: issueAssignment.deadline },
                nextData: { deadline: nextDeadline, ...acceptance },
                previousStatus: issueAssignment.status,
                newStatus: status,
                comments: acceptSelfAssignment ? 'Self-assigned issue accepted by Creative Lead' : 'Issue deadline/details updated by manager',
                relatedUserId: manager_id,
                assignedToUserId: user_id,
                assignedToUserName: assignedUser.name
            });

            return res.json({
                success: true,
                data: {
                    id: issueUserAssignment.id,
                    issue_assignment_id: issueUserAssignment.issue_assignment_id,
                    user_id: issueUserAssignment.user_id,
                    deadline: nextDeadline,
                    status,
                    user: {
                        id: assignedUser.id,
                        name: assignedUser.name,
                        email: assignedUser.email
                    },
                    email_sent: false
                },
                message: 'Issue updated successfully'
            });
        }

        // A different artist receives a pending assignment and sets their own start date.
        const newAssignUpdate = {
            status: 'u_pending',
            intimate_team: 1,
            deadline: nextDeadline,
            notification_alert: 1,
            ...acceptance
        };
        if (!acceptSelfAssignment && existingAssignmentForIssue && ['u_accepted', 'in_progress'].includes(issueAssignment.status)) {
            newAssignUpdate.start_date = null;
            newAssignUpdate.end_date = null;
        }

        await IssueAssignments.update(
            newAssignUpdate,
            { where: { id: issue_assignment_id } }
        );

        await recordIssueHistory({
            req,
            issueAssignmentId: issue_assignment_id,
            taskId: issueAssignment.task?.id,
            workRequestId: issueAssignment.task?.work_request_id,
            action: 'assigned',
            previousStatus: issueAssignment.status,
            newStatus: newAssignUpdate.status,
            comments: acceptSelfAssignment ? 'Issue self-assigned and accepted by Creative Lead' : 'Issue assigned to user by manager',
            relatedUserId: manager_id,
            assignedToUserId: user_id,
            assignedToUserName: assignedUser.name
        });

        // Get work request details for email
        let workRequest = null;
        let requestType = null;
        if (issueAssignment.task && issueAssignment.task.work_request_id) {
            workRequest = await WorkRequests.findByPk(issueAssignment.task.work_request_id, {
                attributes: ['id', 'project_name', 'brand', 'priority', 'requested_at'],
                include: [
                    { model: User, as: 'users', attributes: ['id', 'name', 'email'] },
                    { model: RequestType, attributes: ['id', 'request_type'] }
                ]
            });
            requestType = workRequest ? workRequest.RequestType : null;
        }

        // Get manager details for email
        const manager = await User.findByPk(manager_id, {
            attributes: ['id', 'name', 'email']
        });

        // Format issue registers from issue_type_links
        const issueRegisters = issueAssignment.issueTypeLinks ?
            issueAssignment.issueTypeLinks.map(link => ({
                change_issue_type: link.issueRegister?.change_issue_type || 'N/A',
                description: link.issueRegister?.description || 'No description',
                quantification: link.issueRegister?.quantification || null
            })) : [];

        // Format assigned users for email
        const assignedUsersList = [{
            name: assignedUser.name,
            email: assignedUser.email
        }];

        // Send email to the assigned user
        const html = renderTemplate('issueAssignmentNotification', {
            manager_name: manager ? manager.name : 'Manager',
            task_id: issueAssignment.task ? issueAssignment.task.id : 'N/A',
            task_name: issueAssignment.task ? issueAssignment.task.task_name : 'N/A',
            issue_id: issueAssignment.id,
            issue_version: issueAssignment.version,
            issue_description: issueAssignment.description,
            task_type: 'Issue Assignment',
            project_name: workRequest ? workRequest.project_name : 'N/A',
            brand: workRequest ? workRequest.brand : 'N/A',
            priority: workRequest ? workRequest.priority : 'N/A',
            request_type: requestType ? requestType.request_type : 'N/A',
            created_at: workRequest ? new Date(workRequest.requested_at).toLocaleDateString('en-IN', {
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            }) : new Date().toLocaleDateString('en-IN', {
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            }),
            issue_registers: issueRegisters,
            assigned_users: assignedUsersList,
            assigned_by: manager ? manager.name : 'Manager',
            assigned_at: new Date().toLocaleDateString('en-IN', {
                year: 'numeric',
                month: 'long',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            }),
            frontend_url: process.env.FRONTEND_URL
        });

        const mailOptions = {
            to: assignedUser.email,
            subject: `Issue Assignment - ${issueAssignment.task ? issueAssignment.task.task_name : 'Task'} - ${issueAssignment.version}`,
            html
        };

        await sendMail(mailOptions);

        res.json({
            success: true,
            data: {
                id: issueUserAssignment.id,
                issue_assignment_id: issueUserAssignment.issue_assignment_id,
                user_id: issueUserAssignment.user_id,
                status: newAssignUpdate.status,
                user: {
                    id: assignedUser.id,
                    name: assignedUser.name,
                    email: assignedUser.email
                },
                email_sent: true
            },
            message: 'Issue assigned to user successfully and email sent'
        });
    } catch (error) {
        console.error('Error assigning issue to user:', error);
        res.status(500).json({
            success: false,
            error: error.message,
            message: 'Failed to assign issue to user'
        });
    }
};

// Complete all tasks and issues for a work request
const completeAllTasksAndIssues = async (req, res) => {
    try {
        const { work_request_id } = req.body;

        const manager_id = req.user.id;

        if (!work_request_id) {
            return res.status(400).json({
                success: false,
                error: 'work_request_id is required'
            });
        }

        const workRequestId = parseInt(work_request_id, 10);
        if (isNaN(workRequestId)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid work_request_id'
            });
        }

        // Check if work request exists
        const workRequest = await WorkRequests.findByPk(workRequestId);
        if (!workRequest || workRequest.is_deleted) {
            return res.status(404).json({
                success: false,
                error: 'Work request not found'
            });
        }

        // Only the project's manager marks it complete (owner, 2026-12-01): a Creative Manager / Lead
        // of the request (work_request_managers) or the Super Admin. The PMT / requester never does
        // (before, the creator was allowed too).
        const managerAssignment = await WorkRequestManagers.findOne({
            where: {
                work_request_id: workRequestId,
                manager_id: manager_id
            }
        });

        if (!isSuperAdmin(req.user) && !managerAssignment) {
            return res.status(403).json({
                success: false,
                error: 'Only the project\'s manager can mark it as complete'
            });
        }

        if (['completed', 'cancelled', 'rejected'].includes(workRequest.status)) {
            return res.status(400).json({
                success: false,
                error: `The project is already ${workRequest.status}`
            });
        }

        // Live items only: deleted, cancelled and rejected tasks / changes stay as they are (before,
        // they were turned into "completed" too).
        const CLOSED = ['cancelled', 'rejected'];
        const tasks = (await Tasks.findAll({
            where: { work_request_id: workRequestId, is_deleted: 0 }
        })).filter(t => !CLOSED.includes(t.status));

        if (tasks.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'No tasks found for this work request'
            });
        }

        const taskIds = tasks.map(task => task.id);
        const issueAssignments = (await IssueAssignments.findAll({
            where: { task_id: taskIds, is_deleted: 0 }
        })).filter(ia => !CLOSED.includes(ia.status));

        // Owner's rule (2026-12-01): the project is completed only when EVERY live task and change
        // (both tables) has pages (task_count >= 1), a start date and an end date, the end date is
        // not before the start date, and neither date is in the future. Nothing is filled in
        // automatically any more (before, missing / wrong dates silently became today): the request
        // is refused, nothing is written, and the problems are listed and logged.
        const today = todayDateOnly();
        const dateOf = (value) => (value ? parseDateOnly(String(value).slice(0, 10)) : null);
        const problemsOf = (item, label) => {
            const problems = [];
            if (!parsePageCount(item.task_count)) problems.push('pages missing (must be at least 1)');
            const start = dateOf(item.start_date);
            const end = dateOf(item.end_date);
            if (!start) problems.push('start date missing');
            if (!end) problems.push('end date missing');
            if (start && start > today) problems.push(`start date ${start} is in the future`);
            if (end && end > today) problems.push(`end date ${end} is in the future`);
            if (start && end && end < start) problems.push(`end date ${end} is before start date ${start}`);
            return problems.map(p => `${label}: ${p}`);
        };
        const problems = [
            ...tasks.flatMap(t => problemsOf(t, `task "${t.task_name}" (#${t.id})`)),
            ...issueAssignments.flatMap(ia => problemsOf(ia, `change #${ia.id}${ia.version ? ' ' + ia.version : ''} (task #${ia.task_id})`))
        ];
        if (problems.length) {
            // the refused attempt is logged too, with who tried it
            await recordWorkRequestHistory({
                req,
                workRequestId,
                action: 'complete_refused',
                previousStatus: workRequest.status,
                newStatus: workRequest.status,
                changes: { problems },
                comments: `Mark as complete refused for ${req.user.name || 'user #' + manager_id}: ${problems.length} problem(s)`,
                relatedUserId: workRequest.user_id,
                relatedManagerId: manager_id
            });
            return res.status(400).json({
                success: false,
                error: `The project cannot be completed yet: ${problems.slice(0, 10).join('; ')}${problems.length > 10 ? `; and ${problems.length - 10} more` : ''}`,
                problems
            });
        }

        // every item is valid: its own dates are kept as they are
        const datesFor = (item) => ({ start_date: dateOf(item.start_date), end_date: dateOf(item.end_date) });
        const COMPLETED = { status: 'completed', review: 'approved', review_stage: 'final_approved' };
        // response counts keep their old shape ([affected rows]; 0 when there are no changes)
        const tasksUpdateResult = [tasks.length];
        const issuesUpdateResult = issueAssignments.length ? [issueAssignments.length] : 0;
        const workRequestUpdateResult = [1];

        await sequelize.transaction(async (transaction) => {
            for (const task of tasks) {
                await Tasks.update(Object.assign({}, COMPLETED, datesFor(task)), { where: { id: task.id }, transaction });
            }
            for (const ia of issueAssignments) {
                await IssueAssignments.update(Object.assign({}, COMPLETED, datesFor(ia)), { where: { id: ia.id }, transaction });
            }
            await WorkRequests.update({ status: 'completed' }, { where: { id: workRequestId }, transaction });

            // History: who did it (actor name / id from the token) and every value before -> after
            const byName = req.user.name || `user #${manager_id}`;
            const snapshot = (item) => ({ status: item.status, review: item.review, review_stage: item.review_stage, start_date: dateOf(item.start_date), end_date: dateOf(item.end_date), task_count: item.task_count });
            await recordWorkRequestHistory({
                req,
                workRequestId: workRequestId,
                action: 'completed',
                previousStatus: workRequest.status,
                newStatus: 'completed',
                previousData: workRequest,
                nextData: { status: 'completed' },
                changes: {
                    status: { before: workRequest.status, after: 'completed' },
                    completed_by: { id: manager_id, name: byName },
                    tasks_completed: tasks.length,
                    changes_completed: issueAssignments.length
                },
                comments: `Project marked as complete by ${byName}: ${tasks.length} task(s) and ${issueAssignments.length} change(s)`,
                relatedUserId: workRequest.user_id,
                relatedManagerId: manager_id,
                transaction
            });

            for (const task of tasks) {
                await recordTaskHistory({
                    req,
                    taskId: task.id,
                    workRequestId: workRequestId,
                    action: 'completed',
                    previousData: snapshot(task),
                    nextData: Object.assign({}, COMPLETED, datesFor(task), { task_count: task.task_count }),
                    previousStatus: task.status,
                    newStatus: 'completed',
                    previousReview: task.review,
                    newReview: COMPLETED.review,
                    previousReviewStage: task.review_stage,
                    newReviewStage: COMPLETED.review_stage,
                    comments: `Task completed with the project by ${byName}`,
                    relatedManagerId: manager_id,
                    transaction
                });
            }

            for (const issueAssignment of issueAssignments) {
                await recordIssueHistory({
                    req,
                    issueAssignmentId: issueAssignment.id,
                    taskId: issueAssignment.task_id,
                    workRequestId: workRequestId,
                    action: 'completed',
                    previousData: snapshot(issueAssignment),
                    nextData: Object.assign({}, COMPLETED, datesFor(issueAssignment), { task_count: issueAssignment.task_count }),
                    previousStatus: issueAssignment.status,
                    newStatus: 'completed',
                    previousReview: issueAssignment.review,
                    newReview: COMPLETED.review,
                    previousReviewStage: issueAssignment.review_stage,
                    newReviewStage: COMPLETED.review_stage,
                    comments: `Change completed with the project by ${byName}`,
                    relatedManagerId: manager_id,
                    transaction
                });
            }
        });

        // Get user details who created the work request
        const requestCreator = await User.findByPk(workRequest.user_id, {
            attributes: ['id', 'name', 'email']
        });

        // Get manager details who completed the tasks
        const manager = await User.findByPk(manager_id, {
            attributes: ['id', 'name', 'email']
        });

        // Get request type for the work request
        const requestType = await RequestType.findByPk(workRequest.request_type_id, {
            attributes: ['request_type']
        });

        // Send email notification to the user who created the work request
        if (requestCreator && requestCreator.email) {
            try {
                const html = renderTemplate('workRequestCompletionNotification', {
                    project_name: workRequest.project_name || 'N/A',
                    brand: workRequest.brand || 'N/A',
                    request_type: requestType ? requestType.request_type : 'N/A',
                    priority: workRequest.priority || 'N/A',
                    request_id: workRequest.id,
                    completed_at: new Date().toLocaleDateString('en-IN', {
                        year: 'numeric',
                        month: 'long',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit'
                    }),
                    description: `All ${tasks.length} task(s) and ${issueAssignments.length} issue(s) have been completed successfully.`,
                    completed_by: manager ? manager.name : 'Manager',
                    task_count: tasks.length,
                    issue_count: issueAssignments.length,
                    frontend_url: process.env.FRONTEND_URL
                });

                const mailOptions = {
                    to: requestCreator.email,
                    cc: manager && manager.email ? [manager.email] : [],
                    subject: `Project Completed - Work Request #${workRequest.id} - ${workRequest.project_name}`,
                    html
                };

                await sendMail(mailOptions);
            } catch (emailError) {
                console.error('Error sending completion email:', emailError);
                // Don't fail the request if email fails, just log the error
            }
        }

        return res.status(200).json({
            success: true,
            message: 'All tasks and issues completed successfully',
            data: {
                tasks_updated: tasksUpdateResult[0],
                issues_updated: issuesUpdateResult[0],
                work_request_updated: workRequestUpdateResult[0]
            }
        });
    } catch (error) {
        console.error('Error completing all tasks and issues:', error);
        return res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
};

const getTaskHistory = async (req, res) => {
    try {
        const taskId = parseInt(req.params.taskId, 10);
        if (isNaN(taskId)) {
            return res.status(400).json({ success: false, error: 'Invalid task ID' });
        }

        if (!(await canViewWorkRequest(req.user, await workRequestIdForTask(taskId)))) {
            return res.status(403).json({ success: false, error: 'You do not have access to this task' });
        }

        const limit = parseInt(req.query.limit, 10) || 200;
        const offset = parseInt(req.query.offset, 10) || 0;
        const history = await getTaskHistoryRecords(taskId, { limit, offset });

        res.json({
            success: true,
            data: history,
            message: 'Task history retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching task history:', error);
        res.status(500).json({ success: false, error: error.message, message: 'Failed to fetch task history' });
    }
};

const getIssueHistory = async (req, res) => {
    try {
        const issueAssignmentId = parseInt(req.params.issueAssignmentId, 10);
        if (isNaN(issueAssignmentId)) {
            return res.status(400).json({ success: false, error: 'Invalid issue assignment ID' });
        }

        if (!(await canViewWorkRequest(req.user, await workRequestIdForIssue(issueAssignmentId)))) {
            return res.status(403).json({ success: false, error: 'You do not have access to this issue' });
        }

        const limit = parseInt(req.query.limit, 10) || 200;
        const offset = parseInt(req.query.offset, 10) || 0;
        const history = await getIssueHistoryRecords(issueAssignmentId, { limit, offset });

        res.json({
            success: true,
            data: history,
            message: 'Issue history retrieved successfully'
        });
    } catch (error) {
        console.error('Error fetching issue history:', error);
        res.status(500).json({ success: false, error: error.message, message: 'Failed to fetch issue history' });
    }
};

module.exports = {
    getAssignedWorkRequests,
    getAssignedWorkRequestById,
    acceptWorkRequest,
    acceptIssueRequest,
    cancelIssueRequest,
    deferWorkRequest,
    updateWorkRequestProject,
    deleteWorkRequest,
    cancelWorkRequest,
    getCancelPreview,
    deleteTask,
    getMyTasks,
    getAssignableUsers,
    getTaskTypesByWorkRequest,
    createTask,
    getTasksByWorkRequestId,
    getTaskAnalytics,
    getMyTeam,
    getAssignedRequestsWithStatus,
    getUserTask,
    getUserIssues,
    updateTask,
    reviewTaskDocument,
    reviewIssueDocument,
    reviewTask,
    shareForClientReview,
    assignIssueToUser,
    getIssueAssignments,
    completeAllTasksAndIssues,
    getTaskHistory,
    getIssueHistory
};
