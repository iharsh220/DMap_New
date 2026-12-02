const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/databaseConfig');

// Audit log of work report entries (migrations/create_work_report_history.sql): one row per
// add / edit / delete, with whose entry it is, who did it and the data before / after.
const WorkReportHistory = sequelize.define('WorkReportHistory', {
    // the entry id, kept after the entry is deleted
    report_id: { type: DataTypes.INTEGER, allowNull: false },
    // link to work_reports.id (FK ON DELETE SET NULL); NULL on the 'deleted' row and once the entry is gone
    work_report_id: { type: DataTypes.INTEGER, allowNull: true },
    action: { type: DataTypes.ENUM('created', 'updated', 'deleted'), allowNull: false },
    entry_user_id: { type: DataTypes.INTEGER, allowNull: false },
    entry_employee_name: { type: DataTypes.STRING(100), allowNull: true },
    actor_user_id: { type: DataTypes.INTEGER, allowNull: false },
    actor_name: { type: DataTypes.STRING(255), allowNull: true },
    actor_email: { type: DataTypes.STRING(255), allowNull: true },
    actor_role_id: { type: DataTypes.INTEGER, allowNull: true },
    actor_role: { type: DataTypes.STRING(100), allowNull: true },
    on_behalf: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    previous_data: { type: DataTypes.JSON, allowNull: true },
    changes: { type: DataTypes.JSON, allowNull: true },
    next_data: { type: DataTypes.JSON, allowNull: true },
    ip_address: { type: DataTypes.STRING(64), allowNull: true }
}, {
    tableName: 'work_report_history',
    createdAt: 'created_at',
    updatedAt: false
});

module.exports = { WorkReportHistory };
