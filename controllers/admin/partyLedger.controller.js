import { sendSuccessResponse, sendErrorResponse } from '../../utils/response.util.js';
import HTTP_STATUS from '../../constants/httpStatusCodes.js';
import logger from '../../logger/apiLogger.js';
import {
    getPartyLedger,
    syncPartyLedger,
    recordManualPartyEntry,
    recordLedgerReceipt,
    getPartyLedgerEditHistory,
    updatePartyLedgerTransaction,
    updatePartyOpeningBalance
} from '../../services/partyLedger.service.js';

/**
 * @desc    Get party ledger statement (Double-Entry Debit/Credit Passbook)
 * @route   GET /api/admin/party-ledger/:userId
 * @access  Private (Admin)
 */
export const getPartyLedgerHandler = async (req, res) => {
    try {
        const { userId } = req.params;
        if (!userId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'User ID is required');
        }

        const data = await getPartyLedger(userId, req.query);
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Party ledger statement retrieved successfully', data);
    } catch (error) {
        logger.error(`[getPartyLedgerHandler Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Force re-sync and recalculate party ledger from all orders & payments
 * @route   POST /api/admin/party-ledger/:userId/sync
 * @access  Private (Admin)
 */
export const syncPartyLedgerHandler = async (req, res) => {
    try {
        const { userId } = req.params;
        if (!userId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'User ID is required');
        }

        const data = await syncPartyLedger(userId, { forceRebuild: true });
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Party ledger synced successfully', data);
    } catch (error) {
        logger.error(`[syncPartyLedgerHandler Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Add manual Debit / Credit voucher to party ledger
 * @route   POST /api/admin/party-ledger/:userId/manual-entry
 * @access  Private (Admin)
 */
export const addManualPartyEntryHandler = async (req, res) => {
    try {
        const { userId } = req.params;
        const { entryType, amount, particulars, paymentMethod, note, date } = req.body;

        if (!userId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'User ID is required');
        }
        if (!entryType || !amount || parseFloat(amount) <= 0) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Entry type and valid amount are required');
        }

        const adminUser = req.admin || req.user;
        const createdById = adminUser?.id || null;
        const createdByName = adminUser?.name || 'Admin';

        const entry = await recordManualPartyEntry({
            userId,
            entryType,
            amount: parseFloat(amount),
            date: date ? new Date(date) : new Date(),
            particulars,
            paymentMethod: paymentMethod || 'CASH',
            note,
            createdById,
            createdByName
        });

        // Re-fetch updated statement
        const updatedData = await getPartyLedger(userId, {});
        return sendSuccessResponse(res, HTTP_STATUS.CREATED, 'Manual ledger entry recorded successfully', { entry, ledger: updatedData });
    } catch (error) {
        logger.error(`[addManualPartyEntryHandler Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Party Ledger "Add" entry for today (payment without a bill): Cash / Online / Kupan / Return, Sales 0
 * @route   POST /api/admin/party-ledger/:userId/receipt
 * @access  Private (Admin)
 */
export const addLedgerReceiptHandler = async (req, res) => {
    try {
        const { userId } = req.params;
        const { cash, bank, bankSettingId, kupan, returnVal, note } = req.body;
        const adminUser = req.admin || req.user;

        const result = await recordLedgerReceipt({
            userId,
            cash,
            bank,
            bankSettingId: bankSettingId || null,
            kupan,
            returnVal,
            note,
            createdById: adminUser?.id || null,
            createdByName: adminUser?.name || 'Admin'
        });

        return sendSuccessResponse(res, HTTP_STATUS.CREATED, 'એન્ટ્રી ઉમેરાઈ ગઈ. (Ledger entry added)', {
            entryId: result.log.id,
            closingBalance: result.closingBalance
        });
    } catch (error) {
        logger.error(`[addLedgerReceiptHandler Error]: ${error.message}`);
        return sendErrorResponse(res, error.statusCode || HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Get edit history for a specific transaction in party ledger
 * @route   GET /api/admin/party-ledger/:userId/history/:billNo
 * @access  Private (Admin)
 */
export const getPartyLedgerEditHistoryHandler = async (req, res) => {
    try {
        const { userId, billNo } = req.params;
        const history = await getPartyLedgerEditHistory(userId, billNo);
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Transaction edit history retrieved successfully', history);
    } catch (error) {
        logger.error(`[getPartyLedgerEditHistoryHandler Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Update party ledger transaction (Cash, Bank, Kupan, Return, Bank Receiver, Remarks)
 * @route   PUT /api/admin/party-ledger/:userId/transaction
 * @access  Private (Admin)
 */
export const updatePartyLedgerTransactionHandler = async (req, res) => {
    try {
        const { userId } = req.params;
        const { billNo, orderId, cash, bank, kupan, returnVal, bankReceiver, bankSettingId, returnNote, remarks } = req.body;

        if (!userId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'User ID is required');
        }

        const adminUser = req.admin || req.user;
        const result = await updatePartyLedgerTransaction({
            userId,
            billNo,
            orderId,
            cash: parseFloat(cash || 0),
            bank: parseFloat(bank || 0),
            kupan: parseFloat(kupan || 0),
            returnVal: parseFloat(returnVal || 0),
            bankReceiver,
            bankSettingId,
            returnNote,
            remarks,
            adminUser
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Transaction updated successfully', result);
    } catch (error) {
        logger.error(`[updatePartyLedgerTransactionHandler Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Update one-time party opening balance (DR / CR)
 * @route   PUT /api/admin/party-ledger/:userId/opening-balance
 * @access  Private (Admin)
 */
export const updatePartyOpeningBalanceHandler = async (req, res) => {
    try {
        const { userId } = req.params;
        const { amount, type } = req.body;

        if (!userId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'User ID is required');
        }

        const adminUser = req.admin || req.user;
        const result = await updatePartyOpeningBalance({
            userId,
            amount: parseFloat(amount || 0),
            type: String(type || 'CR').toUpperCase(),
            adminUser
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Party opening balance updated successfully', result);
    } catch (error) {
        logger.error(`[updatePartyOpeningBalanceHandler Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};
