import { DataTypes } from 'sequelize';
import sequelize from '../../config/db.js';

/**
 * Outlet galla (cash drawer) difference saved at "Verify All": cash counted in the galla vs cash written on
 * the verified bills. Short = EXPENSE (note says where the money went), over = EXTRA_INCOME.
 * The bills themselves are not changed. Counted on entryDate (latest bill's time) in Daily Order No. Hisab,
 * and in Net Profit (+ extra income, − expense).
 */
const OutletCashAdjustment = sequelize.define(
    'OutletCashAdjustment',
    {
        id: {
            type: DataTypes.UUID,
            defaultValue: DataTypes.UUIDV4,
            primaryKey: true,
        },
        type: {
            type: DataTypes.STRING, // 'EXPENSE' | 'EXTRA_INCOME'
            allowNull: false,
        },
        amount: {
            type: DataTypes.DECIMAL(12, 2),
            allowNull: false,
            defaultValue: 0,
        },
        note: {
            type: DataTypes.TEXT,
            allowNull: true,
        },
        // Day it belongs to: the latest verified bill's time
        entryDate: {
            type: DataTypes.DATE,
            allowNull: false,
        },
        cashOnBills: {
            type: DataTypes.DECIMAL(12, 2),
            allowNull: false,
            defaultValue: 0,
        },
        cashCounted: {
            type: DataTypes.DECIMAL(12, 2),
            allowNull: false,
            defaultValue: 0,
        },
        // Per field, what the bills say vs what was found: { expected: { cash, online, kupan, credit, returnVal }, actual: {...} }
        details: {
            type: DataTypes.JSONB,
            allowNull: true,
        },
        billCount: {
            type: DataTypes.INTEGER,
            allowNull: false,
            defaultValue: 0,
        },
        billIds: {
            type: DataTypes.JSONB,
            allowNull: true,
            defaultValue: [],
        },
        billNos: {
            type: DataTypes.JSONB,
            allowNull: true,
            defaultValue: [],
        },
        // Set only when every bill of the batch is from one godown
        godownId: {
            type: DataTypes.UUID,
            allowNull: true,
        },
        createdBy: {
            type: DataTypes.STRING,
            allowNull: true,
        },
    },
    {
        timestamps: true,
        tableName: 'outlet_cash_adjustments',
        indexes: [{ fields: ['entryDate'] }, { fields: ['type'] }],
    }
);

export default OutletCashAdjustment;
