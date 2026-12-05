import { DataTypes } from 'sequelize';
import sequelize from '../../config/db.js';

/**
 * Money given to a vendor (Vendor History). One entry = Cash + Online (with bank account) + Kupan.
 * Vendor balance = Purchase Bills − (Cash + Online + Kupan); counted on paymentDate.
 */
const VendorPayment = sequelize.define(
    'VendorPayment',
    {
        id: {
            type: DataTypes.UUID,
            defaultValue: DataTypes.UUIDV4,
            primaryKey: true,
        },
        vendorId: {
            type: DataTypes.UUID,
            allowNull: false,
        },
        paymentDate: {
            type: DataTypes.DATE,
            allowNull: false,
        },
        // Optional: the purchase bill this money is paid against (shown in the ledger; balance stays by date)
        purchaseBillId: {
            type: DataTypes.UUID,
            allowNull: true,
        },
        cash: {
            type: DataTypes.DECIMAL(14, 2),
            allowNull: false,
            defaultValue: 0,
        },
        online: {
            type: DataTypes.DECIMAL(14, 2),
            allowNull: false,
            defaultValue: 0,
        },
        bankSettingId: {
            type: DataTypes.UUID,
            allowNull: true,
        },
        // Bank name at the time of entry (stays readable if the account is renamed / removed)
        bankName: {
            type: DataTypes.STRING,
            allowNull: true,
        },
        kupan: {
            type: DataTypes.DECIMAL(14, 2),
            allowNull: false,
            defaultValue: 0,
        },
        // cash + online + kupan
        amount: {
            type: DataTypes.DECIMAL(14, 2),
            allowNull: false,
            defaultValue: 0,
        },
        note: {
            type: DataTypes.TEXT,
            allowNull: true,
        },
        createdById: {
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
        tableName: 'vendor_payments',
        paranoid: true,
        indexes: [{ fields: ['vendorId'] }, { fields: ['paymentDate'] }],
    }
);

export default VendorPayment;
