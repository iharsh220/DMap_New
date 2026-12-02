const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/databaseConfig');

const required = type => ({ type, allowNull: false });
const reference = (model, allowNull = false) => ({
    type: DataTypes.INTEGER,
    allowNull,
    references: { model, key: 'id' },
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE'
});
const statuses = ['Completed', 'Upcoming', 'Ongoing'];
const WorkReport = sequelize.define('WorkReport', {
    user_id: reference('users'),
    // NULL = the Super Admin's "Operational" vertical (no division; vertical text 'Operational')
    division_id: reference('division', true),
    vertical: required(DataTypes.STRING(100)),
    employee_name: required(DataTypes.STRING(100)),
    work_name: required(DataTypes.TEXT),
    work_type: required(DataTypes.STRING(100)),
    // NULL for work type 'Operational' (task_type holds one of OPERATIONAL_TASK_TYPES)
    task_type_id: reference('task_type', true),
    task_type: required(DataTypes.STRING(100)),
    start_date: required(DataTypes.DATEONLY),
    end_date: required(DataTypes.DATEONLY),
    no_of_work: required(DataTypes.INTEGER),
    status: required(DataTypes.ENUM(...statuses)),
    remark: required(DataTypes.TEXT)
}, {
    tableName: 'work_reports',
    createdAt: 'created_at',
    updatedAt: 'updated_at'
});

module.exports = { WorkReport, statuses };
