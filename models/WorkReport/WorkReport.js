const { DataTypes } = require('sequelize');
const { sequelize } = require('../../config/databaseConfig');

const required = type => ({ type, allowNull: false });
const reference = model => ({
    ...required(DataTypes.INTEGER),
    references: { model, key: 'id' },
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE'
});
const statuses = ['Completed', 'Upcoming', 'Ongoing'];
const WorkReport = sequelize.define('WorkReport', {
    user_id: reference('users'),
    division_id: reference('division'),
    vertical: required(DataTypes.STRING(100)),
    employee_name: required(DataTypes.STRING(100)),
    work_name: required(DataTypes.TEXT),
    work_type: required(DataTypes.STRING(100)),
    task_type_id: reference('task_type'),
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
