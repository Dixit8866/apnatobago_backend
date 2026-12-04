import { Op } from 'sequelize';
import { Order, OrderItem, Product, ProductVariant, User, Volume, OrderAssignment, DeliveryBoy, BusinessProfile, OrderPayment, InventoryStock, SalesReturn, Notification, AppSettings, RouteCategory, BankSetting, Admin, Godown, Cart, ProductPricing, OutletOrder, OutletOrderItem, PartyBalanceLog, PartyLedger, CustomLevel } from '../../models/index.js';
import { sendSuccessResponse, sendErrorResponse } from '../../utils/response.util.js';
import HTTP_STATUS from '../../constants/httpStatusCodes.js';
import logger from '../../logger/apiLogger.js';
import sequelize from '../../config/db.js';
import { getPaginationOptions, formatPaginatedResponse } from '../../helpers/query.helper.js';
import { generateOrderInvoice, generateDeliveryLabel, generateDeliveryLabelHTML } from '../../utils/invoiceGenerator.js';
import { sendToDevice } from '../../services/notification.service.js';
import { roundTotal } from '../../utils/roundHelper.js';
import { logActivity } from '../../helpers/activityLog.helper.js';
import { restoreOrderStock, syncOrderLineStock } from '../../helpers/inventory.helper.js';
import { getIO } from '../../socket.js';
import { broadcastOrderStatusChanged, broadcastOrderDelivered, broadcastUserUpdated } from '../../services/socketEvent.service.js';
import { getCustomerCreditFinancials } from '../../services/financialSettlement.service.js';
import { getPartyLedger as getPartyLedgerFromService, syncPartyLedger, getLedgerBillReturns, getBalanceType, BALANCE_RESET_WRITEOFF } from '../../services/partyLedger.service.js';

const getStatusLabel = (status) => {
    switch (status) {
        case 'Pending': return 'Pending (બાકી)';
        case 'Packaging': return 'Packaging (પેકેજિંગ)';
        case 'Packed': return 'Packed (પેક થયેલ)';
        case 'Shipping': return 'Shipping (રવાના કરેલ)';
        case 'Delivered': return 'Delivered (આપેલ)';
        case 'Cancelled':
        case 'Admin Cancel':
        case 'User Cancel':
        case 'Delivery Boy Cancel':
            return 'Cancelled (રદ કરેલ)';
        default: return status;
    }
};
// Import Centralized Financial Settlement & Notice Service (Single Source of Truth)
import { adjustOrderResponse, calculateOrderFinancials, syncPartyDeliveryNotice, clearOrderDeliveryNotice, isSystemOrAuditNotice } from '../../services/financialSettlement.service.js';

const adjustOrderPayments = (order) => {
    return adjustOrderResponse(order);
};

export const extractManualDeliveryNotice = (raw) => {
    if (!raw || typeof raw !== 'string') return null;
    let s = raw.trim();
    if (!s) return null;
    if (isSystemOrAuditNotice(s)) return null;
    s = s.replace(/^\[Delivery Note\]:\s*/i, '').trim();
    return s && !isSystemOrAuditNotice(s) ? s : null;
};

// Automatic one-time cleanup to clear any system due cleared strings from deliveryNotice columns
(async () => {
    try {
        await sequelize.query(`
            UPDATE "Users" 
            SET "deliveryNotice" = NULL 
            WHERE "deliveryNotice" ILIKE '%Due Cleared%' 
               OR "deliveryNotice" ILIKE '%Adjustments:%' 
               OR "deliveryNotice" ILIKE '%Settled via%'
               OR "deliveryNotice" ILIKE '%Payment Verification%'
               OR "deliveryNotice" ILIKE '%Cash:%'
               OR "deliveryNotice" ILIKE '%Account Baki%'
               OR "deliveryNotice" ILIKE '%Verified & Settled%'
               OR "deliveryNotice" ILIKE '[%';
        `);
        await sequelize.query(`
            UPDATE "Orders" 
            SET "deliveryNotice" = NULL 
            WHERE "deliveryNotice" ILIKE '%Due Cleared%' 
               OR "deliveryNotice" ILIKE '%Adjustments:%' 
               OR "deliveryNotice" ILIKE '%Settled via%'
               OR "deliveryNotice" ILIKE '%Payment Verification%'
               OR "deliveryNotice" ILIKE '%Cash:%'
               OR "deliveryNotice" ILIKE '%Account Baki%'
               OR "deliveryNotice" ILIKE '%Verified & Settled%'
               OR "deliveryNotice" ILIKE '[%';
        `);
        await sequelize.query(`
            UPDATE "Orders" 
            SET "notes" = NULL 
            WHERE "notes" ILIKE '%[Due Cleared to ₹0 by Admin]%' 
               OR "notes" ILIKE '%[Due Cleared by Advance Jama Credit]%'
               OR "notes" ILIKE '%[Due Cleared by Admin Adjustment]%';
        `);

        // Clean up any phantom "Party balance cleared" payments created on active in-flight orders
        await sequelize.query(`
            DELETE FROM "OrderPayments"
            WHERE "id" IN (
                SELECT op."id"
                FROM "OrderPayments" op
                JOIN "Orders" o ON o."id" = op."orderId"
                WHERE LOWER(o."orderStatus") IN ('pending', 'packaging', 'packed', 'shipping', 'in transit', 'out for delivery')
                  AND (
                      op."notes" ILIKE '%Party balance cleared%'
                      OR op."notes" ILIKE '%Due cleared by Admin%'
                      OR op."notes" ILIKE '%Advance Jama Credit by Admin%'
                      OR op."notes" ILIKE '%Advance credit adjustment%'
                      OR op."notes" ILIKE '%Cleared past due via Advance Jama%'
                      OR op."notes" ILIKE '%Order settled in full via Admin adjustment%'
                      OR op."notes" ILIKE '%Adjusted Paid Portion%'
                  )
            );
        `);
        await sequelize.query(`
            UPDATE "Orders" o
            SET "paidAmount" = COALESCE((
                    SELECT SUM(op."amount")
                    FROM "OrderPayments" op
                    WHERE op."orderId" = o."id"
                      AND UPPER(op."paymentMethod") != 'CREDIT'
                ), 0),
                "dueAmount" = GREATEST(0, CAST(o."totalAmount" AS NUMERIC) - COALESCE((
                    SELECT SUM(op."amount")
                    FROM "OrderPayments" op
                    WHERE op."orderId" = o."id"
                      AND UPPER(op."paymentMethod") != 'CREDIT'
                ), 0)),
                "paymentStatus" = CASE 
                    WHEN COALESCE((
                        SELECT SUM(op."amount")
                        FROM "OrderPayments" op
                        WHERE op."orderId" = o."id"
                          AND UPPER(op."paymentMethod") != 'CREDIT'
                    ), 0) >= CAST(o."totalAmount" AS NUMERIC) THEN 'Paid'
                    WHEN COALESCE((
                        SELECT SUM(op."amount")
                        FROM "OrderPayments" op
                        WHERE op."orderId" = o."id"
                          AND UPPER(op."paymentMethod") != 'CREDIT'
                    ), 0) > 0 THEN 'Partial'
                    ELSE 'Pending'
                END
            WHERE LOWER(o."orderStatus") IN ('pending', 'packaging', 'packed', 'shipping', 'in transit', 'out for delivery')
              AND LOWER(o."orderStatus") NOT IN ('cancelled', 'admin cancel', 'user cancel', 'delivery boy cancel');
        `);
    } catch (e) {
        logger.debug(`[Notice Cleanup Non-fatal]: ${e.message}`);
    }
})();


/**
 * @desc    Generate Delivery Label PDF
 * @route   GET /api/admin/orders/:id/delivery-label
 * @access  Private (Admin)
 */
export const downloadDeliveryLabel = async (req, res) => {
    try {
        const { id } = req.params;
        const order = await Order.findByPk(id, {
            include: [
                { model: User, as: 'user' },
                {
                    model: OrderItem,
                    as: 'items',
                    include: [
                        { model: Product, as: 'product', attributes: ['id', 'name', 'thumbnail', 'boxNumber', 'mainCategoryId'] },
                        { model: ProductVariant, as: 'variant', attributes: ['id', 'volume'] }
                    ]
                },
                {
                    model: OrderAssignment,
                    as: 'assignment',
                    include: [{ model: DeliveryBoy, as: 'deliveryBoy' }]
                }
            ]
        });

        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        // Return HTML if requested
        if (req.query.format === 'html') {
            const html = generateDeliveryLabelHTML(order);
            res.setHeader('Content-Type', 'text/html');
            return res.send(html);
        }

        const pdfBuffer = await generateDeliveryLabel(order);

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename=Label-${order.orderId}.pdf`);
        return res.send(pdfBuffer);
    } catch (error) {
        logger.error(`[Admin Label Generation Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};


/**
 * ============================================================================
 * [TRACKING: ADMIN ORDERS LIST & PRINT / THERMAL INVOICE PAST DUE API]
 * ============================================================================
 * @route   GET /api/admin/orders
 * @access  Private (Admin)
 * @desc    Used for:
 *          1) Admin Online Order list & Order History table
 *          2) PRINT BUTTON (E-Invoice / Thermal Bill) past dues calculation
 *          3) WhatsApp Share past dues calculation
 *
 * NOTE FOR PRINT BUTTON (શા માટે ૧ ક્લિક પર ૩ વાર આ જ API કોલ થાય છે?):
 * Frontend માં "Print" બટન દબાવતા `handleInitiatePrint` ફંક્શન ચાલે છે.
 * તે બિલમાં પાછલી બાકી રકમ (Past Due) ગણવા માટે એકસાથે ૩ API કોલ કરે છે:
 *   Call 1: /api/admin/orders?limit=200&all=true&allGodowns=true&userId=...
 *   Call 2: /api/admin/orders?limit=200&all=true&allGodowns=true&search={Phone}
 *   Call 3: /api/admin/orders?limit=200&all=true&allGodowns=true&search={ShopName}
 * આ ત્રણેય કોલ આ જ ફંક્શન (getAllOrders) માં આવે છે.
 * ============================================================================
 */
export const getAllOrders = async (req, res) => {
    try {
        const { status, date, search, deliveryBoyId, startDate, endDate, userId, routeCategoryId, deliveryTiming, godownId, paymentStatus, sortOrder } = req.query;
        const baseWhere = {};
        let searchClause = null;
        let dateClause = null;
        let routeClause = null;
        let timingClause = null;

        if (godownId && godownId !== 'all' && req.query.all !== 'true' && req.query.allGodowns !== 'true') {
            baseWhere.godownId = godownId;
        }

        // Pre-fetch settings to resolve any empty deliveryRoundTiming
        const appSettings = await AppSettings.findOne();
        const rawSchedules = appSettings && Array.isArray(appSettings.deliveryRoundSchedules) ? appSettings.deliveryRoundSchedules : [];
        const normalizedSchedules = rawSchedules.map((round, index) => ({
            id: round.id || `round_${index + 1}`,
            ...round
        }));

        if (userId) {
            baseWhere.userId = userId;
        }

        // Flag to detect customer-specific queries (Print button, WhatsApp share, or customer dues lookup)
        const isCustomerSpecificQuery = Boolean(
            userId ||
            req.query.skipCounts === 'true' ||
            (req.query.limit && parseInt(req.query.limit, 10) >= 100 && (req.query.all === 'true' || req.query.allGodowns === 'true') && search)
        );

        if (search && String(search).trim() !== '') {
            const term = String(search).trim();
            const searchPattern = `%${term}%`;
            const escapedSearch = sequelize.escape(searchPattern);

            searchClause = sequelize.literal(`(
                CAST("Order"."orderId" AS TEXT) ILIKE ${escapedSearch}
                OR COALESCE("Order"."customerName", '') ILIKE ${escapedSearch}
                OR COALESCE("Order"."customerNumber", '') ILIKE ${escapedSearch}
                OR COALESCE("user"."fullname", '') ILIKE ${escapedSearch}
                OR COALESCE("user"."number", '') ILIKE ${escapedSearch}
                OR COALESCE("user"."city", '') ILIKE ${escapedSearch}
                OR COALESCE("user->businessProfile"."shopName", '') ILIKE ${escapedSearch}
                OR COALESCE("user->businessProfile"."shopNameAlt", '') ILIKE ${escapedSearch}
                OR COALESCE("assignment->deliveryBoy"."name", '') ILIKE ${escapedSearch}
                OR COALESCE("assignment->deliveryBoy"."phone", '') ILIKE ${escapedSearch}
            )`);
        }

        // Helper to get today's 24-hour date range in India Standard Time (IST)
        const getISTTodayRange = () => {
            const now = new Date();
            // Offset to IST (+5.5 hours)
            const istTime = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));

            const startOfIstToday = new Date(istTime);
            startOfIstToday.setUTCHours(0, 0, 0, 0);
            const startOfTodayUTC = new Date(startOfIstToday.getTime() - (5.5 * 60 * 60 * 1000));

            const endOfIstToday = new Date(istTime);
            endOfIstToday.setUTCHours(23, 59, 59, 999);
            const endOfTodayUTC = new Date(endOfIstToday.getTime() - (5.5 * 60 * 60 * 1000));

            return { startOfTodayUTC, endOfTodayUTC };
        };

        const { startOfTodayUTC, endOfTodayUTC } = getISTTodayRange();
        const isDeliveredType = ['Delivered', 'Payment Collect', 'Payment Confirm', 'Payment Verify'].includes(status);
        const dateFilterField = req.query.dateType || 'createdAt';

        // ── Status Filter Configuration ──────────────────────────────────────────
        // 1. Pending:             નવા આવેલા ઓર્ડર્સ જેનું પેકિંગ બાકી છે
        // 2. Packaging:           પેકિંગ પ્રોસેસમાં હોય તેવા ઓર્ડર્સ
        // 3. Packed:              પેક થઈ ગયેલા અને રવાના થવા માટે તૈયાર ઓર્ડર્સ
        // 4. Shipping:            ડિલિવરી બોય સાથે રવાના થયેલા ઓર્ડર્સ
        // 5. Delivered:           ગ્રાહકને માલ પહોંચી ગયેલ ઓર્ડર્સ (Today + Past Unverified)
        // 6. Payment Collect:     માલ પહોંચ્યો, પૈસા કલેક્ટ થયા પણ એડમિન વેરિફિકેશન બાકી
        // 7. Payment Verify:      એડમિને પેમેન્ટ વેરિફાય કરી કન્ફર્મ કરેલ ઓર્ડર્સ
        // 8. Cancelled:           રદ થયેલા ઓર્ડર્સ (Admin/User/Delivery Cancel)
        // 9. Pending Due Order:   માલ ડિલિવર થઈ ગયો પણ પેમેન્ટ બાકી (ઉધાર) હોય
        if (status && status !== 'All') {
            if (isDeliveredType) {
                if (status === 'Delivered') {
                    baseWhere.orderStatus = { [Op.in]: ['Delivered', 'Payment Collect', 'Payment Verify'] };
                } else if (status === 'Payment Collect' || status === 'Payment Confirm') {
                    baseWhere.orderStatus = { [Op.in]: ['Delivered', 'Payment Collect'] };
                    baseWhere[Op.and] = [
                        ...(baseWhere[Op.and] || []),
                        { orderStatus: { [Op.ne]: 'Payment Verify' } },
                        {
                            [Op.or]: [
                                { paymentCollectStatus: null },
                                { paymentCollectStatus: { [Op.ne]: 'Verified' } }
                            ]
                        }
                    ];
                } else if (status === 'Payment Verify') {
                    baseWhere[Op.or] = [
                        { orderStatus: 'Payment Verify' },
                        { paymentCollectStatus: 'Verified' }
                    ];
                } else {
                    baseWhere.orderStatus = status;
                }
            } else if (status === 'Cancelled') {
                baseWhere.orderStatus = { [Op.in]: ['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'] };
            } else if (status === 'Pending Due Order') {
                baseWhere.paymentStatus = { [Op.ne]: 'Paid' };
                baseWhere.orderStatus = { [Op.in]: ['Delivered', 'Payment Collect', 'Payment Verify'] };
            } else {
                baseWhere.orderStatus = status;
            }
        }

        // Order History: Payment Status filter (Paid / Partial / Pending)
        if (paymentStatus && paymentStatus !== 'All') {
            baseWhere.paymentStatus = paymentStatus;
        }

        const parseISTDate = (dateStr, isEnd = false) => {
            if (!dateStr) return null;
            if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
                return new Date(`${dateStr}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`);
            }
            const d = new Date(dateStr);
            if (isEnd) d.setHours(23, 59, 59, 999);
            else d.setHours(0, 0, 0, 0);
            return d;
        };

        const buildDateClause = (sDate, eDate, forStatus) => {
            const formatYMD = (d) => {
                if (!d) return null;
                const istTime = new Date(d.getTime() + (5.5 * 60 * 60 * 1000));
                const year = istTime.getUTCFullYear();
                const month = String(istTime.getUTCMonth() + 1).padStart(2, '0');
                const day = String(istTime.getUTCDate()).padStart(2, '0');
                return `${year}-${month}-${day}`;
            };

            // For Delivered and Payment Verify tabs, filter by the bill's delivery date — the same date the
            // Party Ledger uses (deliveredAt → packagingAt → createdAt). updatedAt is not used: any later save
            // (e.g. a Party Ledger sync) changes it, which made old bills show up in today's Delivered tab.
            if (forStatus === 'Delivered' || forStatus === 'Payment Verify') {
                return {
                    [Op.or]: [
                        { deliveredAt: { [Op.between]: [sDate, eDate] } },
                        { deliveredAt: null, packagingAt: { [Op.between]: [sDate, eDate] } },
                        { deliveredAt: null, packagingAt: null, createdAt: { [Op.between]: [sDate, eDate] } }
                    ]
                };
            }

            const sStr = formatYMD(sDate);
            const eStr = formatYMD(eDate);

            let dFilter;
            if (sStr && eStr) {
                dFilter = sStr === eStr ? sStr : { [Op.between]: [sStr, eStr] };
            }

            return dFilter ? {
                [Op.or]: [
                    { deliveryDate: dFilter },
                    {
                        deliveryDate: null,
                        createdAt: { [Op.between]: [sDate, eDate] }
                    }
                ]
            } : { createdAt: { [Op.between]: [sDate, eDate] } };
        };

        // Restrict historical statuses to today by default unless filtered; keep active workflow tabs (Pending, Shipping, Payment Collect, Payment Confirm) unrestricted so all open orders appear
        const activeWorkflowStatuses = ['Pending', 'Shipping', 'Payment Collect', 'Payment Confirm', 'Pending Due Order', 'All'];
        if (!startDate && !endDate && !date && status && !activeWorkflowStatuses.includes(status)) {
            dateClause = buildDateClause(startOfTodayUTC, endOfTodayUTC, status);
        }

        let startOfDate = null;
        let endOfDate = null;

        if (startDate && endDate) {
            startOfDate = parseISTDate(startDate, false);
            endOfDate = parseISTDate(endDate, true);
        } else if (startDate) {
            startOfDate = parseISTDate(startDate, false);
            endOfDate = parseISTDate(startDate, true);
        } else if (date) {
            startOfDate = parseISTDate(date, false);
            endOfDate = parseISTDate(date, true);
        }

        if (startOfDate && endOfDate) {
            dateClause = buildDateClause(startOfDate, endOfDate, status);
        }

        // Apply delivery boy filter
        if (deliveryBoyId) {
            baseWhere['$assignment.deliveryBoyId$'] = deliveryBoyId;
        }

        // Apply route category filter
        if (routeCategoryId) {
            if (typeof routeCategoryId === 'string' && routeCategoryId.includes(',')) {
                routeClause = { routeCategoryId: { [Op.in]: routeCategoryId.split(',') } };
            } else {
                routeClause = { routeCategoryId };
            }
        }

        // Apply delivery timing filter (Express or a specific Round timing slot)
        if (deliveryTiming) {
            if (deliveryTiming === 'Express') {
                timingClause = { deliveryMode: 'Express' };
            } else {
                // Find all round IDs that match this timing label in settings
                const matchingRoundIds = normalizedSchedules
                    .filter(r => (r.time || `${r.start || ''} - ${r.end || ''}`) === deliveryTiming)
                    .map(r => r.id);

                if (matchingRoundIds.length > 0) {
                    timingClause = {
                        deliveryMode: 'Round',
                        [Op.or]: [
                            { deliveryRoundTiming: deliveryTiming },
                            { deliveryRoundId: { [Op.in]: matchingRoundIds } }
                        ]
                    };
                } else {
                    timingClause = {
                        deliveryMode: 'Round',
                        deliveryRoundTiming: deliveryTiming
                    };
                }
            }
        }

        const buildWhereClause = ({ includeRoute, includeTiming }) => {
            const clause = { ...baseWhere };
            const andClauses = [];

            if (dateClause) {
                if (dateClause[Op.or]) {
                    andClauses.push({ [Op.or]: dateClause[Op.or] });
                } else {
                    Object.assign(clause, dateClause);
                }
            }

            if (searchClause) {
                andClauses.push(searchClause);
            }

            if (includeRoute && routeClause) {
                Object.assign(clause, routeClause);
            }

            if (includeTiming && timingClause) {
                if (timingClause[Op.or]) {
                    const { [Op.or]: timingOr, ...timingRest } = timingClause;
                    Object.assign(clause, timingRest);
                    andClauses.push({ [Op.or]: timingOr });
                } else {
                    Object.assign(clause, timingClause);
                }
            }

            if (andClauses.length > 0) {
                clause[Op.and] = andClauses;
            }

            return clause;
        };

        const where = buildWhereClause({ includeRoute: true, includeTiming: true });

        const pagination = getPaginationOptions(req.query);
        const { limit, offset, page } = pagination;

        // ── Conditional Includes & Attributes Based on Query Type ──────────────────
        // [PERFORMANCE & LEAN PAYLOAD OPTIMIZATION]
        // If this is a Customer-Specific / Print / WhatsApp / Dues query, exclude all
        // unneeded joins (Godown, Creator, VerifiedBy, DeliveryBoy) and heavy JSON blobs to make it instant!
        const orderIncludes = isCustomerSpecificQuery
            ? [
                {
                    model: User,
                    as: 'user',
                    required: false,
                    attributes: ['id', 'fullname', 'number', 'city', 'creditline', 'advanceJama', 'balanceType', 'closingBalance'],
                    include: [
                        {
                            model: BusinessProfile,
                            as: 'businessProfile',
                            required: false,
                            attributes: ['id', 'shopName', 'shopNameAlt']
                        }
                    ]
                },
                {
                    model: OrderAssignment,
                    as: 'assignment',
                    required: false,
                    include: [{ model: DeliveryBoy, as: 'deliveryBoy', required: false, attributes: ['id', 'name', 'phone'] }]
                }
            ]
            : [
                {
                    model: User,
                    as: 'user',
                    required: false,
                    attributes: ['id', 'fullname', 'number', 'city', 'walletBalance', 'creditline', 'advanceJama', 'balanceType', 'blockcredit', 'routeCategoryId', 'deliveryNotice', 'billPrintTime', 'closingBalance'],
                    include: [
                        {
                            model: BusinessProfile,
                            as: 'businessProfile',
                            required: false,
                            attributes: ['id', 'shopName', 'shopNameAlt', 'shopAddress', 'area', 'postcode']
                        },
                        {
                            model: RouteCategory,
                            as: 'routeCategory',
                            required: false,
                            attributes: ['id', 'name']
                        }
                    ]
                },
                {
                    model: RouteCategory,
                    as: 'routeCategory',
                    required: false,
                    attributes: ['id', 'name']
                },
                {
                    model: OrderAssignment,
                    as: 'assignment',
                    required: false,
                    include: [{ model: DeliveryBoy, as: 'deliveryBoy', required: false, attributes: ['id', 'name', 'phone'] }]
                },
                {
                    model: Admin,
                    as: 'creator',
                    required: false,
                    attributes: ['id', 'name', 'role']
                },
                {
                    model: Godown,
                    as: 'godown',
                    required: false,
                    attributes: ['id', 'name']
                },
                {
                    model: Admin,
                    as: 'verifiedByAdmin',
                    required: false,
                    attributes: ['id', 'name']
                }
            ];

        // Lean attributes for Customer-Specific / Print queries (removes unused razorpay & shipping address blobs)
        const orderAttributes = isCustomerSpecificQuery
            ? ['id', 'orderId', 'userId', 'saleType', 'customerName', 'customerNumber', 'totalAmount', 'orderStatus', 'paymentMethod', 'paymentStatus', 'paymentCollectStatus', 'paidAmount', 'dueAmount', 'couponDiscount', 'deliveryCharge', 'createdAt', 'notes', 'deliveryNotice']
            : undefined;

        const result = await Order.findAndCountAll({
            where,
            attributes: orderAttributes,
            include: orderIncludes,
            limit,
            offset,
            // Order History: oldest first with sortOrder=asc
            order: [['createdAt', sortOrder === 'asc' ? 'ASC' : 'DESC']],
            distinct: true,
            subQuery: false
        });

        // Fetch and attach one-to-many associations (items, payments, returns) for the paginated subset of orders
        if (result.rows.length > 0) {
            const orderIds = result.rows.map(o => o.id);

            // 1. Fetch OrderPayments (always needed to compute paid / due amounts)
            const paymentsPromise = OrderPayment.findAll({
                where: { orderId: orderIds },
                attributes: ['id', 'amount', 'paymentMethod', 'isSubmitted', 'submittedAt', 'orderId', 'bankSettingId', 'notes']
            });

            // 2. Optimization: If this is a customer-specific query (Print / WhatsApp / Dues lookup),
            // skip fetching thousands of heavy OrderItems and SalesReturns since print dues only need order payments!
            let itemsPromise = Promise.resolve([]);
            let returnsPromise = Promise.resolve([]);

            if (!isCustomerSpecificQuery) {
                // Fetch OrderItems with nested product, variant, and volumes
                itemsPromise = OrderItem.findAll({
                    where: { orderId: orderIds },
                    include: [
                        {
                            model: Product,
                            as: 'product',
                            attributes: ['id', 'name', 'thumbnail', 'boxNumber', 'mainCategoryId']
                        },
                        {
                            model: ProductVariant,
                            as: 'variant',
                            attributes: ['id', 'volume', 'image', 'innerUnitLabel', 'baseUnitLabel', 'volumeId', 'extra', 'baseUnitsPerPack', 'sellingVolume'],
                            include: [
                                { model: Volume, as: 'innerUnitRef', attributes: ['id', 'name', 'icon'] },
                                { model: Volume, as: 'baseUnitRef', attributes: ['id', 'name', 'icon'] },
                                { model: Volume, as: 'volumeRef', attributes: ['id', 'name', 'icon'] }
                            ]
                        }
                    ]
                });

                // Fetch SalesReturns
                returnsPromise = SalesReturn.findAll({
                    where: { orderId: orderIds },
                    include: [
                        {
                            model: Product,
                            as: 'product',
                            attributes: ['id', 'name', 'thumbnail', 'boxNumber', 'mainCategoryId']
                        },
                        { model: ProductVariant, as: 'variant', attributes: ['id', 'volume', 'image', 'innerUnitLabel', 'baseUnitLabel', 'volumeId', 'extra', 'baseUnitsPerPack', 'sellingVolume'] }
                    ]
                });
            }

            // Execute in parallel
            const [items, payments, returns] = await Promise.all([itemsPromise, paymentsPromise, returnsPromise]);

            // Group items, payments, and returns by orderId
            const itemsMap = {};
            items.forEach(item => {
                const oId = item.orderId;
                if (!itemsMap[oId]) itemsMap[oId] = [];
                itemsMap[oId].push(item);
            });

            const paymentsMap = {};
            payments.forEach(p => {
                const oId = p.orderId;
                if (!paymentsMap[oId]) paymentsMap[oId] = [];
                paymentsMap[oId].push(p);
            });

            const returnsMap = {};
            returns.forEach(r => {
                const oId = r.orderId;
                if (!returnsMap[oId]) returnsMap[oId] = [];
                returnsMap[oId].push(r);
            });

            // Calculate previous unpaid credit dues for each user/customer in the paginated result set
            const userIds = Array.from(new Set(result.rows.map(o => o.userId || o.user?.id).filter(Boolean)));
            const phoneNumbers = Array.from(new Set(result.rows.map(o => {
                const num = o.user?.number || o.customerNumber || o.customerPhone || '';
                return String(num).replace(/\D/g, '').slice(-10);
            }).filter(p => p && p.length === 10)));
            const shopNames = Array.from(new Set(result.rows.map(o => {
                return String(o.user?.businessProfile?.shopName || '').toLowerCase().trim();
            }).filter(s => s && s.length > 2)));

            let unpaidOrdersStore = [];
            // Bills whose own baki / jama was written off by a balance reset (scripts/resetPartyBalancesToZero.js)
            let writtenOffIds = new Set();
            const customerDuesFilters = [];
            if (userIds.length > 0) {
                customerDuesFilters.push({ userId: { [Op.in]: userIds } });
            }
            if (phoneNumbers.length > 0) {
                customerDuesFilters.push({ customerNumber: { [Op.in]: phoneNumbers } });
                customerDuesFilters.push({ '$user.number$': { [Op.in]: phoneNumbers } });
            }

            // Skip second heavy table scan if this is already a customer-specific query (Print / WhatsApp)
            if (!isCustomerSpecificQuery && customerDuesFilters.length > 0) {
                try {
                    const unpaidOrdersList = await Order.findAll({
                        where: {
                            // [PAST DUE FIX]: Only orders that have been DELIVERED to the customer count as Past Due
                            // Pending, Packaging, Packed, and Shipping orders are in-progress and must NOT be counted as past dues
                            orderStatus: { [Op.in]: ['Delivered', 'Payment Collect', 'Payment Verify', 'Completed'] },
                            [Op.or]: customerDuesFilters
                        },
                        include: [
                            {
                                model: User,
                                as: 'user',
                                required: false,
                                attributes: ['id', 'number', 'fullname', 'deliveryNotice', 'closingBalance'],
                                include: [
                                    {
                                        model: BusinessProfile,
                                        as: 'businessProfile',
                                        required: false,
                                        attributes: ['id', 'shopName']
                                    }
                                ]
                            },
                            {
                                model: OrderPayment,
                                as: 'payments',
                                required: false,
                                attributes: ['id', 'amount', 'paymentMethod']
                            },
                            {
                                model: OrderAssignment,
                                as: 'assignment',
                                required: false,
                                attributes: ['id', 'notes']
                            }
                        ],
                        attributes: ['id', 'orderId', 'userId', 'customerNumber', 'customerName', 'dueAmount', 'totalAmount', 'couponDiscount', 'paidAmount', 'paymentStatus', 'paymentCollectStatus', 'orderStatus', 'createdAt', 'notes', 'deliveryNotice'],
                        order: [['createdAt', 'DESC']]
                    });

                    const writtenOffLogs = unpaidOrdersList.length > 0
                        ? await PartyBalanceLog.findAll({
                            where: { type: BALANCE_RESET_WRITEOFF, orderId: unpaidOrdersList.map(uo => uo.id) },
                            attributes: ['orderId']
                        })
                        : [];
                    writtenOffIds = new Set(writtenOffLogs.map(l => String(l.orderId)));

                    unpaidOrdersStore = unpaidOrdersList.map(uo => {
                        // Centralized financial calculation for unpaid orders
                        const fin = calculateOrderFinancials(uo, uo.payments);
                        let due = parseFloat(fin.dueAmount || 0);
                        if (due <= 0 && uo.dueAmount !== undefined && uo.dueAmount !== null) {
                            due = parseFloat(uo.dueAmount) || 0;
                        }
                        if (due <= 0) {
                            const nonCreditPaid = parseFloat(fin.nonCreditPaid || 0);
                            const netPayable = parseFloat(fin.netPayable || 0);
                            if (netPayable > nonCreditPaid + 0.01) {
                                due = parseFloat((netPayable - nonCreditPaid).toFixed(2));
                            }
                        }

                        const uPhone = String(uo.user?.number || uo.customerNumber || uo.customerPhone || '').replace(/\D/g, '').slice(-10);
                        const uShop = String(uo.user?.businessProfile?.shopName || '').toLowerCase().trim();
                        const uName = String(uo.user?.fullname || uo.customerName || '').toLowerCase().trim();

                        let pastNote = null;
                        if (uo.deliveryNotice && !isSystemOrAuditNotice(uo.deliveryNotice)) {
                            pastNote = extractManualDeliveryNotice(uo.deliveryNotice);
                        } else if (uo.user?.deliveryNotice && !isSystemOrAuditNotice(uo.user.deliveryNotice)) {
                            pastNote = extractManualDeliveryNotice(uo.user.deliveryNotice);
                        } else if (uo.assignment?.notes && !isSystemOrAuditNotice(uo.assignment.notes)) {
                            pastNote = extractManualDeliveryNotice(uo.assignment.notes);
                        }

                        return {
                            id: uo.id,
                            orderId: uo.orderId,
                            orderNum: parseInt(String(uo.orderId || '').replace(/\D/g, ''), 10) || 0,
                            userId: uo.userId || uo.user?.id,
                            phone: uPhone,
                            shopName: uShop,
                            name: uName,
                            due,
                            // Same rule as the Party Ledger: payment verified bills are in the ledger balance
                            verified: uo.paymentCollectStatus === 'Verified' || ['payment verify', 'completed'].includes(String(uo.orderStatus || '').toLowerCase()),
                            writtenOff: writtenOffIds.has(String(uo.id)),
                            pastNote,
                            createdAt: new Date(uo.createdAt).getTime()
                        };
                    });

                } catch (dueErr) {
                    console.error(`[DEBUG DUES ERROR] Previous Unpaid Dues Calc Error: ${dueErr.message}`, dueErr);
                    logger.error(`[Previous Unpaid Dues Calc Error]: ${dueErr.message}`);
                }
            }

            // Attach to Sequelize models using setDataValue so they are serialized correctly
            result.rows = result.rows.map(order => {
                if (order.deliveryMode === 'Round' && order.deliveryRoundId && !order.deliveryRoundTiming) {
                    const matchedRound = normalizedSchedules.find(r => r.id === order.deliveryRoundId);
                    if (matchedRound) {
                        order.setDataValue('deliveryRoundTiming', matchedRound.time || `${matchedRound.start || ''} - ${matchedRound.end || ''}`);
                    }
                }

                const uId = order.userId || order.user?.id;
                const oPhone = String(order.user?.number || order.customerNumber || order.customerPhone || '').replace(/\D/g, '').slice(-10);
                const oShop = String(order.user?.businessProfile?.shopName || order.shopName || '').toLowerCase().trim();
                const oName = String(order.user?.fullname || order.customerName || '').toLowerCase().trim();
                const orderTime = new Date(order.createdAt).getTime();
                const currOrderNum = parseInt(String(order.orderId || '').replace(/\D/g, ''), 10) || 0;

                // Find candidate earlier delivered orders of the SAME customer created BEFORE this order
                const earlierOrders = unpaidOrdersStore.filter(uo => {
                    if (String(uo.id) === String(order.id) || String(uo.orderId || '') === String(order.orderId || '')) {
                        return false;
                    }
                    const uoOrderNum = parseInt(String(uo.orderId || '').replace(/\D/g, ''), 10) || 0;
                    const isEarlier = (uoOrderNum > 0 && currOrderNum > 0)
                        ? (uoOrderNum < currOrderNum)
                        : (uo.createdAt < orderTime || (uo.createdAt <= orderTime && String(uo.orderId || '') < String(order.orderId || '')));

                    if (!isEarlier) return false;

                    let isSameCustomer = false;
                    if (uId && uo.userId && String(uId) === String(uo.userId)) {
                        isSameCustomer = true;
                    } else if (oPhone && uo.phone && oPhone.length >= 7 && oPhone === uo.phone) {
                        isSameCustomer = true;
                    } else if (oShop && uo.shopName && oShop.length >= 3 && oShop === uo.shopName) {
                        isSameCustomer = true;
                    } else if (oName && uo.name && oName.length >= 3 && oName === uo.name) {
                        isSameCustomer = true;
                    }
                    return isSameCustomer;
                });

                // Past due from the Party Ledger: verified bills are carried bill to bill into the party's ledger balance
                // (user.closingBalance, saved by syncPartyLedger). The latest delivered bill that is not verified yet is not in
                // the ledger: its own due (recorded at delivery, incl. the balance carried till then) is used, unless a
                // balance reset wrote it off. Old bills' own CREDIT records are never added again.
                let lastClosingDue = Math.max(0, parseFloat(order.user?.closingBalance || 0));
                const latestEarlier = earlierOrders.reduce((best, uo) => (
                    !best || uo.createdAt > best.createdAt || (uo.createdAt === best.createdAt && uo.orderNum > best.orderNum) ? uo : best
                ), null);
                if (latestEarlier && !latestEarlier.verified && !latestEarlier.writtenOff) {
                    lastClosingDue = Math.max(0, latestEarlier.due);
                }

                const effectivePrevUnpaidDue = lastClosingDue;
                const totalCustomerDue = lastClosingDue;

                const baseCreditLimit = parseFloat(order.user?.creditline || 0);
                const userAdvanceJama = parseFloat(order.user?.advanceJama || 0);
                const availableCredit = Math.max(0, parseFloat((baseCreditLimit + userAdvanceJama - totalCustomerDue).toFixed(2)));
                const userBalanceType = order.user?.balanceType || (userAdvanceJama > 0 ? 'JAMA' : (baseCreditLimit > 0 ? 'DUE' : 'CLEAR'));

                // Determine active delivery note/notice for this party (strictly manual notes, NEVER system logs)
                let activeDeliveryNotice = null;
                if (order.deliveryNotice && !isSystemOrAuditNotice(order.deliveryNotice)) {
                    activeDeliveryNotice = extractManualDeliveryNotice(order.deliveryNotice);
                } else if (order.user?.deliveryNotice && !isSystemOrAuditNotice(order.user.deliveryNotice)) {
                    activeDeliveryNotice = extractManualDeliveryNotice(order.user.deliveryNotice);
                } else if (order.assignment?.notes && !isSystemOrAuditNotice(order.assignment.notes)) {
                    activeDeliveryNotice = extractManualDeliveryNotice(order.assignment.notes);
                }

                order.setDataValue('deliveryNotice', activeDeliveryNotice || null);
                order.setDataValue('partyActiveNotice', activeDeliveryNotice || null);
                if (order.user) {
                    order.user.setDataValue ? order.user.setDataValue('deliveryNotice', activeDeliveryNotice || null) : (order.user.deliveryNotice = activeDeliveryNotice || null);
                }

                order.setDataValue('userCreditline', availableCredit);
                order.setDataValue('availableCredit', availableCredit);
                order.setDataValue('availableDue', availableCredit);
                order.setDataValue('creditLimit', baseCreditLimit);
                order.setDataValue('baseCreditLimit', baseCreditLimit);
                order.setDataValue('usedCredit', totalCustomerDue);
                order.setDataValue('totalCustomerDue', totalCustomerDue);
                order.setDataValue('userAdvanceJama', userAdvanceJama);
                order.setDataValue('userBalanceType', userBalanceType);
                order.setDataValue('previousUnpaidDue', effectivePrevUnpaidDue);
                order.setDataValue('items', itemsMap[order.id] || []);
                order.setDataValue('payments', paymentsMap[order.id] || []);
                order.setDataValue('returns', returnsMap[order.id] || []);

                // Order.dueAmount of a verified bill is saved by the Party Ledger (latest verified bill carries the baki)
                const ledgerSavedDue = parseFloat(order.dueAmount || 0);
                const isVerifiedBill = order.paymentCollectStatus === 'Verified' || ['payment verify', 'completed'].includes(String(order.orderStatus || '').toLowerCase());

                const adjusted = adjustOrderPayments(order);
                if (adjusted && isVerifiedBill) {
                    // Current due of a verified bill comes from the ledger, not from the bill's own CREDIT records
                    adjusted.dueAmount = Math.max(0, ledgerSavedDue).toFixed(2);
                    adjusted.creditAmount = adjusted.dueAmount;
                } else if (adjusted && writtenOffIds.has(String(order.id))) {
                    // Delivered bill written off by a balance reset: no due of its own
                    adjusted.dueAmount = (0).toFixed(2);
                    adjusted.creditAmount = adjusted.dueAmount;
                }
                if (adjusted) {
                    const dbObj = order.assignment?.deliveryBoy || order.deliveryBoy;
                    if (dbObj) {
                        adjusted.deliveryBoy = dbObj.toJSON ? dbObj.toJSON() : dbObj;
                        adjusted.deliveryBoyName = dbObj.name || null;
                    } else if (order.assignment?.deliveryBoyId) {
                        adjusted.deliveryBoyId = order.assignment.deliveryBoyId;
                    }
                    adjusted.deliveryNotice = activeDeliveryNotice || null;
                    adjusted.partyActiveNotice = activeDeliveryNotice || null;
                    adjusted.previousUnpaidDue = effectivePrevUnpaidDue;
                    adjusted.userCreditline = availableCredit;
                    adjusted.availableCredit = availableCredit;
                    adjusted.availableDue = availableCredit;
                    adjusted.creditLimit = baseCreditLimit;
                    adjusted.baseCreditLimit = baseCreditLimit;
                    adjusted.usedCredit = totalCustomerDue;
                    adjusted.totalCustomerDue = totalCustomerDue;
                    adjusted.userAdvanceJama = userAdvanceJama;
                    adjusted.userBalanceType = userBalanceType;
                    if (adjusted.user) {
                        adjusted.user.deliveryNotice = activeDeliveryNotice || null;
                        adjusted.user.previousUnpaidDue = effectivePrevUnpaidDue;
                        adjusted.user.creditline = availableCredit;
                        adjusted.user.availableCredit = availableCredit;
                        adjusted.user.availableDue = availableCredit;
                        adjusted.user.creditLimit = baseCreditLimit;
                        adjusted.user.baseCreditLimit = baseCreditLimit;
                        adjusted.user.usedCredit = totalCustomerDue;
                        adjusted.user.totalDue = totalCustomerDue;
                        adjusted.user.totalUnpaidDue = totalCustomerDue;
                        adjusted.user.totalCustomerDue = totalCustomerDue;
                        adjusted.user.advanceJama = userAdvanceJama;
                        adjusted.user.balanceType = userBalanceType;
                    }
                }
                return adjusted;
            });

            // Delivered / Payment Confirm tabs: Grand Total of each bill is the Party Ledger "Total Amount"
            // (balance carried till this bill + this bill), e.g. opening 3,675 + bill 2,944 -> 6,619
            const ledgerByUserId = new Map();
            if (isDeliveredType && !isCustomerSpecificQuery) {
                const partyIds = Array.from(new Set(result.rows
                    .map(o => o && (o.userId || o.user?.id))
                    .filter(Boolean)
                    .map(String)));
                await Promise.all(partyIds.map(async (uid) => {
                    try {
                        ledgerByUserId.set(uid, await syncPartyLedger(uid, { persist: false }));
                    } catch (ledErr) {
                        logger.warn(`[getAllOrders party ledger grand total warning]: ${ledErr.message}`);
                    }
                }));
                result.rows.forEach(o => {
                    if (!o) return;
                    const led = ledgerByUserId.get(String(o.userId || o.user?.id || ''));
                    const ledRow = (led?.ledgerRows || []).find(r => String(r.orderId) === String(o.id));
                    if (ledRow) o.grandTotal = ledRow.totalAmount;
                });
            }

            // Party Ledger jama (DR), e.g. bill 98 paid 100 -> closing -2: shown on the party's latest verified bill,
            // same bill that carries the baki (CR) as dueAmount. Ledger read only for parties whose closing is DR.
            const jamaUserIds = Array.from(new Set(result.rows
                .filter(o => o && getBalanceType(o.user?.closingBalance) === 'DR')
                .map(o => o.userId || o.user?.id)
                .filter(Boolean)));
            if (jamaUserIds.length > 0) {
                const jamaByOrderId = new Map();
                await Promise.all(jamaUserIds.map(async (uid) => {
                    try {
                        const led = ledgerByUserId.get(String(uid)) || await syncPartyLedger(uid, { persist: false });
                        const verifiedRows = (led?.ledgerRows || []).filter(r => r.orderId && r.isPaymentVerified);
                        const latestVerified = verifiedRows[verifiedRows.length - 1];
                        if (latestVerified && getBalanceType(led.closingBalance) === 'DR') {
                            jamaByOrderId.set(String(latestVerified.orderId), parseFloat(led.closingBalance.toFixed(2)));
                        }
                    } catch (ledErr) {
                        logger.warn(`[getAllOrders party ledger jama warning]: ${ledErr.message}`);
                    }
                }));
                result.rows.forEach(o => {
                    if (o && jamaByOrderId.has(String(o.id))) {
                        o.closingBalance = jamaByOrderId.get(String(o.id));
                        o.closingBalanceType = 'DR';
                    }
                });
            }
        }

        // ── Smart Fast Bypass for Print / Customer-Specific Dues Queries ───────────
        // When querying for a specific customer (e.g. Print button, WhatsApp share, or customer-specific ledger lookup),
        // return the customer's orders and dues immediately in 15ms and bypass the 16 heavy global tab counts!
        if (isCustomerSpecificQuery) {
            const responseData = formatPaginatedResponse(result, page, limit);
            responseData.routeCounts = {};
            responseData.timingCounts = {};
            responseData.allRoundTimings = normalizedSchedules.map(r => r.time || `${r.start || ''} - ${r.end || ''}`).filter(Boolean);
            responseData.showExpress = appSettings ? Boolean(appSettings.showExpressDelivery) : false;
            responseData.statusCounts = {
                '': responseData.totalRecords
            };
            responseData.paymentTotals = {
                totalAmountSum: 0,
                totalPaidSum: 0,
                totalDueSum: 0,
                cashPaidSum: 0,
                onlinePaidSum: 0,
                couponPaidSum: 0
            };
            return sendSuccessResponse(res, HTTP_STATUS.OK, 'Orders fetched successfully.', responseData);
        }

        // ── Calculate Dynamic Status Counts for Tab Badges ────────────────────────
        const searchIncludes = [
            {
                model: User,
                as: 'user',
                required: false,
                attributes: ['id', 'fullname', 'number', 'city', 'creditline', 'blockcredit'],
                include: [
                    {
                        model: BusinessProfile,
                        as: 'businessProfile',
                        required: false,
                        attributes: ['id', 'shopName', 'shopNameAlt', 'shopAddress', 'area', 'postcode']
                    }
                ]
            },
            {
                model: OrderAssignment,
                as: 'assignment',
                required: false,
                include: [{ model: DeliveryBoy, as: 'deliveryBoy', required: false, attributes: ['id', 'name', 'phone'] }]
            }
        ];

        const countWhere = {};
        if (godownId && godownId !== 'all' && req.query.all !== 'true' && req.query.allGodowns !== 'true') {
            countWhere.godownId = godownId;
        }
        const countInclude = search ? searchIncludes : [];

        if (routeCategoryId) {
            if (typeof routeCategoryId === 'string' && routeCategoryId.includes(',')) {
                countWhere.routeCategoryId = { [Op.in]: routeCategoryId.split(',') };
            } else {
                countWhere.routeCategoryId = routeCategoryId;
            }
        }

        if (deliveryBoyId) {
            countWhere['$assignment.deliveryBoyId$'] = deliveryBoyId;
            if (!search) {
                countInclude.push({
                    model: OrderAssignment,
                    as: 'assignment'
                });
            }
        }

        let countDateRange = null;
        if (startOfDate && endOfDate) {
            countDateRange = { [Op.between]: [startOfDate, endOfDate] };
        }

        // Setup count filters
        const isDateFiltered = !!(startDate || endDate || date);
        const pendingCountWhere = { ...countWhere, orderStatus: 'Pending' };
        const packagingCountWhere = { ...countWhere, orderStatus: 'Packaging' };
        const packedCountWhere = { ...countWhere, orderStatus: 'Packed' };
        const shippingCountWhere = { ...countWhere, orderStatus: 'Shipping' };

        const deliveredCountWhere = { ...countWhere, orderStatus: { [Op.in]: ['Delivered', 'Payment Collect', 'Payment Verify'] } };
        const paymentCollectCountWhere = {
            ...countWhere,
            orderStatus: { [Op.in]: ['Delivered', 'Payment Collect'] },
            [Op.and]: [
                ...(countWhere[Op.and] || []),
                { orderStatus: { [Op.ne]: 'Payment Verify' } },
                {
                    [Op.or]: [
                        { paymentCollectStatus: null },
                        { paymentCollectStatus: { [Op.ne]: 'Verified' } }
                    ]
                }
            ]
        };
        const paymentVerifyCountWhere = {
            ...countWhere,
            [Op.or]: [
                { orderStatus: 'Payment Verify' },
                { paymentCollectStatus: 'Verified' }
            ]
        };
        const cancelledCountWhere = { ...countWhere, orderStatus: { [Op.in]: ['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'] } };

        const pendingDueCountWhere = {
            ...countWhere,
            paymentStatus: { [Op.ne]: 'Paid' },
            orderStatus: { [Op.in]: ['Delivered', 'Payment Collect', 'Payment Verify'] }
        };

        if (isDateFiltered && countDateRange) {
            pendingCountWhere.createdAt = countDateRange;
            packagingCountWhere.createdAt = countDateRange;
            packedCountWhere.createdAt = countDateRange;
            shippingCountWhere.createdAt = countDateRange;

            const delClauseCount = buildDateClause(startOfDate, endOfDate, 'Delivered');
            if (delClauseCount && delClauseCount[Op.or]) {
                deliveredCountWhere[Op.and] = [{ [Op.or]: delClauseCount[Op.or] }];
            }

            const genericClauseCount = buildDateClause(startOfDate, endOfDate);
            if (genericClauseCount && genericClauseCount[Op.or]) {
                paymentCollectCountWhere[Op.and] = [
                    ...(paymentCollectCountWhere[Op.and] || []),
                    { [Op.or]: genericClauseCount[Op.or] }
                ];
                paymentVerifyCountWhere[Op.and] = [{ [Op.or]: genericClauseCount[Op.or] }];
                pendingDueCountWhere[Op.and] = [{ [Op.or]: genericClauseCount[Op.or] }];
                cancelledCountWhere[Op.and] = [{ [Op.or]: genericClauseCount[Op.or] }];
            }
        } else {
            // Restrict Delivered strictly to today's delivered orders
            const delClauseToday = buildDateClause(startOfTodayUTC, endOfTodayUTC, 'Delivered');
            if (delClauseToday && delClauseToday[Op.or]) {
                deliveredCountWhere[Op.and] = [{ [Op.or]: delClauseToday[Op.or] }];
            }

            const genericClauseToday = buildDateClause(startOfTodayUTC, endOfTodayUTC);
            if (genericClauseToday && genericClauseToday[Op.or]) {
                paymentVerifyCountWhere[Op.and] = [{ [Op.or]: genericClauseToday[Op.or] }];
                pendingDueCountWhere[Op.and] = [{ [Op.or]: genericClauseToday[Op.or] }];
                cancelledCountWhere[Op.and] = [{ [Op.or]: genericClauseToday[Op.or] }];
            }
        }

        const countOptions = (whereObj) => ({
            where: whereObj,
            include: countInclude,
            distinct: true,
            col: 'id'
        });

        const [pendingCount, packagingCount, packedCount, shippingCount, deliveredCount, paymentCollectCount, paymentVerifyCount, cancelledCount, todayCount, salesReturnCount, pendingDueCount, userCartCount] = await Promise.all([
            Order.count(countOptions(pendingCountWhere)),
            Order.count(countOptions(packagingCountWhere)),
            Order.count(countOptions(packedCountWhere)),
            Order.count(countOptions(shippingCountWhere)),
            Order.count(countOptions(deliveredCountWhere)),
            Order.count(countOptions(paymentCollectCountWhere)),
            Order.count(countOptions(paymentVerifyCountWhere)),
            Order.count(countOptions(cancelledCountWhere)),
            Order.count(countOptions({ ...countWhere, createdAt: { [Op.between]: [startOfTodayUTC, endOfTodayUTC] } })),
            SalesReturn.count({ where: deliveryBoyId ? { deliveryBoyId } : {} }),
            Order.count(countOptions(pendingDueCountWhere)),
            Cart.count({ distinct: true, col: 'userId' })
        ]);

        // Calculate dynamic order counts by routeCategory for the currently active tab status and date filter
        const routeCountWhere = buildWhereClause({ includeRoute: false, includeTiming: true });
        routeCountWhere['$Order.routeCategoryId$'] = { [Op.ne]: null };

        const routeCountInclude = search ? searchIncludes : (deliveryBoyId ? [{ model: OrderAssignment, as: 'assignment' }] : []);

        const routeCountsRaw = await Order.count({
            where: routeCountWhere,
            include: routeCountInclude,
            group: [sequelize.col('Order.routeCategoryId')],
            distinct: true,
            col: 'id'
        });

        const routeCounts = {};
        if (Array.isArray(routeCountsRaw)) {
            routeCountsRaw.forEach(r => {
                const id = r.routeCategoryId || r.dataValues?.routeCategoryId || r['Order.routeCategoryId'];
                if (id) {
                    routeCounts[id] = parseInt(r.count || r.dataValues?.count || 0, 10);
                }
            });
        }

        // Calculate timing counts — distribution of delivery modes/timings for the current status+route+date filter
        // (excluding the timing filter itself, so all slots show their counts)
        const timingBaseWhere = buildWhereClause({ includeRoute: true, includeTiming: false });

        const timingCountsInclude = search ? searchIncludes : (deliveryBoyId ? [{ model: OrderAssignment, as: 'assignment' }] : []);

        const [expressTimingCount, roundTimingCountsRaw] = await Promise.all([
            Order.count({
                where: { ...timingBaseWhere, deliveryMode: 'Express' },
                include: timingCountsInclude,
                distinct: true,
                col: 'id',
                subQuery: false
            }),
            Order.count({
                where: { ...timingBaseWhere, deliveryMode: 'Round' },
                include: timingCountsInclude,
                group: [sequelize.col('Order.deliveryRoundId'), sequelize.col('Order.deliveryRoundTiming')],
                distinct: true,
                col: 'id',
                subQuery: false
            })
        ]);

        const timingCounts = {};
        if (expressTimingCount > 0) {
            timingCounts['Express'] = expressTimingCount;
        }
        if (Array.isArray(roundTimingCountsRaw)) {
            roundTimingCountsRaw.forEach(r => {
                const roundId = r.deliveryRoundId;
                let timing = r.deliveryRoundTiming;

                // Always resolve and normalize timing from normalizedSchedules if roundId is present
                if (roundId) {
                    const matchedRound = normalizedSchedules.find(s => s.id === roundId);
                    if (matchedRound) {
                        timing = matchedRound.time || `${matchedRound.start || ''} - ${matchedRound.end || ''}`;
                    }
                }

                if (timing) {
                    timingCounts[timing] = (timingCounts[timing] || 0) + parseInt(r.count || 0, 10);
                }
            });
        }

        // Normalize deliveryRoundTiming in the fetched orders list before returning
        if (result && Array.isArray(result.rows)) {
            result.rows.forEach(order => {
                if (order.deliveryRoundId) {
                    const matchedRound = normalizedSchedules.find(s => s.id === order.deliveryRoundId);
                    if (matchedRound) {
                        order.deliveryRoundTiming = matchedRound.time || `${matchedRound.start || ''} - ${matchedRound.end || ''}`;
                    }
                }
            });
        }

        const responseData = formatPaginatedResponse(result, page, limit);
        responseData.routeCounts = routeCounts;
        responseData.timingCounts = timingCounts;
        responseData.allRoundTimings = normalizedSchedules.map(r => r.time || `${r.start || ''} - ${r.end || ''}`).filter(Boolean);
        responseData.showExpress = appSettings ? !!appSettings.showExpressDelivery : false;

        // Attach counts to response
        responseData.statusCounts = {
            '': responseData.totalRecords,
            Today: todayCount,
            UserCart: userCartCount,
            Pending: pendingCount,
            Shipping: shippingCount,
            Delivered: deliveredCount,
            'Payment Collect': paymentCollectCount,
            'Payment Confirm': paymentCollectCount,
            'Payment Verify': paymentVerifyCount,
            Cancelled: cancelledCount,
            SalesReturn: salesReturnCount,
            'Pending Due Order': pendingDueCount
        };

        const paymentTotals = {
            totalAmountSum: 0,
            totalPaidSum: 0,
            totalDueSum: 0,
            cashPaidSum: 0,
            onlinePaidSum: 0,
            couponPaidSum: 0
        };

        try {
            const totalsWhere = buildWhereClause({ includeRoute: true, includeTiming: true });
            delete totalsWhere.orderStatus;
            delete totalsWhere.paymentStatus;
            delete totalsWhere.paymentCollectStatus;

            // Ignore cancelled orders from daily totals
            totalsWhere.orderStatus = { [Op.notIn]: ['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'] };

            const allMatchedOrders = await Order.findAll({
                where: totalsWhere,
                include: [
                    ...(search ? searchIncludes : (deliveryBoyId ? [{ model: OrderAssignment, as: 'assignment' }] : [])),
                    { model: OrderPayment, as: 'payments', required: false }
                ],
                attributes: ['id', 'totalAmount', 'paidAmount', 'dueAmount', 'paymentMethod', 'paymentStatus', 'orderStatus']
            });

            allMatchedOrders.forEach(o => {
                const bill = Number(o.totalAmount || 0);
                const paid = Number(o.paidAmount || 0);
                const due = Number(o.dueAmount || 0);
                const pm = String(o.paymentMethod || '').toLowerCase();

                paymentTotals.totalAmountSum += bill;
                paymentTotals.totalPaidSum += paid;
                paymentTotals.totalDueSum += due;

                const payments = Array.isArray(o.payments) ? o.payments : [];
                if (payments.length > 0) {
                    payments.forEach(p => {
                        const amt = Number(p.amount || 0);
                        const m = String(p.paymentMethod || p.method || p.paymentMode || '').toUpperCase();
                        if (m === 'CASH' || m.includes('ROKAD') || m.includes('રોકડ')) {
                            paymentTotals.cashPaidSum += amt;
                        } else if (m === 'COUPON' || m.includes('COUPON') || m.includes('VOUCHER') || m.includes('કુપન')) {
                            paymentTotals.couponPaidSum += amt;
                        } else if (m === 'CREDIT') {
                            // credit ignored from paid sums
                        } else if (amt > 0) {
                            paymentTotals.onlinePaidSum += amt;
                        }
                    });
                } else {
                    if (pm.includes('cash') || pm.includes('રોકડ')) {
                        paymentTotals.cashPaidSum += paid > 0 ? paid : (o.paymentStatus === 'Paid' ? bill : 0);
                    } else if (pm.includes('coupon') || pm.includes('voucher') || pm.includes('કુપન')) {
                        paymentTotals.couponPaidSum += paid > 0 ? paid : (o.paymentStatus === 'Paid' ? bill : 0);
                    } else if (pm.includes('online') || pm.includes('upi') || pm.includes('bank') || pm.includes('qr') || pm.includes('gpay') || pm.includes('paytm') || pm.includes('cheque')) {
                        paymentTotals.onlinePaidSum += paid > 0 ? paid : (o.paymentStatus === 'Paid' ? bill : 0);
                    } else {
                        if (paid > 0) paymentTotals.cashPaidSum += paid;
                    }
                }
            });

            paymentTotals.totalAmountSum = Math.round(paymentTotals.totalAmountSum * 100) / 100;
            paymentTotals.totalPaidSum = Math.round(paymentTotals.totalPaidSum * 100) / 100;
            paymentTotals.totalDueSum = Math.round(paymentTotals.totalDueSum * 100) / 100;
            paymentTotals.cashPaidSum = Math.round(paymentTotals.cashPaidSum * 100) / 100;
            paymentTotals.onlinePaidSum = Math.round(paymentTotals.onlinePaidSum * 100) / 100;
        } catch (err) {
            logger.error(`[getAllOrders paymentTotals calculation error]: ${err.message}`);
        }

        responseData.paymentTotals = paymentTotals;

        if (responseData.orders) {
            responseData.orders = responseData.orders.map(order => adjustOrderPayments(order));
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, "All orders fetched successfully.", responseData);
    } catch (error) {
        logger.error(`[Admin Get Orders Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Update order status
 * @route   PUT /api/admin/orders/:id/status
 * @access  Private (Admin)
 */
export const updateOrderStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { orderStatus, paymentStatus, paidAmount: newPaidAmount, notes, cashAmount, onlineAmount, creditAmount, paymentNotes } = req.body;

        const order = await Order.findByPk(id);

        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        const prevStatus = order.orderStatus;
        if (orderStatus) {
            // Check if party already has an active shipping order when moving from Pending to Shipping
            if (orderStatus === 'Shipping' && prevStatus !== 'Shipping') {
                const cleanPhone = order.customerNumber ? String(order.customerNumber).replace(/\D/g, '').slice(-10) : '';
                const partyOrs = [];
                if (order.userId) partyOrs.push({ userId: order.userId });
                if (order.customerNumber) partyOrs.push({ customerNumber: order.customerNumber });
                if (cleanPhone && cleanPhone.length >= 7) partyOrs.push({ customerNumber: { [Op.like]: `%${cleanPhone}%` } });

                if (partyOrs.length > 0) {
                    const activeShippingOrder = await Order.findOne({
                        where: {
                            id: { [Op.ne]: order.id },
                            orderId: { [Op.ne]: order.orderId },
                            orderStatus: { [Op.in]: ['Shipping', 'Shipped', 'Payment Collect'] },
                            [Op.or]: partyOrs
                        },
                        attributes: ['id', 'orderId', 'orderStatus', 'customerName', 'totalAmount']
                    });

                    if (activeShippingOrder) {
                        return sendErrorResponse(
                            res,
                            HTTP_STATUS.BAD_REQUEST,
                            `આ પાર્ટીનો ઓર્ડર #${activeShippingOrder.orderId} પહેલેથી જ ${activeShippingOrder.orderStatus} માં છે. પહેલા તેની ડિલિવરી પૂર્ણ થઈને પેમેન્ટ વેરિફાય થાય પછી જ આ ઓર્ડર Shipping માં મૂકી શકાશે.`
                        );
                    }
                }
            }

            const validStatuses = ['Pending', 'Packaging', 'Packed', 'Shipping', 'Delivered', 'Payment Collect', 'Payment Verify', 'Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'];
            if (!validStatuses.includes(orderStatus)) {
                return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Invalid order status.");
            }
            if (orderStatus === 'Cancelled') {
                order.orderStatus = 'Admin Cancel';
                order.deliveredAt = null;
            } else {
                order.orderStatus = orderStatus;

                // Track timestamps for fulfillment milestones and clear downstream steps on reversion
                if (orderStatus === 'Pending') {
                    order.packagingAt = null;
                    order.packedAt = null;
                    order.shippingAt = null;
                    order.deliveredAt = null;
                } else if (orderStatus === 'Packaging') {
                    order.packagingAt = order.packagingAt || new Date();
                    order.packedAt = null;
                    order.shippingAt = null;
                    order.deliveredAt = null;
                } else if (orderStatus === 'Packed') {
                    order.packagingAt = order.packagingAt || new Date();
                    order.packedAt = order.packedAt || new Date();
                    order.shippingAt = null;
                    order.deliveredAt = null;
                } else if (orderStatus === 'Shipping') {
                    order.packagingAt = order.packagingAt || new Date();
                    order.packedAt = order.packedAt || new Date();
                    order.shippingAt = order.shippingAt || new Date();
                    order.deliveredAt = null;
                } else if (['Delivered', 'Payment Collect', 'Payment Verify'].includes(orderStatus)) {
                    order.packagingAt = order.packagingAt || new Date();
                    order.packedAt = order.packedAt || new Date();
                    order.shippingAt = order.shippingAt || new Date();
                    order.deliveredAt = order.deliveredAt || new Date();
                }
            }
            order.paymentVerifiedAt = orderStatus === 'Payment Verify' ? (order.paymentVerifiedAt || new Date()) : null;

            if (notes) {
                const timestamp = new Date().toLocaleString();
                const prefix = (orderStatus === 'Cancelled' || orderStatus === 'Admin Cancel') ? `[Cancelled on ${timestamp}] Reason: ` : `[Status ${orderStatus} on ${timestamp}]: `;
                order.notes = order.notes ? `${order.notes}\n${prefix}${notes}` : `${prefix}${notes}`;
            }

            // If moving to verified status, auto-submit any pending payments
            if (orderStatus === 'Payment Verify' || orderStatus === 'Delivered') {
                await OrderPayment.update(
                    { isSubmitted: true, submittedAt: new Date() },
                    { where: { orderId: order.id, isSubmitted: false } }
                );
            }

            // If cancelled, also cancel associated assignment if exists
            if (orderStatus === 'Cancelled' || orderStatus === 'Admin Cancel') {
                const OrderAssignment = order.sequelize.models.OrderAssignment;
                if (OrderAssignment) {
                    await OrderAssignment.update(
                        { status: 'Cancelled', notes: notes || 'Cancelled by Admin' },
                        { where: { orderId: order.id } }
                    );
                }

                // If the order was already shipped, convert cancel into SalesReturn entries (Pending)
                // and DO NOT restore inventory until admin approves the sales return.
                if (prevStatus === 'Shipping') {
                    // Create sales return entries for all order items and remove them
                    const assignment = await OrderAssignment.findOne({ where: { orderId: order.id } });
                    const deliveryBoyId = assignment ? assignment.deliveryBoyId : null;
                    let totalReturnAmount = 0;

                    const orderItemsToProcess = await OrderItem.findAll({ where: { orderId: order.id } });
                    for (const item of orderItemsToProcess) {
                        const returnQty = Number(item.quantity);
                        const returnAmount = Number(item.price) * returnQty;

                        await SalesReturn.create({
                            orderId: order.id,
                            userId: order.userId,
                            deliveryBoyId,
                            productId: item.productId,
                            variantId: item.variantId,
                            volumeId: item.volumeId || null,
                            quantity: returnQty,
                            price: item.price,
                            returnAmount,
                            reason: 'Cancelled after shipping (Admin)',
                            status: 'Pending'
                        });

                        totalReturnAmount += returnAmount;
                        await item.destroy();
                    }

                    // Recalculate order totals
                    const remainingItems = await OrderItem.findAll({ where: { orderId: order.id } });
                    let newSubtotal = 0;
                    for (const it of remainingItems) newSubtotal += Number(it.price) * Number(it.quantity);
                    order.totalAmount = roundTotal(newSubtotal + (Number(order.deliveryCharge) || 0));
                    order.dueAmount = Math.max(0, order.dueAmount - totalReturnAmount);
                    await order.save();
                } else {
                    // Restore inventory stock for all order items & record InventoryTransaction log
                    await restoreOrderStock(order.id, req.user?.fullname || req.user?.name || 'Admin');
                }
            }
        }

        // Handle Payment Updates & Cash/Online/Credit Breakdown Entries
        const { isDirectPaymentEdit, returnAmount, discountAmount } = req.body;
        const cash = parseFloat(cashAmount || 0);
        const online = parseFloat(onlineAmount || 0);
        const credit = parseFloat(creditAmount || 0);
        const retDeduction = parseFloat(returnAmount || discountAmount || 0);

        if (isDirectPaymentEdit) {
            // Direct payment update from Order Details page - preserve original order sales date
            await OrderPayment.destroy({ where: { orderId: order.id } });

            const orderPaymentDate = order.deliveredAt || order.createdAt || new Date();
            const cleanNotes = String(paymentNotes || notes || '').trim().slice(0, 240);

            if (cash > 0) {
                await OrderPayment.create({
                    orderId: order.id,
                    amount: cash,
                    paymentMethod: 'CASH',
                    isSubmitted: true,
                    submittedAt: orderPaymentDate,
                    createdAt: orderPaymentDate,
                    updatedAt: new Date(),
                    notes: cleanNotes || 'Admin Updated Cash Payment'
                });
            }
            if (online > 0) {
                await OrderPayment.create({
                    orderId: order.id,
                    amount: online,
                    paymentMethod: 'ONLINE',
                    isSubmitted: true,
                    submittedAt: orderPaymentDate,
                    createdAt: orderPaymentDate,
                    updatedAt: new Date(),
                    notes: cleanNotes || 'Admin Updated Online Payment'
                });
            }
            if (retDeduction > 0) {
                await OrderPayment.create({
                    orderId: order.id,
                    amount: retDeduction,
                    paymentMethod: 'RETURN',
                    isSubmitted: true,
                    submittedAt: orderPaymentDate,
                    createdAt: orderPaymentDate,
                    updatedAt: new Date(),
                    notes: cleanNotes || 'Sales Return / Item Exchange Deduction'
                });
            }
            if (credit > 0) {
                await OrderPayment.create({
                    orderId: order.id,
                    amount: credit,
                    paymentMethod: 'CREDIT',
                    isSubmitted: true,
                    submittedAt: orderPaymentDate,
                    createdAt: orderPaymentDate,
                    updatedAt: new Date(),
                    notes: cleanNotes || 'Admin Updated Credit Payment'
                });
            }

            if (retDeduction > 0) {
                order.discount = retDeduction.toFixed(2);
            }

            const total = parseFloat(order.totalAmount || 0);
            const netTotal = Math.max(0, total - retDeduction);

            // Explicitly set credit, paid, and due amounts
            const explicitCredit = Math.max(0, credit);
            const realPaid = Math.min(netTotal, cash + online);

            let finalCredit = explicitCredit;
            let finalPaid = realPaid;
            let finalDue = 0;

            if (explicitCredit > 0) {
                finalDue = explicitCredit;
                finalPaid = Math.max(0, netTotal - explicitCredit);
            } else {
                finalDue = Math.max(0, netTotal - realPaid);
                if (finalDue <= 0.01) {
                    finalPaid = netTotal;
                    finalDue = 0;
                }
            }

            order.paidAmount = finalPaid.toFixed(2);
            order.dueAmount = finalDue.toFixed(2);
            order.creditAmount = finalCredit.toFixed(2);

            if (finalDue <= 0.01 && finalCredit <= 0.01) {
                order.paymentStatus = 'Paid';
            } else {
                order.paymentStatus = 'Partial';
            }

            if (cleanNotes) {
                order.notes = cleanNotes;
            }
        } else if (cash > 0 || online > 0 || credit > 0) {
            const cleanNotes = String(paymentNotes || notes || '').trim().slice(0, 240);
            const paymentDate = order.deliveredAt || order.createdAt || new Date();

            // Clean up existing payments for this order to cleanly replace them without accumulating
            await OrderPayment.destroy({ where: { orderId: order.id } });

            if (cash > 0) {
                await OrderPayment.create({
                    orderId: order.id,
                    userId: order.userId,
                    amount: cash,
                    paymentMethod: 'CASH',
                    isSubmitted: true,
                    submittedAt: paymentDate,
                    createdAt: paymentDate,
                    updatedAt: new Date(),
                    notes: cleanNotes || 'Admin Collected Cash Payment'
                });
            }
            if (online > 0) {
                await OrderPayment.create({
                    orderId: order.id,
                    userId: order.userId,
                    amount: online,
                    paymentMethod: 'ONLINE',
                    isSubmitted: true,
                    submittedAt: paymentDate,
                    createdAt: paymentDate,
                    updatedAt: new Date(),
                    notes: cleanNotes || 'Admin Collected Online Payment'
                });
            }
            if (credit > 0) {
                await OrderPayment.create({
                    orderId: order.id,
                    userId: order.userId,
                    amount: credit,
                    paymentMethod: 'CREDIT',
                    isSubmitted: true,
                    submittedAt: paymentDate,
                    createdAt: paymentDate,
                    updatedAt: new Date(),
                    notes: cleanNotes || 'Admin Recorded Credit Payment'
                });
            }

            const total = parseFloat(order.totalAmount || 0);
            const coupon = parseFloat(order.couponDiscount || 0);
            const netBill = Math.max(0, total - coupon);
            const realPaid = Math.min(netBill, cash + online);
            const realDue = credit > 0 ? credit : Math.max(0, netBill - realPaid);

            order.cashAmount = cash;
            order.onlineAmount = online;
            order.creditAmount = credit;
            order.paidAmount = realPaid.toFixed(2);
            order.dueAmount = realDue.toFixed(2);
            order.paymentStatus = realDue <= 0.01 ? 'Paid' : (realPaid > 0 ? 'Partial' : 'Pending');
            order.paymentMethod = (cash > 0 && online > 0) ? 'MIXED' : (online > 0 ? 'ONLINE' : (credit > 0 ? 'CREDIT' : 'CASH'));
        } else if (newPaidAmount !== undefined) {
            const total = parseFloat(order.totalAmount);
            const paid = parseFloat(newPaidAmount);

            order.paidAmount = Math.min(total, paid);
            order.dueAmount = Math.max(0, total - paid);

            if (paid >= total) {
                order.paymentStatus = 'Paid';
            } else if (paid > 0) {
                order.paymentStatus = 'Partial';
            } else {
                order.paymentStatus = 'Pending';
            }
        } else if (paymentStatus) {
            const validPaymentStatuses = ['Pending', 'Paid', 'Partial', 'Failed', 'Refunded'];
            if (!validPaymentStatuses.includes(paymentStatus)) {
                return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Invalid payment status.");
            }
            order.paymentStatus = paymentStatus;

            if (paymentStatus === 'Paid') {
                order.paidAmount = order.totalAmount;
                order.dueAmount = 0;
            } else if (paymentStatus === 'Pending') {
                order.paidAmount = 0;
                order.dueAmount = order.totalAmount;
            }
        }

        if (order.orderStatus === 'Cancelled' || order.orderStatus === 'Admin Cancel' || order.orderStatus === 'User Cancel' || order.orderStatus === 'Delivery Boy Cancel') {
            order.dueAmount = 0;
            if (order.paymentStatus === 'Paid' || order.paymentStatus === 'Partial') {
                order.paymentStatus = 'Refunded';
            } else {
                order.paymentStatus = 'Failed';
            }
        }

        await order.save();

        // Trigger Push Notification on status change
        if (orderStatus && orderStatus !== prevStatus) {
            try {
                const user = await User.findByPk(order.userId);
                if (user && user.fcmtoken) {
                    const statusLabel = getStatusLabel(orderStatus);
                    const title = `Order Status: ${statusLabel}`;
                    const body = `Hey ${user.fullname || 'Customer'}, your order #${order.orderId} status has been updated to ${statusLabel}.`;
                    await sendToDevice(user.fcmtoken, title, body, null, { type: 'order', id: String(order.id), orderId: String(order.id) });
                    await Notification.create({
                        title,
                        body,
                        type: 'ORDER',
                        target: String(order.userId),
                        status: 'SENT',
                        clickAction: String(order.id)
                    });
                }
            } catch (pushErr) {
                console.error('[Update Order Status Push Error]:', pushErr);
            }
        }

        logActivity(req, {
            module: 'Order List',
            action: orderStatus !== prevStatus ? 'STATUS_CHANGE' : 'UPDATE',
            description: `Updated Order #${order.orderId} status to "${order.orderStatus}" (Payment: ${order.paymentStatus})`,
            metadata: { orderId: order.id, orderNo: order.orderId, prevStatus, newStatus: order.orderStatus, paymentStatus: order.paymentStatus }
        });

        if (orderStatus && orderStatus !== prevStatus) {
            // Synchronize Party Ledger immediately when order status changes (e.g. moved to Packaging)
            if (order.userId) {
                try {
                    await syncPartyLedger(order.userId, { forceRebuild: true });
                } catch (lErr) {
                    logger.warn(`[Sync Ledger in updateOrderStatus]: ${lErr.message}`);
                }
            }

            try {
                const freshOrder = await Order.findByPk(order.id, {
                    include: [
                        {
                            model: User,
                            as: 'user',
                            attributes: ['id', 'fullname', 'number', 'city', 'routeCategoryId'],
                            include: [{ model: BusinessProfile, as: 'businessProfile', attributes: ['shopName', 'shopAddress', 'area'] }]
                        },
                        {
                            model: OrderAssignment,
                            as: 'assignment',
                            include: [{ model: DeliveryBoy, as: 'deliveryBoy', attributes: ['id', 'name', 'phone'] }]
                        }
                    ]
                });
                broadcastOrderStatusChanged({
                    order: freshOrder || order,
                    oldStatus: prevStatus,
                    newStatus: order.orderStatus,
                    routeCategoryId: freshOrder?.routeCategoryId || freshOrder?.user?.routeCategoryId,
                    godownId: order.godownId
                });
            } catch (sErr) {
                logger.error(`[Socket Broadcast Error in updateOrderStatus]: ${sErr.message}`);
            }
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Order status updated successfully.", order);
    } catch (error) {
        logger.error(`[Admin Update Order Status Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Bulk update order status
 * @route   PUT /api/admin/orders/bulk-status
 * @access  Private (Admin)
 */
export const bulkUpdateOrderStatus = async (req, res) => {
    try {
        const { orderIds, orderStatus } = req.body;

        if (!Array.isArray(orderIds) || orderIds.length === 0) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Please provide an array of orderIds.");
        }

        const validStatuses = ['Pending', 'Packaging', 'Packed', 'Shipping', 'Delivered', 'Payment Collect', 'Payment Verify', 'Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'];
        if (!validStatuses.includes(orderStatus)) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Invalid order status.");
        }

        // Update all matching orders
        const ordersToCancel = await Order.findAll({
            where: { id: orderIds },
            include: [{ model: OrderItem, as: 'items' }]
        });

        const targetStatus = orderStatus === 'Cancelled' ? 'Admin Cancel' : orderStatus;
        const updateFields = { orderStatus: targetStatus };
        if (orderStatus === 'Cancelled' || orderStatus === 'Admin Cancel') {
            updateFields.dueAmount = 0;
            updateFields.deliveredAt = null;
        } else if (orderStatus === 'Pending') {
            updateFields.packagingAt = null;
            updateFields.packedAt = null;
            updateFields.shippingAt = null;
            updateFields.deliveredAt = null;
        } else if (orderStatus === 'Packaging') {
            updateFields.packagingAt = new Date();
            updateFields.packedAt = null;
            updateFields.shippingAt = null;
            updateFields.deliveredAt = null;
        } else if (orderStatus === 'Packed') {
            updateFields.packagingAt = Order.sequelize.literal('COALESCE("packagingAt", NOW())');
            updateFields.packedAt = new Date();
            updateFields.shippingAt = null;
            updateFields.deliveredAt = null;
        } else if (orderStatus === 'Shipping') {
            updateFields.packagingAt = Order.sequelize.literal('COALESCE("packagingAt", NOW())');
            updateFields.packedAt = Order.sequelize.literal('COALESCE("packedAt", NOW())');
            updateFields.shippingAt = new Date();
            updateFields.deliveredAt = null;
        } else if (['Delivered', 'Payment Collect', 'Payment Verify'].includes(orderStatus)) {
            updateFields.packagingAt = Order.sequelize.literal('COALESCE("packagingAt", NOW())');
            updateFields.packedAt = Order.sequelize.literal('COALESCE("packedAt", NOW())');
            updateFields.shippingAt = Order.sequelize.literal('COALESCE("shippingAt", NOW())');
            updateFields.deliveredAt = Order.sequelize.literal('COALESCE("deliveredAt", NOW())');
        }
        updateFields.paymentVerifiedAt = orderStatus === 'Payment Verify' ? Order.sequelize.literal('COALESCE("paymentVerifiedAt", NOW())') : null;

        await Order.update(
            updateFields,
            { where: { id: orderIds } }
        );

        // If cancelling, process each order: for shipped orders create SalesReturn (pending), otherwise restore inventory
        if (orderStatus === 'Cancelled' || orderStatus === 'Admin Cancel') {
            const OrderAssignment = Order.sequelize.models.OrderAssignment;
            for (const cancelOrder of ordersToCancel) {
                // Set paymentStatus and dueAmount correctly for this order
                const orderRecord = await Order.findByPk(cancelOrder.id);
                if (orderRecord) {
                    orderRecord.dueAmount = 0;
                    if (orderRecord.paymentStatus === 'Paid' || orderRecord.paymentStatus === 'Partial') {
                        orderRecord.paymentStatus = 'Refunded';
                    } else {
                        orderRecord.paymentStatus = 'Failed';
                    }
                    await orderRecord.save();
                }

                if (!cancelOrder.items || cancelOrder.items.length === 0) continue;

                if (cancelOrder.orderStatus === 'Shipping') {
                    // Create sales returns and remove items
                    const assignment = OrderAssignment ? await OrderAssignment.findOne({ where: { orderId: cancelOrder.id } }) : null;
                    const deliveryBoyId = assignment ? assignment.deliveryBoyId : null;
                    let totalReturn = 0;
                    for (const item of cancelOrder.items) {
                        const returnQty = Number(item.quantity);
                        const returnAmount = Number(item.price) * returnQty;
                        await SalesReturn.create({
                            orderId: cancelOrder.id,
                            userId: cancelOrder.userId,
                            deliveryBoyId,
                            productId: item.productId,
                            variantId: item.variantId,
                            volumeId: item.volumeId || null,
                            quantity: returnQty,
                            price: item.price,
                            returnAmount,
                            reason: 'Cancelled after shipping (Bulk Admin)',
                            status: 'Pending'
                        });
                        totalReturn += returnAmount;
                        await OrderItem.destroy({ where: { id: item.id } });
                    }

                    // Recalculate order totals
                    const remaining = await OrderItem.findAll({ where: { orderId: cancelOrder.id } });
                    let newSubtotal = 0;
                    for (const it of remaining) newSubtotal += Number(it.price) * Number(it.quantity);
                    const orderRecord = await Order.findByPk(cancelOrder.id);
                    orderRecord.totalAmount = roundTotal(newSubtotal + (Number(orderRecord.deliveryCharge) || 0));
                    orderRecord.dueAmount = Math.max(0, orderRecord.dueAmount - totalReturn);
                    await orderRecord.save();
                } else {
                    // Restore inventory stock for all order items & record InventoryTransaction log
                    await restoreOrderStock(cancelOrder.id, req.user?.fullname || req.user?.name || 'Admin');
                }
            }
        }

        // Trigger Push Notifications for bulk status update
        try {
            const updatedOrders = await Order.findAll({
                where: { id: orderIds },
                include: [{ model: User, as: 'user' }]
            });
            for (const order of updatedOrders) {
                if (order.user && order.user.fcmtoken) {
                    const statusLabel = getStatusLabel(orderStatus);
                    const title = `Order Status: ${statusLabel}`;
                    const body = `Hey ${order.user.fullname || 'Customer'}, your order #${order.orderId} status has been updated to ${statusLabel}.`;
                    await sendToDevice(order.user.fcmtoken, title, body, null, { type: 'order', id: String(order.id), orderId: String(order.id) });
                    await Notification.create({
                        title,
                        body,
                        type: 'ORDER',
                        target: String(order.userId),
                        status: 'SENT',
                        clickAction: String(order.id)
                    });
                }
            }
        } catch (pushErr) {
            console.error('[Bulk Update Status Push Error]:', pushErr);
        }

        // Broadcast socket status change for all bulk-updated orders
        try {
            const freshOrders = await Order.findAll({
                where: { id: orderIds },
                include: [
                    {
                        model: User,
                        as: 'user',
                        attributes: ['id', 'fullname', 'number', 'city', 'routeCategoryId'],
                        include: [{ model: BusinessProfile, as: 'businessProfile', attributes: ['shopName', 'shopAddress', 'area'] }]
                    },
                    {
                        model: OrderAssignment,
                        as: 'assignment',
                        include: [{ model: DeliveryBoy, as: 'deliveryBoy', attributes: ['id', 'name', 'phone'] }]
                    }
                ]
            });
            for (const fOrder of freshOrders) {
                broadcastOrderStatusChanged({
                    order: fOrder,
                    oldStatus: null,
                    newStatus: fOrder.orderStatus,
                    routeCategoryId: fOrder.routeCategoryId || fOrder.user?.routeCategoryId,
                    godownId: fOrder.godownId
                });
            }
        } catch (sErr) {
            logger.error(`[Socket Broadcast Error in bulkUpdateOrderStatus]: ${sErr.message}`);
        }

        // Synchronize Party Ledger for all affected users
        try {
            const affectedUserIds = [...new Set((freshOrders || []).map(o => o.userId).filter(Boolean))];
            for (const uId of affectedUserIds) {
                await syncPartyLedger(uId, { forceRebuild: true });
            }
        } catch (lErr) {
            logger.warn(`[Sync Ledger in bulkUpdateOrderStatus]: ${lErr.message}`);
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Orders status updated successfully.");
    } catch (error) {
        logger.error(`[Admin Bulk Update Order Status Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Bulk verify payments and move to Delivered
 * @route   PUT /api/admin/orders/bulk-verify-payments
 * @access  Private (Admin)
 */
export const bulkVerifyPayments = async (req, res) => {
    try {
        const { orderIds, note } = req.body;

        if (!Array.isArray(orderIds) || orderIds.length === 0) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Please provide an array of orderIds.");
        }

        const orders = await Order.findAll({ where: { id: orderIds } });

        for (const order of orders) {
            order.orderStatus = 'Payment Verify';
            order.paymentCollectStatus = 'Verified';
            order.verifiedByAdminId = req.admin?.id || req.user?.id || null;
            order.paymentVerifiedAt = order.paymentVerifiedAt || new Date();
            order.deliveredAt = order.deliveredAt || new Date();

            if (note) {
                const timestamp = new Date().toLocaleString();
                const prefix = `[Payment Verified on ${timestamp}]: `;
                order.notes = order.notes ? `${order.notes}\n${prefix}${note}` : `${prefix}${note}`;
            }

            await order.save();

            // Auto-submit associated unsubmitted payments
            await OrderPayment.update(
                { isSubmitted: true, submittedAt: new Date() },
                { where: { orderId: order.id, isSubmitted: false } }
            );
        }

        // Verified bills enter the Party Ledger balance: save it for every party (closingBalance, bill dues)
        for (const uId of new Set(orders.map(o => o.userId).filter(Boolean))) {
            try {
                await syncPartyLedger(uId, { forceRebuild: true });
            } catch (syncErr) {
                logger.warn(`[Bulk Verify Payments ledger sync warning]: ${syncErr.message}`);
            }
        }

        logActivity(req, {
            module: 'Payment',
            action: 'UPDATE',
            description: `Verified payments for ${orders.length} order(s)`,
            metadata: { orderIds, count: orders.length, note }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Payments verified and orders moved to Delivered successfully.");
    } catch (error) {
        logger.error(`[Admin Bulk Verify Payments Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Comprehensive Payment Verification & Settlement for an Order
 * @route   PUT /api/admin/orders/:id/verify-settlement
 * @access  Private (Admin)
 */
export const verifyAndSettleOrder = async (req, res) => {
    const transaction = await sequelize.transaction();
    try {
        const { id } = req.params;
        const {
            cashAmount = 0,
            onlineAmount = 0,
            couponAmount = 0,
            creditAmount = 0,
            bankAccountId,
            note,
            salesReturns = [],
            previousReturnCredit = 0,
            previousReturnOrderId = null,
            previousSalesReturns = [],
            roundOffAmount = 0,
            advanceJama = 0
        } = req.body;

        const order = await Order.findByPk(id, {
            include: [
                { model: OrderItem, as: 'items' },
                { model: User, as: 'user' }
            ],
            transaction
        });

        if (!order) {
            await transaction.rollback();
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        const parsedCash = parseFloat(cashAmount) || 0;
        const parsedOnline = parseFloat(onlineAmount) || 0;
        const parsedCoupon = parseFloat(couponAmount) || 0;
        const parsedCredit = parseFloat(req.body.dueAmount !== undefined ? req.body.dueAmount : creditAmount) || 0;
        const parsedPrevReturn = parseFloat(previousReturnCredit) || 0;
        let totalReturnDeduction = 0;

        // Party Ledger is the single source for which returns sit on this bill. When the bill's full return
        // amount is sent (Payment Settlement page), returns the ledger already shows on this bill are part of it,
        // so only the rest is recorded here — the same return is never counted twice.
        const isBillReturnTotal = req.body.returnAmount !== undefined && req.body.returnAmount !== null;
        const ledgerBill = await getLedgerBillReturns(order.id, { transaction });
        const ledgerBillReturns = isBillReturnTotal ? ledgerBill.returns : [];
        const returnAmountOf = (r) => parseFloat(r.returnAmount || (parseFloat(r.quantity || 0) * parseFloat(r.price || 0)) || 0);
        // Returns recorded while settling this bill stay on this bill (not rolled to a later bill in the ledger)
        const billReturnDate = ledgerBill.billTime ? { createdAt: ledgerBill.billTime } : {};

        // Process In-Bill Sales Returns (Clean up existing settlement returns to prevent duplicates)
        if (Array.isArray(salesReturns) && salesReturns.length > 0) {
            // Replace this bill's own returns — only those the ledger shows on this bill, never another bill's
            const ownBillReturnIds = ledgerBill.returns.filter(r => r.orderId === order.id).map(r => r.id);
            await SalesReturn.destroy({
                where: ledgerBill.inLedger ? { id: ownBillReturnIds } : { orderId: order.id },
                transaction
            });

            const returnLines = salesReturns
                .map(itemReturn => {
                    const retQty = parseInt(itemReturn.quantity, 10);
                    const retPrice = parseFloat(itemReturn.price) || 0;
                    // Line amount as sent (price can already be the line total), else qty x price
                    const sentAmount = parseFloat(itemReturn.returnAmount) || 0;
                    const lineAmount = sentAmount > 0 ? sentAmount : retQty * retPrice;
                    return { itemReturn, retQty, retPrice, lineAmount, newAmount: lineAmount };
                })
                .filter(line => line.retQty > 0);

            // Returns on this bill linked to another bill / no bill were not removed above: skip that amount,
            // taking it from the last line first (the page adds any difference to the last line)
            let returnAlreadyOnBill = ledgerBillReturns
                .filter(r => r.orderId !== order.id)
                .reduce((sum, r) => sum + returnAmountOf(r), 0);
            for (let i = returnLines.length - 1; i >= 0 && returnAlreadyOnBill > 0.009; i--) {
                const covered = Math.min(returnAlreadyOnBill, returnLines[i].newAmount);
                returnLines[i].newAmount = parseFloat((returnLines[i].newAmount - covered).toFixed(2));
                returnAlreadyOnBill -= covered;
            }

            for (const { itemReturn, retQty, retPrice, lineAmount, newAmount } of returnLines) {
                totalReturnDeduction += lineAmount;
                if (newAmount <= 0) continue;

                const itemPrice = newAmount === retQty * retPrice ? retPrice : parseFloat((newAmount / retQty).toFixed(2));

                const condition = itemReturn.condition === 'DAMAGED' ? 'DAMAGED' : 'GOOD';

                // Ensure valid productId and variantId are present
                let targetProductId = itemReturn.productId;
                let targetVariantId = itemReturn.variantId;

                if ((!targetProductId || !targetVariantId) && order.items && order.items.length > 0) {
                    targetProductId = targetProductId || order.items[0].productId;
                    targetVariantId = targetVariantId || order.items[0].variantId;
                }

                if (!targetProductId || !targetVariantId) {
                    const firstVariant = await ProductVariant.findOne({ transaction });
                    if (firstVariant) {
                        targetProductId = targetProductId || firstVariant.productId;
                        targetVariantId = targetVariantId || firstVariant.id;
                    }
                }

                await SalesReturn.create({
                    orderId: order.id,
                    userId: order.userId,
                    productId: targetProductId,
                    variantId: targetVariantId,
                    quantity: retQty,
                    price: itemPrice,
                    returnAmount: newAmount,
                    condition,
                    status: 'Approved',
                    reason: itemReturn.reason || 'Payment verification in-bill sales return',
                    approvedByAdminId: req.admin?.id || req.user?.id || null,
                    ...billReturnDate
                }, { transaction });

                if (condition === 'GOOD' && targetVariantId) {
                    const variant = await ProductVariant.findByPk(targetVariantId, { transaction });
                    if (variant) {
                        variant.stock = (parseInt(variant.stock, 10) || 0) + retQty;
                        await variant.save({ transaction });
                    }
                }
            }
        }

        // Process Previous Order / Cross-Bill Sales Returns if specified
        if (Array.isArray(previousSalesReturns) && previousSalesReturns.length > 0) {
            const targetPrevOrderId = order.id;
            for (const prevRet of previousSalesReturns) {
                const pQty = parseInt(prevRet.quantity, 10);
                const pPrice = parseFloat(prevRet.price) || 0;
                if (!pQty || pQty <= 0) continue;

                const pDeduction = pQty * pPrice;
                totalReturnDeduction += pDeduction;
                const pCondition = prevRet.condition === 'DAMAGED' ? 'DAMAGED' : 'GOOD';

                await SalesReturn.create({
                    orderId: targetPrevOrderId,
                    userId: order.userId,
                    productId: prevRet.productId,
                    variantId: prevRet.variantId,
                    quantity: pQty,
                    price: pPrice,
                    returnAmount: pDeduction,
                    condition: pCondition,
                    status: 'Approved',
                    reason: prevRet.reason || `Cross-bill return credit adjusted against Order #${order.orderId}`,
                    approvedByAdminId: req.admin?.id || req.user?.id || null
                }, { transaction });

                if (pCondition === 'GOOD' && prevRet.variantId) {
                    const variant = await ProductVariant.findByPk(prevRet.variantId, { transaction });
                    if (variant) {
                        variant.stock = (parseInt(variant.stock, 10) || 0) + pQty;
                        await variant.save({ transaction });
                    }
                }
            }
        }

        // Support direct returnAmount if salesReturns array was empty
        const reqReturnAmt = parseFloat(req.body.returnAmount) || 0;
        if (totalReturnDeduction === 0 && reqReturnAmt > 0) {
            totalReturnDeduction = reqReturnAmt;
            // Nothing was replaced above, so every return the ledger already shows on this bill is part of this amount
            const returnAlreadyOnBill = ledgerBillReturns.reduce((sum, r) => sum + returnAmountOf(r), 0);
            const newReturnAmt = parseFloat(Math.max(0, reqReturnAmt - returnAlreadyOnBill).toFixed(2));
            if (newReturnAmt > 0) {
                const fallbackItem = order.items && order.items.length > 0 ? order.items[0] : null;
                await SalesReturn.create({
                    orderId: order.id,
                    userId: order.userId,
                    productId: fallbackItem?.productId || null,
                    variantId: fallbackItem?.variantId || null,
                    quantity: 1,
                    price: newReturnAmt,
                    returnAmount: newReturnAmt,
                    condition: 'GOOD',
                    status: 'Approved',
                    reason: req.body.returnNote || 'Payment verification sales return',
                    approvedByAdminId: req.admin?.id || req.user?.id || null,
                    ...billReturnDate
                }, { transaction });
            }
        }

        // Update Order Settlement Fields (Bill total stays intact as requested!)
        const finalDue = parseFloat(req.body.dueAmount !== undefined ? req.body.dueAmount : creditAmount) || 0;

        order.orderStatus = 'Payment Verify';
        order.paymentCollectStatus = 'Verified';
        order.paymentVerifiedAt = order.paymentVerifiedAt || new Date();
        order.cashAmount = parsedCash;
        order.onlineAmount = parsedOnline;
        order.creditAmount = finalDue;
        order.dueAmount = finalDue; // Due Amount represents THIS order's unpaid bill due amount (closing amount)
        order.paymentMethod = parsedCoupon > 0 ? (parsedCash > 0 || parsedOnline > 0 ? 'MIXED' : 'COUPON') : (parsedOnline > 0 ? (parsedCash > 0 ? 'MIXED' : 'ONLINE') : (finalDue > 0 ? 'CREDIT' : 'CASH'));
        order.paidAmount = parsedCash + parsedOnline; // Collected amount is actual cash + online collected
        order.paymentStatus = finalDue > 0 ? 'Partial' : 'Paid';
        order.verifiedByAdminId = req.admin?.id || req.user?.id || null;
        if (req.body.pastDueCollected !== undefined && !isNaN(parseFloat(req.body.pastDueCollected))) {
            order.pastDueCollected = parseFloat(req.body.pastDueCollected);
        }
        // If Admin explicitly edited/overrode customer's previous pending dues, update unpaid previous orders
        if (req.body.overridePartyDue !== undefined && req.body.overridePartyDue !== null && !isNaN(parseFloat(req.body.overridePartyDue)) && order.userId) {
            const newTargetPrevDue = Math.max(0, parseFloat(req.body.overridePartyDue));
            const prevUnpaidOrders = await Order.findAll({
                where: {
                    userId: order.userId,
                    id: { [Op.ne]: order.id },
                    orderStatus: { [Op.in]: ['Delivered', 'Payment Collect', 'Payment Verify', 'Completed'] },
                    paymentStatus: { [Op.ne]: 'Paid' }
                },
                order: [['createdAt', 'ASC']],
                transaction
            });

            if (newTargetPrevDue === 0) {
                for (const pOrder of prevUnpaidOrders) {
                    pOrder.dueAmount = 0;
                    pOrder.paidAmount = pOrder.totalAmount;
                    pOrder.paymentStatus = 'Paid';
                    await pOrder.save({ transaction });
                }
            } else if (prevUnpaidOrders.length > 0) {
                let remainingTargetDue = newTargetPrevDue;
                for (const pOrder of prevUnpaidOrders) {
                    const pTotal = parseFloat(pOrder.totalAmount || 0);
                    if (remainingTargetDue <= 0) {
                        pOrder.dueAmount = 0;
                        pOrder.paidAmount = pTotal;
                        pOrder.paymentStatus = 'Paid';
                    } else if (remainingTargetDue >= pTotal) {
                        pOrder.dueAmount = pTotal;
                        pOrder.paidAmount = 0;
                        pOrder.paymentStatus = 'Pending';
                        remainingTargetDue -= pTotal;
                    } else {
                        pOrder.dueAmount = remainingTargetDue;
                        pOrder.paidAmount = Math.max(0, pTotal - remainingTargetDue);
                        pOrder.paymentStatus = 'Partial';
                        remainingTargetDue = 0;
                    }
                    await pOrder.save({ transaction });
                }
            }
        }

        // Calculate Net Collection Required & Overpayment (Jama Credit)
        const parsedAdvanceJama = parseFloat(advanceJama) || 0;
        const orderCouponDisc = parsedCoupon > 0 ? parsedCoupon : (parseFloat(order.couponDiscount || 0));
        const netRequiredBill = Math.max(0, parseFloat(order.totalAmount || 0) - orderCouponDisc - totalReturnDeduction - parsedPrevReturn - parsedAdvanceJama);
        const totalPaidCashOnline = parsedCash + parsedOnline;
        // When there is an unpaid closing due (finalDue > 0), excess jama cannot exist on this bill!
        const parsedJama = finalDue > 0 ? 0 : Math.max(0, totalPaidCashOnline - netRequiredBill);
        const parsedBaki = parsedCredit;

        // If excess payment was collected and there is NO due remaining, credit it to user's Advance Jama balance
        if (parsedJama > 0 && finalDue <= 0 && order.userId) {
            const user = await User.findByPk(order.userId, { transaction });
            if (user) {
                const prevJama = parseFloat(user.advanceJama || 0);
                user.advanceJama = prevJama + parsedJama;
                user.balanceType = 'JAMA';
                const newJama = user.advanceJama;
                await user.save({ transaction });

                await PartyBalanceLog.create({
                    userId: user.id,
                    orderId: order.id,
                    type: 'JAMA',
                    amount: parsedJama,
                    previousBalance: prevJama,
                    newBalance: newJama,
                    note: `Overpayment on Order #${order.orderId || order.id}: +₹${parsedJama.toFixed(2)} added to Advance Jama Balance (Admin Settlement)`,
                    createdByName: req.admin?.name || req.user?.name || 'Admin Settlement'
                }, { transaction });
            }
        } else if (finalDue > 0 && order.userId) {
            // Party has unpaid due (baki): reset any bogus advance jama
            const user = await User.findByPk(order.userId, { transaction });
            if (user && parseFloat(user.advanceJama || 0) > 0) {
                user.advanceJama = 0;
                user.balanceType = 'DUE';
                await user.save({ transaction });
            }
        }

        // If unpaid credit (baki) was kept, record in balance log without mutating user.creditline base limit
        if (parsedCredit > 0 && order.userId) {
            const user = await User.findByPk(order.userId, { transaction });
            if (user) {
                const unpaidOrders = await Order.findAll({
                    where: {
                        userId: user.id,
                        dueAmount: { [Op.gt]: 0 },
                        id: { [Op.ne]: order.id },
                        orderStatus: { [Op.notIn]: ['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'] }
                    },
                    attributes: ['dueAmount'],
                    transaction
                });
                const prevDues = unpaidOrders.reduce((sum, o) => sum + parseFloat(o.dueAmount || 0), 0);
                const baseCredit = parseFloat(user.creditline || 0);
                const prevAvail = Math.max(0, baseCredit - prevDues);
                const newAvail = Math.max(0, prevAvail - parsedCredit);

                await PartyBalanceLog.create({
                    userId: user.id,
                    orderId: order.id,
                    type: 'DUE',
                    amount: parsedCredit,
                    previousBalance: prevAvail,
                    newBalance: newAvail,
                    note: `Credit (Baki) on Order #${order.orderId || order.id}: ₹${parsedCredit.toFixed(2)}. Remaining Available Credit: ₹${newAvail.toFixed(2)}`,
                    createdByName: req.admin?.name || req.user?.name || 'Admin Settlement'
                }, { transaction });
            }
        }

        const timestamp = new Date().toLocaleString();
        let noteStr = `[Verified & Settled on ${timestamp}] Cash: ₹${parsedCash}, Online: ₹${parsedOnline}${orderCouponDisc > 0 ? `, Coupon: ₹${orderCouponDisc}` : ''}, Credit: ₹${parsedCredit}`;
        if (totalReturnDeduction > 0) {
            noteStr += `, In-Bill Return Deduction: ₹${totalReturnDeduction.toFixed(2)}`;
        }
        if (parsedPrevReturn > 0) {
            noteStr += `, Previous Order Return Credit: ₹${parsedPrevReturn.toFixed(2)}`;
        }
        if (parsedAdvanceJama > 0) {
            noteStr += `, Advance Jama Applied: -₹${parsedAdvanceJama.toFixed(2)}`;
        }
        if (parsedJama > 0) {
            noteStr += `, Account Jama (+): ₹${parsedJama.toFixed(2)}`;
        }
        if (parsedBaki > 0) {
            noteStr += `, Account Baki (-): ₹${parsedBaki.toFixed(2)}`;
        }
        if (note) {
            noteStr += `\nNotes: ${note}`;
        }
        order.notes = order.notes ? `${order.notes}\n${noteStr}` : noteStr;

        if (orderCouponDisc > 0) {
            order.couponDiscount = orderCouponDisc.toFixed(2);
        }

        await order.save({ transaction });

        // Clear existing OrderPayment records for this order to record clean verified payment entries
        await OrderPayment.destroy({ where: { orderId: order.id }, transaction });

        const isValidUUID = typeof bankAccountId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bankAccountId);
        const validBankId = isValidUUID ? bankAccountId : null;

        const effectivePaymentDate = order.deliveredAt || order.createdAt || new Date();

        if (parsedCash > 0) {
            await OrderPayment.create({
                orderId: order.id,
                userId: order.userId,
                amount: parsedCash,
                paymentMethod: 'CASH',
                isSubmitted: true,
                submittedAt: effectivePaymentDate,
                createdAt: effectivePaymentDate,
                updatedAt: new Date()
            }, { transaction });
        }

        if (parsedOnline > 0) {
            await OrderPayment.create({
                orderId: order.id,
                userId: order.userId,
                amount: parsedOnline,
                paymentMethod: 'ONLINE',
                bankSettingId: validBankId,
                isSubmitted: true,
                submittedAt: effectivePaymentDate,
                createdAt: effectivePaymentDate,
                updatedAt: new Date()
            }, { transaction });
        }

        if (orderCouponDisc > 0) {
            await OrderPayment.create({
                orderId: order.id,
                userId: order.userId,
                amount: orderCouponDisc,
                paymentMethod: 'COUPON',
                isSubmitted: true,
                submittedAt: effectivePaymentDate,
                createdAt: effectivePaymentDate,
                updatedAt: new Date()
            }, { transaction });
        }

        const totalReturnForPayment = totalReturnDeduction + parsedPrevReturn;
        if (totalReturnForPayment > 0) {
            await OrderPayment.create({
                orderId: order.id,
                userId: order.userId,
                amount: totalReturnForPayment,
                paymentMethod: 'SALES_RETURN',
                isSubmitted: true,
                submittedAt: effectivePaymentDate,
                createdAt: effectivePaymentDate,
                updatedAt: new Date()
            }, { transaction });
        }

        if (parsedCredit > 0) {
            await OrderPayment.create({
                orderId: order.id,
                userId: order.userId,
                amount: parsedCredit,
                paymentMethod: 'CREDIT',
                isSubmitted: true,
                submittedAt: effectivePaymentDate,
                createdAt: effectivePaymentDate,
                updatedAt: new Date()
            }, { transaction });
        }

        // Record Advance Jama usage
        if (parsedAdvanceJama > 0) {
            await OrderPayment.create({
                orderId: order.id,
                userId: order.userId,
                amount: parsedAdvanceJama,
                paymentMethod: 'JAMA_CREDIT',
                isSubmitted: true,
                submittedAt: effectivePaymentDate,
                createdAt: effectivePaymentDate,
                updatedAt: new Date(),
                notes: `Advance Jama deducted from bill (-₹${parsedAdvanceJama.toFixed(2)})`
            }, { transaction });

            // Deduct from user's advanceJama balance
            if (order.userId) {
                const jamaUser = await User.findByPk(order.userId, { transaction });
                if (jamaUser) {
                    const prevJama = parseFloat(jamaUser.advanceJama || 0);
                    const newJama = Math.max(0, prevJama - parsedAdvanceJama);
                    jamaUser.advanceJama = newJama;
                    if (newJama <= 0) jamaUser.balanceType = 'CLEAR';
                    await jamaUser.save({ transaction });

                    await PartyBalanceLog.create({
                        userId: jamaUser.id,
                        orderId: order.id,
                        type: 'JAMA',
                        amount: -parsedAdvanceJama,
                        previousBalance: prevJama,
                        newBalance: newJama,
                        note: `Advance Jama applied on Order #${order.orderId || order.id}: -₹${parsedAdvanceJama.toFixed(2)}. Remaining Jama: ₹${newJama.toFixed(2)} (Admin Settlement)`,
                        createdByName: req.admin?.name || req.user?.name || 'Admin Settlement'
                    }, { transaction });
                }
            }
        }


        await transaction.commit();

        // Sync centralized party ledger & delivery notice for the customer to reflect changes immediately across admin & delivery
        if (order.userId) {
            try {
                await syncPartyLedger(order.userId, { forceRebuild: true });
                await syncPartyDeliveryNotice(order.userId);
                const u = await User.findByPk(order.userId);
                if (u) broadcastUserUpdated(u);
            } catch (syncErr) {
                logger.warn(`[Sync Ledger/Notice Error during Admin Settlement]: ${syncErr.message}`);
            }
        }

        try {
            logActivity(req, {
                module: 'Payment',
                action: 'UPDATE',
                description: `Verified and settled payment for Order #${order.orderId}`,
                metadata: { orderId: order.id, cashAmount: parsedCash, onlineAmount: parsedOnline, creditAmount: parsedCredit, totalReturnDeduction, parsedPrevReturn }
            });
        } catch (logErr) {
            logger.warn(`Activity log skipped during settlement: ${logErr.message}`);
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Payment verified and settled successfully.", order);
    } catch (error) {
        if (transaction && !transaction.finished) {
            await transaction.rollback();
        }
        logger.error(`[Admin Verify & Settle Order Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Settle Past Due Payment for an Order
 * @route   POST /api/admin/orders/:id/settle-due
 * @access  Private (Admin)
 */
export const settlePastDuePayment = async (req, res) => {
    const transaction = await Order.sequelize.transaction();
    try {
        const { id } = req.params;
        const { amount, paymentMethod = 'CASH', bankSettingId, deliveryBoyId, note, paymentDate, backdateToOrderDate = true } = req.body;

        const parsedAmount = parseFloat(amount || 0);
        if (!parsedAmount || parsedAmount <= 0) {
            await transaction.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Please provide a valid payment amount greater than zero.');
        }

        const order = await Order.findByPk(id, {
            include: [
                { model: User, as: 'user' },
                { model: OrderAssignment, as: 'assignment' }
            ],
            transaction
        });

        if (!order) {
            await transaction.rollback();
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Order not found');
        }

        const methodUpper = String(paymentMethod).toUpperCase() === 'ONLINE' ? 'ONLINE' : 'CASH';
        const assignedBoyId = deliveryBoyId || order.assignment?.deliveryBoyId || null;
        const validBankId = methodUpper === 'ONLINE' && bankSettingId ? bankSettingId : null;

        // Determine effective payment date:
        // Default to original order date so today's daily cash count / rojmel is NOT distorted!
        let effectivePaymentDate = new Date();
        if (paymentDate) {
            effectivePaymentDate = new Date(paymentDate);
        } else if (backdateToOrderDate !== false && backdateToOrderDate !== 'false') {
            effectivePaymentDate = new Date(order.deliveredAt || order.createdAt || new Date());
        }

        // 1. Create explicit OrderPayment record with effective date
        await OrderPayment.create({
            orderId: order.id,
            amount: parsedAmount,
            paymentMethod: methodUpper,
            bankSettingId: validBankId,
            deliveryBoyId: assignedBoyId,
            isSubmitted: true,
            submittedAt: effectivePaymentDate,
            createdAt: effectivePaymentDate,
            updatedAt: effectivePaymentDate
        }, { transaction });

        // 2. Update Order amounts
        const currentCredit = parseFloat(order.creditAmount || 0);
        const currentDue = parseFloat(order.dueAmount || currentCredit || 0);
        const newCredit = Math.max(0, currentCredit - parsedAmount);
        const newDue = Math.max(0, currentDue - parsedAmount);
        const newPaid = parseFloat(order.paidAmount || 0) + parsedAmount;

        order.creditAmount = newCredit;
        order.dueAmount = newDue;
        order.paidAmount = newPaid;

        if (newDue <= 0) {
            order.paymentStatus = 'Paid';
        } else {
            order.paymentStatus = 'Partial';
        }

        const timestamp = effectivePaymentDate.toLocaleString('en-IN');
        const auditNote = `[Past Due Cleared on ${timestamp}] Amount: ₹${parsedAmount} (${methodUpper})${note ? ` Notes: ${note}` : ''}`;
        order.notes = order.notes ? `${order.notes}\n${auditNote}` : auditNote;

        await order.save({ transaction });
        await transaction.commit();

        if (order.userId) {
            try {
                await syncPartyLedger(order.userId, { forceRebuild: true });
                await syncPartyDeliveryNotice(order.userId);
                const u = await User.findByPk(order.userId);
                if (u) broadcastUserUpdated(u);
            } catch (syncErr) {
                logger.warn(`[Sync Ledger/Notice Error during Past Due Settlement]: ${syncErr.message}`);
            }
        }

        try {
            logActivity(req, {
                module: 'Payment',
                action: 'UPDATE',
                description: `Settled past due payment of ₹${parsedAmount} for Order #${order.orderId}`,
                metadata: { orderId: order.id, amount: parsedAmount, paymentMethod: methodUpper }
            });
        } catch (logErr) {
            logger.warn(`Activity log skipped during past due settlement: ${logErr.message}`);
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, `Past due payment of ₹${parsedAmount} successfully settled for Order #${order.orderId}`, order);
    } catch (error) {
        if (transaction && !transaction.finished) {
            await transaction.rollback();
        }
        logger.error(`[Admin Settle Past Due Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Get single order details for admin
 * @route   GET /api/admin/orders/:id
 * @access  Private (Admin)
 */
export const getOrderDetails = async (req, res) => {
    try {
        const { id } = req.params;
        if (id === 'check-party-shipping') {
            return checkPartyActiveShipping(req, res);
        }
        const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
        const queryOption = isUUID ? { id } : { orderId: id };

        const order = await Order.findOne({
            where: queryOption,
            include: [
                {
                    model: User,
                    as: 'user',
                    attributes: ['id', 'fullname', 'number', 'city', 'postcode', 'dialcode', 'applevel', 'walletBalance', 'creditline', 'advanceJama', 'balanceType', 'blockcredit', 'deliveryNotice', 'latitude', 'longitude'],
                    include: [
                        {
                            model: BusinessProfile,
                            as: 'businessProfile',
                            attributes: ['id', 'shopName', 'shopNameAlt', 'shopAddress', 'area', 'postcode', 'gstNumber']
                        },
                        {
                            model: CustomLevel,
                            as: 'rewardLevel',
                            attributes: ['id', 'name']
                        },
                        {
                            model: RouteCategory,
                            as: 'routeCategory',
                            attributes: ['id', 'name']
                        }
                    ]
                },
                {
                    model: RouteCategory,
                    as: 'routeCategory',
                    attributes: ['id', 'name']
                },
                {
                    model: OrderItem,
                    as: 'items',
                    include: [
                        {
                            model: Product,
                            as: 'product',
                            attributes: ['id', 'name', 'thumbnail', 'boxNumber', 'mainCategoryId'],
                            include: [{ model: ProductVariant, as: 'variants', attributes: ['id'] }]
                        },
                        {
                            model: ProductVariant,
                            as: 'variant',
                            attributes: ['id', 'volume', 'image', 'innerUnitLabel', 'baseUnitLabel', 'volumeId', 'purchasePrice', 'baseUnitsPerPack', 'sellingVolume', 'extra'],
                            include: [
                                { model: Volume, as: 'innerUnitRef', attributes: ['id', 'name'] },
                                { model: Volume, as: 'baseUnitRef', attributes: ['id', 'name'] },
                                { model: Volume, as: 'volumeRef', attributes: ['id', 'name'] }
                            ]
                        }
                    ]
                },
                {
                    model: OrderAssignment,
                    as: 'assignment',
                    include: [{ model: DeliveryBoy, as: 'deliveryBoy', attributes: ['id', 'name', 'phone', 'vehicleNumber'] }]
                },
                {
                    model: OrderPayment,
                    as: 'payments',
                    attributes: ['id', 'amount', 'paymentMethod', 'isSubmitted', 'submittedAt', 'bankSettingId', 'notes', 'createdAt', 'deliveryBoyId'],
                    include: [
                        {
                            model: BankSetting,
                            as: 'bankAccount',
                            attributes: ['id', 'bankName', 'accountName', 'accountNumber']
                        }
                    ]
                },
                {
                    model: SalesReturn,
                    as: 'returns',
                    include: [
                        { model: Product, as: 'product', attributes: ['id', 'name', 'thumbnail', 'boxNumber', 'mainCategoryId'] },
                        {
                            model: ProductVariant,
                            as: 'variant',
                            attributes: ['id', 'volume', 'image', 'innerUnitLabel', 'baseUnitLabel', 'volumeId', 'extra', 'baseUnitsPerPack', 'sellingVolume'],
                            include: [
                                { model: Volume, as: 'innerUnitRef', attributes: ['id', 'name'] },
                                { model: Volume, as: 'baseUnitRef', attributes: ['id', 'name'] },
                                { model: Volume, as: 'volumeRef', attributes: ['id', 'name'] }
                            ]
                        }
                    ]
                },
                {
                    model: Admin,
                    as: 'creator',
                    required: false,
                    attributes: ['id', 'name', 'role']
                }
            ]
        });

        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        // Resolve deliveryRoundTiming dynamically if not set
        if (order.deliveryMode === 'Round' && order.deliveryRoundId && !order.deliveryRoundTiming) {
            const appSettings = await AppSettings.findOne();
            if (appSettings && Array.isArray(appSettings.deliveryRoundSchedules)) {
                const normalizedSchedules = appSettings.deliveryRoundSchedules.map((round, index) => ({
                    id: round.id || `round_${index + 1}`,
                    ...round
                }));
                const matchedRound = normalizedSchedules.find(r => r.id === order.deliveryRoundId);
                if (matchedRound) {
                    order.setDataValue('deliveryRoundTiming', matchedRound.time || `${matchedRound.start || ''} - ${matchedRound.end || ''}`);
                }
            }
        }

        // [CRITICAL FIX]: For in-flight / active orders (Pending, Packaging, Packed, Shipping),
        // purge any phantom admin balance clear audit payment records so they do not show up as Cash Payments.
        const orderStatusLower = String(order.orderStatus || '').toLowerCase();
        const isInFlight = ['pending', 'packaging', 'packed', 'shipping', 'in transit', 'out for delivery'].includes(orderStatusLower);
        if (isInFlight && Array.isArray(order.payments) && order.payments.length > 0) {
            const phantomIds = [];
            const cleanPayments = order.payments.filter(p => {
                const n = String(p.notes || '').toLowerCase();
                const isPhantom = n.includes('party balance cleared') ||
                    n.includes('due cleared by admin') ||
                    n.includes('advance jama credit by admin') ||
                    n.includes('advance credit adjustment') ||
                    n.includes('order settled in full via admin') ||
                    n.includes('adjusted paid portion');
                if (isPhantom && p.id) phantomIds.push(p.id);
                return !isPhantom;
            });
            if (phantomIds.length > 0) {
                await OrderPayment.destroy({ where: { id: { [Op.in]: phantomIds } } }).catch(() => {});
                order.setDataValue('payments', cleanPayments);
                // Recalculate true financials
                const realPaid = cleanPayments
                    .filter(p => String(p.paymentMethod || '').toUpperCase() !== 'CREDIT')
                    .reduce((s, p) => s + parseFloat(p.amount || 0), 0);
                const tot = parseFloat(order.totalAmount || 0);
                const realDue = Math.max(0, tot - realPaid);
                const realStatus = realPaid >= tot ? 'Paid' : (realPaid > 0 ? 'Partial' : 'Pending');
                await order.update({
                    paidAmount: realPaid,
                    dueAmount: realDue,
                    paymentStatus: realStatus
                }).catch(() => {});
            }
        }

        const adjustedOrder = adjustOrderPayments(order);
        if (adjustedOrder && adjustedOrder.user) {
            const uId = adjustedOrder.userId || adjustedOrder.user?.id;
            let totalCustomerDue = 0;
            let syncedLedger = null;
            try {
                if (uId) {
                    syncedLedger = await syncPartyLedger(uId);
                    const rows = syncedLedger?.ledgerRows || [];
                    const normalizeBillNo = (v) => String(v || '').replace(/^#/, '').replace(/^b-?/i, '').trim().toLowerCase();
                    const targetBill = normalizeBillNo(adjustedOrder.orderId || adjustedOrder.id);
                    const matchedRow = rows.find(r => 
                        (r.orderId && String(r.orderId) === String(adjustedOrder.id)) ||
                        (targetBill && normalizeBillNo(r.billNo) === targetBill)
                    );
                    if (matchedRow) {
                        adjustedOrder.ledgerRow = matchedRow;
                        adjustedOrder.openingBalance = matchedRow.openingBalance;
                        adjustedOrder.closingBalance = matchedRow.closingBalance;
                    } else if (rows.length > 0) {
                        adjustedOrder.openingBalance = parseFloat(rows[rows.length - 1].closingBalance || 0);
                        adjustedOrder.closingBalance = parseFloat(syncedLedger?.closingBalance || 0);
                    } else {
                        const rawInit = parseFloat(syncedLedger?.user?.openingBalance || 0);
                        const initType = String(syncedLedger?.user?.openingBalanceType || 'CR').toUpperCase();
                        adjustedOrder.openingBalance = initType === 'DR' ? -rawInit : rawInit;
                        adjustedOrder.closingBalance = adjustedOrder.openingBalance;
                    }
                    totalCustomerDue = parseFloat(syncedLedger?.user?.currentDue ?? 0);
                }
            } catch (lErr) {
                logger.warn(`[getOrderDetails syncPartyLedger warning]: ${lErr.message}`);
                totalCustomerDue = parseFloat(adjustedOrder.user.closingBalance ?? adjustedOrder.user.currentDue ?? 0);
                if (totalCustomerDue < 0) totalCustomerDue = 0;
            }

            const baseCreditLimit = parseFloat(adjustedOrder.user.creditline || 0);
            const userAdvanceJama = syncedLedger?.user?.advanceJama !== undefined ? syncedLedger.user.advanceJama : parseFloat(adjustedOrder.user.advanceJama || 0);
            const availableCredit = Math.max(0, baseCreditLimit + userAdvanceJama - totalCustomerDue);

            adjustedOrder.user.creditLimit = baseCreditLimit.toFixed(2);
            adjustedOrder.user.baseCreditLimit = baseCreditLimit.toFixed(2);
            adjustedOrder.user.usedCredit = totalCustomerDue.toFixed(2);
            adjustedOrder.user.totalDue = totalCustomerDue.toFixed(2);
            adjustedOrder.user.totalUnpaidDue = totalCustomerDue.toFixed(2);
            adjustedOrder.user.closingBalance = syncedLedger?.user?.closingBalance !== undefined ? syncedLedger.user.closingBalance : adjustedOrder.user.closingBalance;
            adjustedOrder.user.advanceJama = userAdvanceJama;
            adjustedOrder.user.balanceType = syncedLedger?.user?.balanceType || adjustedOrder.user.balanceType;
            adjustedOrder.user.availableCredit = availableCredit.toFixed(2);
            adjustedOrder.user.availableDue = availableCredit.toFixed(2);
            adjustedOrder.user.creditline = availableCredit.toFixed(2);
            adjustedOrder.userCreditline = availableCredit.toFixed(2);
            adjustedOrder.availableCredit = availableCredit.toFixed(2);
            adjustedOrder.availableDue = availableCredit.toFixed(2);
            adjustedOrder.creditLimit = baseCreditLimit.toFixed(2);
            adjustedOrder.baseCreditLimit = baseCreditLimit.toFixed(2);
            adjustedOrder.usedCredit = totalCustomerDue.toFixed(2);
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Order details fetched successfully.", adjustedOrder);
    } catch (error) {
        logger.error(`[Admin Get Order Details Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Generate Invoice PDF
 * @route   GET /api/admin/orders/:id/invoice
 * @access  Private (Admin)
 */
export const downloadInvoice = async (req, res) => {
    try {
        const { id } = req.params;
        const order = await Order.findByPk(id, {
            include: [
                { model: User, as: 'user' },
                {
                    model: OrderItem,
                    as: 'items',
                    include: [
                        {
                            model: Product,
                            as: 'product',
                            include: [{ model: ProductVariant, as: 'variants', attributes: ['id'] }]
                        },
                        { model: ProductVariant, as: 'variant' }
                    ]
                },
                {
                    model: SalesReturn,
                    as: 'returns',
                    include: [
                        {
                            model: Product,
                            as: 'product',
                            include: [{ model: ProductVariant, as: 'variants', attributes: ['id'] }]
                        },
                        { model: ProductVariant, as: 'variant' }
                    ]
                }
            ]
        });

        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        const pdfBuffer = await generateOrderInvoice(order);

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename=Invoice-${order.orderId}.pdf`);
        return res.send(pdfBuffer);
    } catch (error) {
        logger.error(`[Admin Invoice Generation Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Update single order item quantity and price
 * @route   PUT /api/admin/orders/:id/items/:itemId
 * @access  Private (Admin)
 */
export const updateOrderItem = async (req, res) => {
    try {
        const { id, itemId } = req.params;
        const { quantity, price, sellUnit, variantId } = req.body;

        const order = await Order.findByPk(id);
        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        const orderItem = await OrderItem.findOne({
            where: { id: itemId, orderId: order.id }
        });
        if (!orderItem) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order item not found.");
        }

        const oldQuantity = parseFloat(orderItem.quantity || 0);
        const oldSellUnit = orderItem.sellUnit;
        const newQuantity = parseFloat(quantity || 0);
        const newSellUnit = sellUnit || oldSellUnit;
        const oldStockLine = { variantId: orderItem.variantId, quantity: oldQuantity, sellUnit: oldSellUnit };

        let variant = null;
        if (variantId && variantId !== orderItem.variantId) {
            variant = await ProductVariant.findByPk(variantId, {
                include: [
                    { model: Product, as: 'product' },
                    { model: Volume, as: 'volumeRef' },
                    { model: Volume, as: 'baseUnitRef' },
                    { model: Volume, as: 'innerUnitRef' }
                ]
            });
            if (!variant) {
                return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Product variant not found.");
            }
        } else {
            variant = await ProductVariant.findByPk(orderItem.variantId, {
                include: [
                    { model: Product, as: 'product' },
                    { model: Volume, as: 'volumeRef' },
                    { model: Volume, as: 'baseUnitRef' },
                    { model: Volume, as: 'innerUnitRef' }
                ]
            });
        }

        const oldBUPP = parseFloat(orderItem.variantInfo?.baseUnitsPerPack || 1);
        const newBUPP = variant ? parseFloat(variant.baseUnitsPerPack || 1) : oldBUPP;

        // Calculate old and new base units
        const oldBaseUnits = oldSellUnit === 'Inner' ? oldQuantity : oldQuantity * oldBUPP;
        const newBaseUnits = newSellUnit === 'Inner' ? newQuantity : newQuantity * newBUPP;
        const baseUnitsDiff = newBaseUnits - oldBaseUnits;

        orderItem.quantity = newQuantity;
        orderItem.price = parseFloat(price || 0);
        orderItem.sellUnit = newSellUnit;

        if (variant) {
            if (variant.id !== orderItem.variantId) {
                orderItem.variantId = variant.id;
                orderItem.productId = variant.productId;
            }
            orderItem.variantInfo = {
                productName: variant.product?.name || '',
                volume: variant.volume,
                extra: variant.extra || '',
                extraName: variant.extra || '',
                image: variant.image || variant.product?.thumbnail || '',
                innerUnitLabel: variant.innerUnitRef?.name
                    ? (Object.values(variant.innerUnitRef.name)[0] || variant.innerUnitLabel)
                    : variant.innerUnitLabel,
                baseUnitLabel: variant.baseUnitRef?.name
                    ? (Object.values(variant.baseUnitRef.name)[0] || variant.baseUnitLabel)
                    : variant.baseUnitLabel,
                sellingVolume: variant.sellingVolume,
                baseUnitsPerPack: variant.baseUnitsPerPack
            };
        }

        // Save the line and move only the stock difference (Stock Service, same transaction)
        try {
            await sequelize.transaction(async (t) => {
                await orderItem.save({ transaction: t });
                if (baseUnitsDiff !== 0 || oldStockLine.variantId !== orderItem.variantId) {
                    await syncOrderLineStock({
                        order,
                        oldLine: oldStockLine,
                        newLine: { variantId: orderItem.variantId, quantity: newQuantity, sellUnit: newSellUnit },
                        actor: req.user,
                    }, t);
                }
            });
        } catch (stockErr) {
            if (stockErr.name === 'StockError') return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, stockErr.message);
            throw stockErr;
        }

        // Recalculate order totals
        const allItems = await OrderItem.findAll({ where: { orderId: order.id } });
        let calculatedSubtotal = 0;
        for (const item of allItems) {
            calculatedSubtotal += parseFloat(item.price || 0) * parseFloat(item.quantity || 0);
        }

        const deliveryCharge = parseFloat(order.deliveryCharge || 0);
        const newTotalAmount = roundTotal(calculatedSubtotal + deliveryCharge);
        const paidAmount = parseFloat(order.paidAmount || 0);

        order.totalAmount = newTotalAmount;
        order.dueAmount = Math.max(0, newTotalAmount - paidAmount);

        if (paidAmount >= newTotalAmount) {
            order.paymentStatus = 'Paid';
        } else if (paidAmount > 0) {
            order.paymentStatus = 'Partial';
        } else {
            order.paymentStatus = 'Pending';
        }

        await order.save();

        // Trigger Push Notification for item update
        try {
            const user = await User.findByPk(order.userId);
            if (user && user.fcmtoken) {
                const title = 'Order Updated!';
                const body = `Hey ${user.fullname || 'Customer'}, items or prices have been updated in your order #${order.orderId}.`;
                await sendToDevice(user.fcmtoken, title, body, null, { type: 'order', id: String(order.id), orderId: String(order.id) });
                await Notification.create({
                    title,
                    body,
                    type: 'ORDER',
                    target: String(order.userId),
                    status: 'SENT',
                    clickAction: String(order.id)
                });
            }
        } catch (pushErr) {
            console.error('[Update Order Item Push Error]:', pushErr);
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Order item updated successfully.", order);
    } catch (error) {
        logger.error(`[Admin Update Order Item Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Add a new item to an existing order
 * @route   POST /api/admin/orders/:id/items
 * @access  Private (Admin)
 */
export const addOrderItem = async (req, res) => {
    try {
        const { id } = req.params;
        const { variantId, quantity, price, sellUnit } = req.body;

        if (!variantId || !quantity || !price) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "variantId, quantity and price are required.");
        }

        const order = await Order.findByPk(id);
        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        const variant = await ProductVariant.findByPk(variantId, {
            include: [
                { model: Product, as: 'product' },
                { model: Volume, as: 'volumeRef' },
                { model: Volume, as: 'baseUnitRef' },
                { model: Volume, as: 'innerUnitRef' }
            ]
        });
        if (!variant) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Product variant not found.");
        }

        const qty = parseFloat(quantity);
        const unitSell = sellUnit || 'Base';
        const bUPP = parseFloat(variant.baseUnitsPerPack || 1);

        // Build variantInfo snapshot for the order item
        const variantInfo = {
            productName: variant.product?.name || '',
            volume: variant.volume,
            extra: variant.extra || '',
            extraName: variant.extra || '',
            image: variant.image || variant.product?.thumbnail || '',
            innerUnitLabel: variant.innerUnitRef?.name
                ? (Object.values(variant.innerUnitRef.name)[0] || variant.innerUnitLabel)
                : variant.innerUnitLabel,
            baseUnitLabel: variant.baseUnitRef?.name
                ? (Object.values(variant.baseUnitRef.name)[0] || variant.baseUnitLabel)
                : variant.baseUnitLabel,
            sellingVolume: variant.sellingVolume,
            baseUnitsPerPack: variant.baseUnitsPerPack
        };

        // Create the new order item and take its stock out (Stock Service, same transaction)
        let newItem;
        try {
            newItem = await sequelize.transaction(async (t) => {
                const created = await OrderItem.create({
                    orderId: order.id,
                    productId: variant.productId,
                    variantId: variant.id,
                    quantity: qty,
                    price: parseFloat(price),
                    sellUnit: unitSell,
                    variantInfo
                }, { transaction: t });
                await syncOrderLineStock({
                    order,
                    newLine: { variantId: variant.id, quantity: qty, sellUnit: unitSell },
                    actor: req.user,
                }, t);
                return created;
            });
        } catch (stockErr) {
            if (stockErr.name === 'StockError') return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, stockErr.message);
            throw stockErr;
        }

        // Recalculate order totals
        const allItems = await OrderItem.findAll({ where: { orderId: order.id } });
        let calculatedSubtotal = 0;
        for (const item of allItems) {
            calculatedSubtotal += parseFloat(item.price || 0) * parseFloat(item.quantity || 0);
        }

        const deliveryCharge = parseFloat(order.deliveryCharge || 0);
        const newTotalAmount = roundTotal(calculatedSubtotal + deliveryCharge);
        const paidAmount = parseFloat(order.paidAmount || 0);

        order.totalAmount = newTotalAmount;
        order.dueAmount = Math.max(0, newTotalAmount - paidAmount);
        if (paidAmount >= newTotalAmount) order.paymentStatus = 'Paid';
        else if (paidAmount > 0) order.paymentStatus = 'Partial';
        else order.paymentStatus = 'Pending';

        await order.save();

        // Trigger Push Notification for item addition
        try {
            const user = await User.findByPk(order.userId);
            if (user && user.fcmtoken) {
                const title = 'Order Updated!';
                const body = `Hey ${user.fullname || 'Customer'}, new items have been added to your order #${order.orderId}.`;
                await sendToDevice(user.fcmtoken, title, body, null, { type: 'order', id: String(order.id), orderId: String(order.id) });
                await Notification.create({
                    title,
                    body,
                    type: 'ORDER',
                    target: String(order.userId),
                    status: 'SENT',
                    clickAction: String(order.id)
                });
            }
        } catch (pushErr) {
            console.error('[Add Order Item Push Error]:', pushErr);
        }

        logger.info(`[Admin Add Order Item]: Added variant ${variantId} to order ${id}`);
        return sendSuccessResponse(res, HTTP_STATUS.CREATED, "Item added to order successfully.", { item: newItem, order });
    } catch (error) {
        logger.error(`[Admin Add Order Item Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Delete an item from an existing order (qty set to 0)
 * @route   DELETE /api/admin/orders/:id/items/:itemId
 * @access  Private (Admin)
 */
export const deleteOrderItem = async (req, res) => {
    try {
        const { id, itemId } = req.params;

        const order = await Order.findByPk(id);
        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        const orderItem = await OrderItem.findOne({ where: { id: itemId, orderId: order.id } });
        if (!orderItem) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order item not found.");
        }

        const qty = parseFloat(orderItem.quantity || 0);
        const unitSell = orderItem.sellUnit || 'Base';

        // Put this line's stock back (same lots) and remove the line, in one transaction
        await sequelize.transaction(async (t) => {
            await syncOrderLineStock({
                order,
                oldLine: { variantId: orderItem.variantId, quantity: qty, sellUnit: unitSell },
                actor: req.user,
            }, t);
            await orderItem.destroy({ transaction: t });
        });

        // Recalculate order totals
        const allItems = await OrderItem.findAll({ where: { orderId: order.id } });
        let calculatedSubtotal = 0;
        for (const item of allItems) {
            calculatedSubtotal += parseFloat(item.price || 0) * parseFloat(item.quantity || 0);
        }

        const deliveryCharge = parseFloat(order.deliveryCharge || 0);
        const newTotalAmount = roundTotal(calculatedSubtotal + deliveryCharge);
        const paidAmount = parseFloat(order.paidAmount || 0);

        order.totalAmount = newTotalAmount;
        order.dueAmount = Math.max(0, newTotalAmount - paidAmount);
        if (paidAmount >= newTotalAmount) order.paymentStatus = 'Paid';
        else if (paidAmount > 0) order.paymentStatus = 'Partial';
        else order.paymentStatus = 'Pending';

        await order.save();

        // Trigger Push Notification for item deletion
        try {
            const user = await User.findByPk(order.userId);
            if (user && user.fcmtoken) {
                const title = 'Order Updated!';
                const body = `Hey ${user.fullname || 'Customer'}, an item was removed or updated in your order #${order.orderId}.`;
                await sendToDevice(user.fcmtoken, title, body, null, { type: 'order', id: String(order.id), orderId: String(order.id) });
                await Notification.create({
                    title,
                    body,
                    type: 'ORDER',
                    target: String(order.userId),
                    status: 'SENT',
                    clickAction: String(order.id)
                });
            }
        } catch (pushErr) {
            console.error('[Delete Order Item Push Error]:', pushErr);
        }

        logger.info(`[Admin Delete Order Item]: Removed item ${itemId} from order ${id}`);
        return sendSuccessResponse(res, HTTP_STATUS.OK, "Item removed from order successfully.", order);
    } catch (error) {
        logger.error(`[Admin Delete Order Item Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Merge two orders of the same customer
 * @route   POST /api/admin/orders/merge
 * @access  Private (Admin)
 */
export const mergeOrders = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const { sourceOrderId, sourceOrderIds, targetOrderId, targetStatus } = req.body;

        const resolvedSourceOrderIds = sourceOrderIds || (sourceOrderId ? [sourceOrderId] : []);

        if (resolvedSourceOrderIds.length === 0 || !targetOrderId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Source and Target Order IDs are required.");
        }

        if (resolvedSourceOrderIds.includes(targetOrderId)) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Cannot merge an order into itself.");
        }

        // Fetch target order
        const targetOrder = await Order.findByPk(targetOrderId, {
            include: [{ model: OrderItem, as: 'items' }],
            transaction: t
        });

        if (!targetOrder) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Target order not found.");
        }

        let combinedNotes = [targetOrder.notes];
        let newPaidAmount = Number(targetOrder.paidAmount || 0);

        // Verify status of target is mergeable (Pending, Packaging, Packed)
        const allowedStatuses = ['Pending', 'Packaging', 'Packed'];
        if (!allowedStatuses.includes(targetOrder.orderStatus)) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Target order must be in Pending, Packaging, or Packed status.");
        }

        // Loop through each source order and merge it
        for (const sId of resolvedSourceOrderIds) {
            const sourceOrder = await Order.findByPk(sId, {
                include: [{ model: OrderItem, as: 'items' }],
                transaction: t
            });

            if (!sourceOrder) {
                await t.rollback();
                return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, `Source order ${sId} not found.`);
            }

            // Verify they belong to the same customer
            const sameUser = sourceOrder.userId && targetOrder.userId && sourceOrder.userId === targetOrder.userId;
            const sameGuest = !sourceOrder.userId && !targetOrder.userId &&
                sourceOrder.customerName === targetOrder.customerName &&
                sourceOrder.customerNumber === targetOrder.customerNumber;

            if (!sameUser && !sameGuest) {
                await t.rollback();
                return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Orders must belong to the same customer to be merged.");
            }

            if (!allowedStatuses.includes(sourceOrder.orderStatus)) {
                await t.rollback();
                return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Only orders in Pending, Packaging, or Packed status can be merged.");
            }

            // Merge Items
            for (const sourceItem of sourceOrder.items) {
                const { variantId, quantity, price, sellUnit, productId, variantInfo, discount } = sourceItem;

                // Check if item already exists in target order
                const targetItem = targetOrder.items.find(
                    item => item.variantId === variantId && item.sellUnit === sellUnit
                );

                if (targetItem) {
                    const newQty = Number(targetItem.quantity) + Number(quantity);
                    const newDiscount = Number(targetItem.discount || 0) + Number(discount || 0);

                    // Calculate weighted average price to preserve exact amount
                    const newPrice = ((Number(targetItem.price) * Number(targetItem.quantity)) +
                        (Number(price) * Number(quantity))) / newQty;

                    await targetItem.update({
                        quantity: newQty,
                        price: newPrice.toFixed(2),
                        discount: newDiscount.toFixed(2)
                    }, { transaction: t });
                } else {
                    // Change orderId of the source item to target order
                    await sourceItem.update({ orderId: targetOrder.id }, { transaction: t });
                }
            }

            // Combine paid amount and notes
            newPaidAmount += Number(sourceOrder.paidAmount || 0);
            if (sourceOrder.notes) {
                combinedNotes.push(sourceOrder.notes);
            }

            // Delete the source order
            await sourceOrder.destroy({ transaction: t });
        }

        // Recalculate Target Order Totals
        const updatedTargetItems = await OrderItem.findAll({
            where: { orderId: targetOrder.id },
            transaction: t
        });

        let newSubtotal = 0;
        let newTotalDiscount = 0;
        for (const item of updatedTargetItems) {
            newSubtotal += Number(item.price) * Number(item.quantity);
            newTotalDiscount += Number(item.discount || 0) * Number(item.quantity);
        }

        // Fetch settings for delivery charge recalculation
        const settings = await AppSettings.findOne({ transaction: t });
        let newDeliveryCharge = 0;

        // Use target order's delivery mode
        const deliveryMode = targetOrder.deliveryMode || 'Outlet';

        if (settings && newSubtotal < parseFloat(settings.freeDeliveryThreshold)) {
            if (deliveryMode === 'Express') newDeliveryCharge = parseFloat(settings.expressDeliveryCharge || 0);
            else if (deliveryMode === 'Round') newDeliveryCharge = parseFloat(settings.deliveryOnRoundCharge || 0);
        }

        const newTotalAmount = roundTotal(newSubtotal + newDeliveryCharge);
        const newDueAmount = Math.max(0, newTotalAmount - newPaidAmount);

        // Update target order status to targetStatus if provided, otherwise keep target status
        let mergedStatus = targetOrder.orderStatus;
        if (targetStatus && allowedStatuses.includes(targetStatus)) {
            mergedStatus = targetStatus;
        }

        // Update target order
        await targetOrder.update({
            totalAmount: newTotalAmount,
            paidAmount: newPaidAmount,
            dueAmount: newDueAmount,
            discount: newTotalDiscount,
            deliveryCharge: newDeliveryCharge,
            orderStatus: mergedStatus,
            isMerged: true,
            notes: combinedNotes.filter(Boolean).join('\n')
        }, { transaction: t });

        await t.commit();

        // Trigger Push Notification for order merge
        try {
            const user = await User.findByPk(targetOrder.userId);
            if (user && user.fcmtoken) {
                const title = 'Orders Merged!';
                const body = `Hey ${user.fullname || 'Customer'}, your orders have been merged into order #${targetOrder.orderId}.`;
                await sendToDevice(user.fcmtoken, title, body, null, { type: 'order', id: String(targetOrder.id), orderId: String(targetOrder.id) });
                await Notification.create({
                    title,
                    body,
                    type: 'ORDER',
                    target: String(targetOrder.userId),
                    status: 'SENT',
                    clickAction: String(targetOrder.id)
                });
            }
        } catch (pushErr) {
            console.error('[Merge Orders Push Error]:', pushErr);
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, `Orders merged successfully into ${targetOrder.orderId}.`, targetOrder);
    } catch (error) {
        if (t) await t.rollback();
        logger.error(`[Merge Orders Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Get all other orders for the same customer that can be merged
 * @route   GET /api/admin/orders/:id/mergeable
 * @access  Private (Admin)
 */
export const getMergeableOrders = async (req, res) => {
    try {
        const { id } = req.params;
        const order = await Order.findByPk(id);
        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Order not found.");
        }

        const where = {
            id: { [Op.ne]: id },
            orderStatus: { [Op.in]: ['Pending', 'Packaging', 'Packed'] }
        };

        if (order.userId) {
            where.userId = order.userId;
        } else {
            where.userId = null;
            where.customerName = order.customerName;
            where.customerNumber = order.customerNumber;
        }

        const mergeableOrders = await Order.findAll({
            where,
            include: [
                {
                    model: OrderItem,
                    as: 'items',
                    include: [
                        { model: Product, as: 'product', attributes: ['id', 'name', 'thumbnail', 'boxNumber', 'mainCategoryId'] },
                        { model: ProductVariant, as: 'variant', attributes: ['id', 'volume'] }
                    ]
                }
            ],
            order: [['createdAt', 'DESC']]
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Mergeable orders fetched successfully.", mergeableOrders);
    } catch (error) {
        logger.error(`[Get Mergeable Orders Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Get user carts for admin
 * @route   GET /api/admin/orders/user-carts
 * @access  Private (Admin)
 */
export const getUserCarts = async (req, res) => {
    try {
        const { search, godownId, routeCategoryId, page: queryPage, limit: queryLimit } = req.query;
        const page = parseInt(queryPage) || 1;
        const limit = parseInt(queryLimit) || 50;

        const userWhere = {};
        if (godownId && godownId !== 'all' && req.query.all !== 'true' && req.query.allGodowns !== 'true') {
            userWhere.godownId = godownId;
        }
        if (routeCategoryId) {
            userWhere.routeCategoryId = routeCategoryId;
        }

        if (search) {
            const escapedSearch = sequelize.escape(`%${search}%`);
            userWhere[Op.or] = [
                sequelize.literal(`"user"."fullname" ILIKE ${escapedSearch}`),
                sequelize.literal(`"user"."number" ILIKE ${escapedSearch}`),
                sequelize.literal(`"user"."city" ILIKE ${escapedSearch}`),
                sequelize.literal(`"user->businessProfile"."shopName" ILIKE ${escapedSearch}`),
                sequelize.literal(`"user->businessProfile"."shopAddress" ILIKE ${escapedSearch}`),
                sequelize.literal(`"product"."name" ILIKE ${escapedSearch}`)
            ];
        }

        const cartItems = await Cart.findAll({
            include: [
                {
                    model: User,
                    as: 'user',
                    required: true,
                    where: Object.keys(userWhere).length > 0 ? userWhere : undefined,
                    attributes: ['id', 'fullname', 'number', 'city', 'applevel', 'routeCategoryId', 'godownId'],
                    include: [
                        {
                            model: BusinessProfile,
                            as: 'businessProfile',
                            required: false,
                            attributes: ['id', 'shopName', 'shopAddress', 'area', 'postcode']
                        },
                        {
                            model: RouteCategory,
                            as: 'routeCategory',
                            required: false,
                            attributes: ['id', 'name']
                        },
                        {
                            model: Godown,
                            as: 'assignedGodown',
                            required: false,
                            attributes: ['id', 'name']
                        }
                    ]
                },
                {
                    model: Product,
                    as: 'product',
                    required: true,
                    attributes: ['id', 'name', 'thumbnail', 'boxNumber']
                },
                {
                    model: ProductVariant,
                    as: 'variant',
                    required: true,
                    attributes: ['id', 'volume', 'extra', 'image', 'baseUnitLabel', 'innerUnitLabel', 'purchasePrice', 'sellingVolume', 'baseUnitsPerPack'],
                    include: [
                        {
                            model: ProductPricing,
                            as: 'pricings',
                            attributes: ['customLevelId', 'minQty', 'maxQty', 'price', 'mrp']
                        },
                        { model: Volume, as: 'baseUnitRef', attributes: ['id', 'name'] },
                        { model: Volume, as: 'innerUnitRef', attributes: ['id', 'name'] }
                    ]
                }
            ],
            order: [['updatedAt', 'DESC']]
        });

        // Group cart items by User
        const userCartsMap = new Map();

        for (const item of cartItems) {
            const user = item.user;
            if (!user) continue;

            const userId = user.id;
            if (!userCartsMap.has(userId)) {
                userCartsMap.set(userId, {
                    id: userId,
                    userId: userId,
                    user: user,
                    items: [],
                    totalItems: 0,
                    totalQty: 0,
                    totalCartAmount: 0,
                    lastUpdated: item.updatedAt
                });
            }

            const group = userCartsMap.get(userId);
            const variant = item.variant;
            const product = item.product;
            const quantity = Number(item.quantity);
            const userAppLevel = user.applevel;

            // Determine unit price based on pricing tier or purchase price
            let applicablePricing = variant?.pricings?.find(p =>
                p.customLevelId === userAppLevel &&
                quantity >= Number(p.minQty) &&
                (p.maxQty === null || quantity <= Number(p.maxQty))
            );
            if (!applicablePricing) {
                applicablePricing = variant?.pricings?.find(p => p.customLevelId === userAppLevel);
            }
            const unitPrice = applicablePricing ? Number(applicablePricing.price) : Number(variant?.purchasePrice || 0);
            const itemTotal = unitPrice * quantity;

            const rawPName = product?.name;
            const productNameStr = typeof rawPName === 'object' && rawPName !== null
                ? (rawPName.gu || rawPName.en || rawPName.HN || Object.values(rawPName)[0] || 'Product')
                : (rawPName || 'Product');

            group.items.push({
                cartId: item.id,
                productId: product?.id,
                variantId: variant?.id,
                productName: productNameStr,
                thumbnail: variant?.image || product?.thumbnail,
                volumeLabel: variant?.volume,
                extra: variant?.extra,
                baseUnitLabel: variant?.baseUnitRef?.name ? (Object.values(variant.baseUnitRef.name)[0] || variant.baseUnitLabel) : variant?.baseUnitLabel,
                innerUnitLabel: variant?.innerUnitRef?.name ? (Object.values(variant.innerUnitRef.name)[0] || variant.innerUnitLabel) : variant?.innerUnitLabel,
                quantity,
                unitPrice: Number(unitPrice.toFixed(2)),
                totalPrice: Number(itemTotal.toFixed(2)),
                updatedAt: item.updatedAt
            });

            group.totalItems += 1;
            group.totalQty += quantity;
            group.totalCartAmount += itemTotal;
            if (new Date(item.updatedAt) > new Date(group.lastUpdated)) {
                group.lastUpdated = item.updatedAt;
            }
        }

        const allUserCarts = Array.from(userCartsMap.values());
        // Sort user carts by most recent update time
        allUserCarts.sort((a, b) => new Date(b.lastUpdated) - new Date(a.lastUpdated));

        const totalRecords = allUserCarts.length;
        const totalPages = Math.ceil(totalRecords / limit) || 1;
        const startIndex = (page - 1) * limit;
        const paginatedUserCarts = allUserCarts.slice(startIndex, startIndex + limit);

        return sendSuccessResponse(res, HTTP_STATUS.OK, "User carts fetched successfully.", {
            data: paginatedUserCarts,
            totalRecords,
            currentPage: page,
            totalPages,
            limit
        });
    } catch (error) {
        logger.error(`[Get User Carts Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Delete single cart item by Admin
 * @route   DELETE /api/admin/orders/user-carts/:cartId
 * @access  Private (Admin)
 */
export const deleteUserCartItem = async (req, res) => {
    try {
        const { cartId } = req.params;
        const cartItem = await Cart.findByPk(cartId);
        if (!cartItem) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Cart item not found.");
        }
        await cartItem.destroy();
        return sendSuccessResponse(res, HTTP_STATUS.OK, "Cart item removed successfully.");
    } catch (error) {
        logger.error(`[Delete Cart Item Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Clear entire cart of a user by Admin
 * @route   DELETE /api/admin/orders/user-carts/clear/:userId
 * @access  Private (Admin)
 */
export const clearUserCart = async (req, res) => {
    try {
        const { userId } = req.params;
        await Cart.destroy({ where: { userId } });
        return sendSuccessResponse(res, HTTP_STATUS.OK, "User cart cleared successfully.");
    } catch (error) {
        logger.error(`[Clear User Cart Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Get Customer Payments & Stock Reconciliation Report data
 * @route   GET /api/admin/orders/customer-payments-report
 * @access  Private (Admin)
 */
export const getCustomerPaymentsReport = async (req, res) => {
    try {
        const { startDate, endDate, deliveryBoyId, godownId } = req.query;

        const baseWhere = {
            orderStatus: { [Op.notIn]: ['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'] }
        };

        if (godownId && godownId !== 'all' && req.query.all !== 'true' && req.query.allGodowns !== 'true') {
            baseWhere.godownId = godownId;
        }

        // Date range handling (IST +05:30)
        const parseISTDate = (dateStr, isEnd = false) => {
            if (!dateStr) return null;
            if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
                return new Date(`${dateStr}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`);
            }
            const d = new Date(dateStr);
            if (isEnd) d.setHours(23, 59, 59, 999);
            else d.setHours(0, 0, 0, 0);
            return d;
        };

        let startOfDate = parseISTDate(startDate, false);
        let endOfDate = parseISTDate(endDate, true);

        if (!startOfDate || !endOfDate) {
            const now = new Date();
            startOfDate = new Date(now.setHours(0, 0, 0, 0));
            endOfDate = new Date(now.setHours(23, 59, 59, 999));
        }

        // Match date on deliveredAt, else packagingAt (bill date, as in the Party Ledger), or createdAt.
        // updatedAt is not used: any later save (e.g. a Party Ledger sync) changes it, which pulled old bills into today.
        baseWhere[Op.or] = [
            { deliveredAt: { [Op.between]: [startOfDate, endOfDate] } },
            { deliveredAt: null, packagingAt: { [Op.between]: [startOfDate, endOfDate] } },
            { createdAt: { [Op.between]: [startOfDate, endOfDate] } }
        ];

        // Delivery Boy filter
        if (deliveryBoyId) {
            baseWhere['$assignment.deliveryBoyId$'] = deliveryBoyId;
        }

        // 1. Fetch Customer Orders
        const orders = await Order.findAll({
            where: baseWhere,
            include: [
                {
                    model: User,
                    as: 'user',
                    attributes: ['id', 'fullname', 'number'],
                    include: [
                        {
                            model: BusinessProfile,
                            as: 'businessProfile',
                            attributes: ['id', 'shopName', 'shopAddress', 'area', 'postcode']
                        }
                    ]
                },
                {
                    model: OrderItem,
                    as: 'items',
                    include: [
                        { model: Product, as: 'product', attributes: ['id', 'name'] },
                        {
                            model: ProductVariant,
                            as: 'variant',
                            attributes: ['id', 'volume', 'purchasePrice', 'baseUnitsPerPack', 'baseUnitLabel', 'innerUnitLabel'],
                            include: [{ model: Volume, as: 'volumeRef', attributes: ['id', 'name'], required: false }]
                        }
                    ]
                },
                {
                    model: OrderAssignment,
                    as: 'assignment',
                    include: [{ model: DeliveryBoy, as: 'deliveryBoy', attributes: ['id', 'name', 'phone'] }]
                },
                {
                    model: OrderPayment,
                    as: 'payments'
                }
            ],
            order: [['createdAt', 'DESC']]
        });

        // 2. Fetch Outlet Orders (Direct Counter Orders)
        const outletWhere = {
            orderStatus: { [Op.ne]: 'Cancelled' },
            createdAt: { [Op.between]: [startOfDate, endOfDate] }
        };
        if (godownId && godownId !== 'all' && req.query.all !== 'true' && req.query.allGodowns !== 'true') {
            outletWhere.godownId = godownId;
        }

        let outletOrders = [];
        if (!deliveryBoyId || deliveryBoyId === 'all') {
            try {
                outletOrders = await OutletOrder.findAll({
                    where: outletWhere,
                    include: [
                        {
                            model: OutletOrderItem,
                            as: 'items',
                            include: [
                                { model: Product, as: 'product', attributes: ['id', 'name'] },
                                {
                                    model: ProductVariant,
                                    as: 'variant',
                                    attributes: ['id', 'volume', 'purchasePrice', 'baseUnitsPerPack', 'baseUnitLabel', 'innerUnitLabel'],
                                    include: [{ model: Volume, as: 'volumeRef', attributes: ['id', 'name'], required: false }]
                                }
                            ]
                        }
                    ]
                });
            } catch (e) {
                logger.warn(`[Outlet Orders Fetch Warning]: ${e.message}`);
            }
        }

        let customerCash = 0;
        let customerOnline = 0;
        let outletCash = 0;
        let outletOnline = 0;
        let totalPendingDue = 0;
        const pendingShops = [];
        const collectedShops = [];
        const stockMap = new Map();
        const dbSummaryMap = new Map();

        // Helper for volume display (stripping any raw UUIDs)
        const sanitizeText = (str) => {
            if (!str) return '';
            if (typeof str === 'object') {
                str = str.gu || str.en || Object.values(str)[0] || '';
            }
            const text = String(str).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '').trim();
            return text;
        };

        const formatVolumeDisplay = (item) => {
            const vObj = item.variant || item.variantInfo || {};
            let name = '';

            if (vObj.volumeRef && vObj.volumeRef.name) {
                name = sanitizeText(vObj.volumeRef.name);
            }

            if (!name && vObj.volume) {
                name = sanitizeText(vObj.volume);
            }

            if (!name && item.sellVolume) {
                name = sanitizeText(item.sellVolume);
            }

            let unit = sanitizeText(item.sellUnit);
            if (unit === 'Base' || !unit) {
                unit = sanitizeText(vObj.baseUnitLabel) || sanitizeText(vObj.innerUnitLabel) || '';
                if (unit === 'Base') unit = '';
            }

            if (!name || name === '1') {
                return unit || name || 'એકમ';
            }

            if (unit && unit.toLowerCase() !== name.toLowerCase() && !name.toLowerCase().includes(unit.toLowerCase())) {
                return `${name} ${unit}`.trim();
            }

            return name.trim();
        };

        // Process Customer Orders
        orders.forEach(order => {
            const bill = parseFloat(order.totalAmount || 0);
            const shopName = order.user?.businessProfile?.shopName || order.customerName || 'અજ્ઞાત દુકાન';
            const phone = order.user?.number || order.customerNumber || '';

            let orderCash = 0;
            let orderOnline = 0;
            let orderCredit = 0;

            const payments = Array.isArray(order.payments) ? order.payments : [];

            if (payments.length > 0) {
                payments.forEach(p => {
                    const amt = parseFloat(p.amount || 0);
                    const m = String(p.paymentMethod || p.method || p.paymentMode || '').toUpperCase();
                    if (m === 'CASH' || m.includes('ROKAD') || m.includes('રોકડ')) {
                        orderCash += amt;
                    } else if (m === 'CREDIT') {
                        orderCredit += amt;
                    } else if (amt > 0) {
                        orderOnline += amt;
                    }
                });
            } else {
                const paid = parseFloat(order.paidAmount || 0);
                const method = String(order.paymentMethod || '').toLowerCase();

                if (paid > 0) {
                    if (method.includes('online') || method.includes('upi') || method.includes('bank') || method.includes('qr') || method.includes('gpay') || method.includes('paytm') || method.includes('cheque')) {
                        orderOnline = paid;
                    } else {
                        orderCash = paid;
                    }
                } else if (order.paymentStatus === 'Paid') {
                    if (method.includes('online') || method.includes('upi') || method.includes('bank') || method.includes('qr')) {
                        orderOnline = bill;
                    } else {
                        orderCash = bill;
                    }
                }
            }

            const totalRealPaid = orderCash + orderOnline;
            const due = (order.dueAmount !== undefined && order.dueAmount !== null)
                ? parseFloat(order.dueAmount)
                : Math.max(0, bill - totalRealPaid);

            customerCash += orderCash;
            customerOnline += orderOnline;

            // Delivery Boy Breakdown
            const dbObj = order.assignment?.deliveryBoy;
            const dbId = dbObj?.id ? String(dbObj.id) : 'unassigned';
            const dbName = dbObj?.name || 'ડાયરેક્ટ (Unassigned)';

            if (!dbSummaryMap.has(dbId)) {
                dbSummaryMap.set(dbId, {
                    id: dbId,
                    name: dbName,
                    cash: 0,
                    online: 0,
                    credit: 0,
                    totalCollected: 0,
                    totalOrders: 0
                });
            }

            const dbEntry = dbSummaryMap.get(dbId);
            dbEntry.cash += orderCash;
            dbEntry.online += orderOnline;
            dbEntry.credit += due;
            dbEntry.totalCollected = dbEntry.cash + dbEntry.online;
            dbEntry.totalOrders += 1;

            collectedShops.push({
                orderId: order.orderId,
                shopName,
                customerName: order.user?.fullname || order.customerName || '',
                phone,
                deliveryBoyName: dbName,
                totalBill: bill,
                cash: orderCash,
                online: orderOnline,
                credit: due
            });

            if (due > 0.01) {
                totalPendingDue += due;
                pendingShops.push({
                    orderId: order.orderId,
                    shopName,
                    phone,
                    dueAmount: due
                });
            }

            (order.items || []).forEach(item => {
                const pObj = item.product || {};
                const pName = typeof pObj.name === 'object' ? (pObj.name.gu || pObj.name.en || 'Product') : (pObj.name || item.name || 'Product');
                const volumeDisplay = formatVolumeDisplay(item);

                const qty = parseFloat(item.quantity || 0);
                const itemPrice = parseFloat(item.price || 0);
                const sellingAmount = itemPrice * qty;

                const vObj = item.variant || item.variantInfo || {};
                const purchasePrice = parseFloat(vObj.purchasePrice || 0);
                const bUPP = parseFloat(vObj.baseUnitsPerPack || 1);
                let itemPurchaseCost = 0;
                if (item.sellUnit === 'Inner' && bUPP > 0) {
                    itemPurchaseCost = (purchasePrice / bUPP) * qty;
                } else {
                    itemPurchaseCost = purchasePrice * qty;
                }

                const mapKey = `${pName}_${volumeDisplay}`;
                if (stockMap.has(mapKey)) {
                    const existing = stockMap.get(mapKey);
                    existing.qty += qty;
                    existing.sellingAmount += sellingAmount;
                    existing.purchaseCost += itemPurchaseCost;
                } else {
                    stockMap.set(mapKey, {
                        name: pName,
                        volume: volumeDisplay,
                        qty,
                        sellingAmount,
                        purchaseCost: itemPurchaseCost
                    });
                }
            });
        });

        // Process Outlet Orders
        outletOrders.forEach(order => {
            const bill = parseFloat(order.totalAmount || order.grandTotal || 0);
            const paid = parseFloat(order.paidAmount || bill);
            const due = parseFloat(order.dueAmount || 0);

            let payments = Array.isArray(order.payments) ? order.payments : [];
            if (payments.length > 0) {
                payments.forEach(p => {
                    const amt = parseFloat(p.amount || 0);
                    const m = String(p.method || p.paymentMode || '').toLowerCase();
                    if (m.includes('cash') || m.includes('રોકડ')) {
                        outletCash += amt;
                    } else {
                        outletOnline += amt;
                    }
                });
            } else {
                const mode = String(order.paymentMode || 'cash').toLowerCase();
                if (mode.includes('cash') || mode.includes('રોકડ')) {
                    outletCash += paid;
                } else {
                    outletOnline += paid;
                }
            }

            if (due > 0.01) {
                totalPendingDue += due;
            }

            (order.items || []).forEach(item => {
                const pObj = item.product || {};
                const pName = typeof pObj.name === 'object' ? (pObj.name.gu || pObj.name.en || 'Product') : (pObj.name || item.name || 'Product');
                const volumeDisplay = formatVolumeDisplay(item);

                const qty = parseFloat(item.quantity || 0);
                const itemPrice = parseFloat(item.price || 0);
                const sellingAmount = itemPrice * qty;

                const vObj = item.variant || item.variantInfo || {};
                const purchasePrice = parseFloat(vObj.purchasePrice || 0);
                const bUPP = parseFloat(vObj.baseUnitsPerPack || 1);
                let itemPurchaseCost = 0;
                if (item.sellUnit === 'Inner' && bUPP > 0) {
                    itemPurchaseCost = (purchasePrice / bUPP) * qty;
                } else {
                    itemPurchaseCost = purchasePrice * qty;
                }

                const mapKey = `${pName}_${volumeDisplay}`;
                if (stockMap.has(mapKey)) {
                    const existing = stockMap.get(mapKey);
                    existing.qty += qty;
                    existing.sellingAmount += sellingAmount;
                    existing.purchaseCost += itemPurchaseCost;
                } else {
                    stockMap.set(mapKey, {
                        name: pName,
                        volume: volumeDisplay,
                        qty,
                        sellingAmount,
                        purchaseCost: itemPurchaseCost
                    });
                }
            });
        });

        const customerTotal = customerCash + customerOnline;
        const outletTotal = outletCash + outletOnline;
        const grandTotalCash = customerCash + outletCash;
        const grandTotalOnline = customerOnline + outletOnline;
        const totalCollected = customerTotal + outletTotal;

        // Sort stockList by product name so multiple volume items stay grouped together
        const stockList = Array.from(stockMap.values()).sort((a, b) => a.name.localeCompare(b.name, 'gu'));
        const stockSellingTotal = stockList.reduce((sum, i) => sum + i.sellingAmount, 0);
        const stockPurchaseTotal = stockList.reduce((sum, i) => sum + i.purchaseCost, 0);
        const netProfit = stockSellingTotal - stockPurchaseTotal;

        const deliveryBoySummary = Array.from(dbSummaryMap.values());

        return sendSuccessResponse(res, HTTP_STATUS.OK, "Customer payments report fetched successfully", {
            // Customer Payments
            customerCash,
            customerOnline,
            customerTotal,

            // Outlet Orders
            outletCash,
            outletOnline,
            outletTotal,

            // Combined Totals
            grandTotalCash,
            grandTotalOnline,
            totalCollected,
            totalPendingDue,

            // Delivery Boy Wise Summary
            deliveryBoySummary,

            // Shop Wise Collection List
            collectedShops,

            // Pending Shops List
            pendingShops,

            // Stock & Profit
            stockList,
            stockSellingTotal,
            stockPurchaseTotal,
            netProfit,
            totalOrders: orders.length + outletOrders.length
        });
    } catch (error) {
        logger.error(`[Customer Payments Report Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Adjust Party Balance (Due or Jama / Credit) and synchronize all records
 * @route   POST /api/admin/orders/adjust-party-balance
 * @access  Private (Admin)
 */
export const adjustPartyBalance = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const adminEmail = (req.user?.email || '').trim().toLowerCase();
        if (adminEmail !== 'dixitmathukiya75@gmail.com') {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.FORBIDDEN, "તમને હિસાબ બદલવાની પરવાનગી નથી. માત્ર dixitmathukiya75@gmail.com ને જ પરવાનગી છે (Unauthorized to adjust balance).");
        }

        const { userId, orderId, phoneNumber, partyName, shopName, balanceType, amount, note } = req.body;

        if (!userId && !orderId && !phoneNumber) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Either userId, orderId, or phoneNumber is required.");
        }

        const validTypes = ['DUE', 'JAMA', 'CLEAR', 'FIELD_EDIT', 'UPDATE_SETTINGS'];
        const type = String(balanceType || (req.body.fieldEdit ? 'FIELD_EDIT' : '')).toUpperCase();
        if (!validTypes.includes(type)) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, `Invalid balanceType. Must be one of: ${validTypes.join(', ')}`);
        }

        const parsedAmount = Math.max(0, parseFloat(amount || 0));
        if (type !== 'FIELD_EDIT' && type !== 'UPDATE_SETTINGS' && (isNaN(parsedAmount) || parsedAmount < 0)) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "Amount must be a valid number >= 0.");
        }

        // When amount is 0 (or balanceType is CLEAR), reset the party balance and advance Jama to ₹0.00
        const actionType = (type === 'FIELD_EDIT' || type === 'UPDATE_SETTINGS')
            ? type
            : ((type === 'CLEAR' || parsedAmount === 0) ? 'CLEAR' : type);

        const isUUID = (val) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val.trim());

        // 1. Resolve User & Context Order
        let user = null;
        let contextOrder = null;

        if (orderId) {
            const rawOrderId = String(orderId).trim();
            const orderWhere = isUUID(rawOrderId) ? { id: rawOrderId } : { orderId: rawOrderId };
            contextOrder = await Order.findOne({
                where: orderWhere,
                include: [{ model: User, as: 'user', required: false }],
                transaction: t
            });
            if (contextOrder) {
                if (contextOrder.user) {
                    user = contextOrder.user;
                } else if (contextOrder.userId && isUUID(String(contextOrder.userId))) {
                    user = await User.findByPk(contextOrder.userId, { transaction: t });
                }
            }
        }

        if (!user && userId) {
            const rawUserId = String(userId).trim();
            if (isUUID(rawUserId)) {
                user = await User.findByPk(rawUserId, { transaction: t });
            } else {
                user = await User.findOne({
                    where: {
                        [Op.or]: [{ number: rawUserId }, { fullname: rawUserId }]
                    },
                    transaction: t
                });
            }
        }

        // Clean 10-digit phone number resolution
        const cleanPhone = String(phoneNumber || user?.number || contextOrder?.customerNumber || '').replace(/\D/g, '').slice(-10);

        // Find ALL matching users in User table by phone or id
        const userSearchOr = [];
        if (cleanPhone && cleanPhone.length >= 7) {
            userSearchOr.push({ number: { [Op.like]: `%${cleanPhone}` } });
        }
        if (userId && isUUID(String(userId))) {
            userSearchOr.push({ id: String(userId) });
        }
        if (contextOrder?.userId && isUUID(String(contextOrder.userId))) {
            userSearchOr.push({ id: String(contextOrder.userId) });
        }

        const matchedUsers = userSearchOr.length > 0 ? await User.findAll({
            where: { [Op.or]: userSearchOr },
            include: [{ model: BusinessProfile, as: 'businessProfile', required: false }],
            transaction: t
        }) : [];

        if (!user && matchedUsers.length > 0) {
            user = matchedUsers[0];
        }

        const resolvedPartyName = user?.fullname || partyName || contextOrder?.customerName || 'Customer';
        const resolvedShopName = user?.businessProfile?.shopName || shopName || contextOrder?.shopName || resolvedPartyName;
        const previousCreditline = parseFloat(user?.creditline || 0);

        // 2. Collect all party identification parameters
        const partyUserIds = new Set();
        matchedUsers.forEach(u => partyUserIds.add(u.id));
        if (user?.id) partyUserIds.add(user.id);
        if (contextOrder?.userId && isUUID(String(contextOrder.userId))) partyUserIds.add(contextOrder.userId);
        if (userId && isUUID(String(userId))) partyUserIds.add(String(userId));

        const orderWhereOr = [];
        if (partyUserIds.size > 0) {
            orderWhereOr.push({ userId: { [Op.in]: Array.from(partyUserIds) } });
        }
        if (cleanPhone && cleanPhone.length >= 7) {
            orderWhereOr.push({ customerNumber: { [Op.like]: `%${cleanPhone}` } });
        }
        if (contextOrder) {
            orderWhereOr.push({ id: contextOrder.id });
            if (contextOrder.customerName && contextOrder.customerName.trim().length >= 3) {
                orderWhereOr.push({ customerName: { [Op.iLike]: `%${contextOrder.customerName.trim()}%` } });
            }
        }
        if (partyName && String(partyName).trim().length >= 3) {
            orderWhereOr.push({ customerName: { [Op.iLike]: `%${String(partyName).trim()}%` } });
        }
        if (shopName && String(shopName).trim().length >= 3) {
            orderWhereOr.push({ customerName: { [Op.iLike]: `%${String(shopName).trim()}%` } });
        }

        if (orderWhereOr.length === 0 && !user) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, "Party / Customer not found.");
        }

        // Fetch all active non-cancelled orders of this party
        const userOrders = await Order.findAll({
            where: {
                [Op.or]: orderWhereOr,
                orderStatus: { [Op.notIn]: ['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'] }
            },
            include: [
                { model: OrderPayment, as: 'payments', required: false }
            ],
            order: [['createdAt', 'ASC']],
            transaction: t
        });

        // Separate khata / opening balance orders from normal sales orders
        const regularOrders = userOrders.filter(o =>
            !String(o.orderId || '').startsWith('KHATA-') &&
            !(o.notes && String(o.notes).includes('Opening Due / Khata Balance'))
        );
        const khataOrders = userOrders.filter(o =>
            String(o.orderId || '').startsWith('KHATA-') ||
            (o.notes && String(o.notes).includes('Opening Due / Khata Balance'))
        );

        // [CRITICAL FIX]: Strictly separate past delivered/settled orders from in-flight orders!
        // Party balance adjustments (CLEAR / JAMA / DUE) must ONLY apply to past delivered orders and KHATA orders.
        // Current in-flight orders (Pending, Packaging, Packed, Shipping) are active dispatches and must NOT be marked as paid or have phantom cash payments attached!
        const deliveredStatuses = ['delivered', 'payment collect', 'payment verify', 'completed'];
        const pastDeliveredOrders = regularOrders.filter(o =>
            deliveredStatuses.includes(String(o.orderStatus || '').toLowerCase())
        );
        const inFlightOrders = regularOrders.filter(o =>
            !deliveredStatuses.includes(String(o.orderStatus || '').toLowerCase())
        );

        // Clean up any historical phantom payments on in-flight orders for this customer
        for (const ifo of inFlightOrders) {
            await OrderPayment.destroy({
                where: {
                    orderId: ifo.id,
                    [Op.or]: [
                        { notes: { [Op.like]: '%Party balance cleared%' } },
                        { notes: { [Op.like]: '%Due cleared by Admin%' } },
                        { notes: { [Op.like]: '%Advance credit adjustment%' } },
                        { notes: { [Op.like]: '%Cleared past due via Advance Jama%' } },
                        { notes: { [Op.like]: '%Adjusted Paid Portion%' } },
                        { notes: { [Op.like]: '%Order settled in full via Admin adjustment%' } }
                    ]
                },
                transaction: t
            });
            const remainingPayments = await OrderPayment.findAll({
                where: { orderId: ifo.id, paymentMethod: { [Op.ne]: 'CREDIT' } },
                transaction: t
            });
            const realPaid = remainingPayments.reduce((sum, p) => sum + parseFloat(p.amount || 0), 0);
            const tot = parseFloat(ifo.totalAmount || ifo.payableAmount || 0);
            const realDue = Math.max(0, tot - realPaid);
            const realStatus = realPaid >= tot ? 'Paid' : (realPaid > 0 ? 'Partial' : 'Pending');
            await ifo.update({
                paidAmount: realPaid,
                dueAmount: realDue,
                creditAmount: 0,
                paymentStatus: realStatus
            }, { transaction: t });
        }

        let finalCreditline = 0;
        let finalDue = 0;

        // Loggable order ID
        const logOrderId = (contextOrder && isUUID(String(contextOrder.id)))
            ? contextOrder.id
            : (pastDeliveredOrders.length > 0 && isUUID(String(pastDeliveredOrders[pastDeliveredOrders.length - 1].id))
                ? pastDeliveredOrders[pastDeliveredOrders.length - 1].id
                : (regularOrders.length > 0 && isUUID(String(regularOrders[regularOrders.length - 1].id))
                    ? regularOrders[regularOrders.length - 1].id
                    : null));

        if (actionType === 'FIELD_EDIT' || actionType === 'UPDATE_SETTINGS') {
            const updates = {};
            const field = String(req.body.fieldEdit || req.body.field || '').trim();
            const val = parseFloat(req.body.value !== undefined ? req.body.value : req.body.amount);

            if (field === 'baseLimit' || field === 'creditline' || req.body.baseLimit !== undefined) {
                const limitVal = Math.max(0, parseFloat(req.body.baseLimit !== undefined ? req.body.baseLimit : val) || 0);
                updates.creditline = limitVal;
                finalCreditline = limitVal;
            }
            if (field === 'advJama' || field === 'advanceJama' || req.body.advJama !== undefined) {
                const advVal = Math.max(0, parseFloat(req.body.advJama !== undefined ? req.body.advJama : val) || 0);
                updates.advanceJama = advVal;
                if (advVal > 0) updates.balanceType = 'JAMA';
            }
            if (req.body.blockcredit !== undefined) {
                updates.blockcredit = Boolean(req.body.blockcredit);
            }

            if (Object.keys(updates).length > 0) {
                for (const u of matchedUsers) {
                    await u.update(updates, { transaction: t });
                }
                if (user && !matchedUsers.some(u => u.id === user.id)) {
                    await user.update(updates, { transaction: t });
                }
            }

            // If usedDue is being directly set/adjusted
            if (field === 'usedDue' || req.body.usedDue !== undefined) {
                const targetUsedDue = Math.max(0, parseFloat(req.body.usedDue !== undefined ? req.body.usedDue : val) || 0);
                let remainingDue = targetUsedDue;

                if (targetUsedDue === 0) {
                    for (const ko of khataOrders) {
                        await ko.destroy({ transaction: t });
                    }
                }

                const targetOrders = pastDeliveredOrders.length > 0 ? pastDeliveredOrders : regularOrders;
                for (const ord of targetOrders) {
                    const tot = parseFloat(ord.totalAmount || ord.payableAmount || 0);
                    const curPaid = parseFloat(ord.paidAmount || 0);
                    await OrderPayment.destroy({
                        where: { orderId: ord.id, paymentMethod: 'CREDIT' },
                        transaction: t
                    });
                    if (remainingDue > 0) {
                        const assignDue = Math.min(remainingDue, tot);
                        const assignPaid = Math.max(0, tot - assignDue);
                        await ord.update({
                            dueAmount: assignDue,
                            creditAmount: assignDue,
                            paidAmount: assignPaid,
                            paymentStatus: assignDue === 0 ? 'Paid' : (assignPaid === 0 ? 'Pending' : 'Partial'),
                            deliveryNotice: null
                        }, { transaction: t });
                        if (assignDue > 0) {
                            await OrderPayment.create({
                                orderId: ord.id,
                                amount: assignDue,
                                paymentMethod: 'CREDIT',
                                isSubmitted: false,
                                notes: `Adjusted Credit Due: ₹${assignDue}`,
                                createdAt: new Date(),
                                updatedAt: new Date()
                            }, { transaction: t });
                        }
                        remainingDue -= assignDue;
                    } else {
                        const needed = Math.max(0, tot - curPaid);
                        await ord.update({
                            dueAmount: 0,
                            creditAmount: 0,
                            paidAmount: tot,
                            paymentStatus: 'Paid',
                            deliveryNotice: null
                        }, { transaction: t });

                        if (needed > 0.01) {
                            await OrderPayment.create({
                                orderId: ord.id,
                                amount: needed,
                                paymentMethod: 'CASH',
                                isSubmitted: true,
                                submittedAt: new Date(),
                                notes: note ? `Due cleared by Admin: ${note}` : 'Party used due set to ₹0.00 by Admin',
                                createdAt: new Date(),
                                updatedAt: new Date()
                            }, { transaction: t });
                        }
                    }
                }

                if (contextOrder && targetUsedDue === 0) {
                    const tot = parseFloat(contextOrder.totalAmount || contextOrder.payableAmount || 0);
                    await OrderPayment.destroy({
                        where: { orderId: contextOrder.id, paymentMethod: 'CREDIT' },
                        transaction: t
                    });
                    await contextOrder.update({
                        dueAmount: 0,
                        creditAmount: 0,
                        paidAmount: tot,
                        paymentStatus: 'Paid',
                        deliveryNotice: null
                    }, { transaction: t });
                }
            }

            await PartyBalanceLog.create({
                userId: user?.id || null,
                orderId: logOrderId,
                type: 'ADJUSTMENT',
                amount: isNaN(val) ? 0 : val,
                previousBalance: previousCreditline,
                newBalance: parseFloat(updates.creditline ?? previousCreditline),
                note: note || `Admin field edit: ${field} to ₹${val}`,
                createdById: req.user?.id || null,
                createdByName: req.user?.fullname || req.user?.name || 'Admin'
            }, { transaction: t });

            await t.commit();

            // Centralized financials
            const fin = await getCustomerCreditFinancials({ userId: user?.id || userId });

            try {
                if (user) broadcastUserUpdated(user);
                for (const u of matchedUsers) {
                    if (u.id !== user?.id) broadcastUserUpdated(u);
                }
                const io = getIO();
                if (io) {
                    io.emit('party_balance_updated', {
                        userId: user?.id || null,
                        orderId: logOrderId,
                        balanceType: 'FIELD_EDIT',
                        updates,
                        financials: fin
                    });
                }
            } catch (sockErr) {
                logger.warn(`[adjustPartyBalance Socket Warning]: ${sockErr.message}`);
            }

            if (user?.id) {
                try {
                    await syncPartyLedger(user.id, { forceRebuild: true });
                } catch (err) {
                    logger.warn(`[syncPartyLedger Warning]: ${err.message}`);
                }
            }

            return sendSuccessResponse(res, HTTP_STATUS.OK, 'Party payment settings updated successfully', {
                userId: user?.id || null,
                partyName: resolvedPartyName,
                updates,
                financials: fin
            });
        }

        if (actionType === 'CLEAR') {
            // ── CLEAR BALANCE: 0 credit, 0 advanceJama, 0 due on entire khata and all orders ────
            finalCreditline = 0;
            finalDue = 0;
            for (const u of matchedUsers) {
                await u.update({ creditline: 0, advanceJama: 0, balanceType: 'CLEAR' }, { transaction: t });
            }
            if (user && !matchedUsers.some(u => u.id === user.id)) {
                await user.update({ creditline: 0, advanceJama: 0, balanceType: 'CLEAR' }, { transaction: t });
            }

            // 1. Destroy all KHATA- opening orders
            for (const ko of khataOrders) {
                await ko.destroy({ transaction: t });
            }

            // 2. Unconditionally clear dues on past delivered regular orders of this customer
            for (const ord of pastDeliveredOrders) {
                const tot = parseFloat(ord.totalAmount || ord.payableAmount || 0);
                const curPaid = parseFloat(ord.paidAmount || 0);
                const needed = Math.max(0, tot - curPaid);

                // Destroy old CREDIT payment entries so they don't corrupt calculations
                await OrderPayment.destroy({
                    where: { orderId: ord.id, paymentMethod: 'CREDIT' },
                    transaction: t
                });

                await ord.update({
                    dueAmount: 0,
                    creditAmount: 0,
                    paidAmount: tot,
                    paymentStatus: 'Paid',
                    deliveryNotice: null
                }, { transaction: t });

                // Create audit payment record if unpaid difference exists
                if (needed > 0.01) {
                    await OrderPayment.create({
                        orderId: ord.id,
                        amount: needed,
                        paymentMethod: 'CASH',
                        isSubmitted: true,
                        submittedAt: new Date(),
                        notes: note ? `Due cleared by Admin: ${note}` : 'Party balance cleared to ₹0.00 by Admin',
                        createdAt: new Date(),
                        updatedAt: new Date()
                    }, { transaction: t });
                }
            }

            // If contextOrder was not captured in regularOrders or khataOrders, ensure it is also settled
            if (contextOrder && !regularOrders.some(o => o.id === contextOrder.id) && !khataOrders.some(o => o.id === contextOrder.id)) {
                const tot = parseFloat(contextOrder.totalAmount || contextOrder.payableAmount || 0);
                await OrderPayment.destroy({
                    where: { orderId: contextOrder.id, paymentMethod: 'CREDIT' },
                    transaction: t
                });
                await contextOrder.update({
                    dueAmount: 0,
                    creditAmount: 0,
                    paidAmount: tot,
                    paymentStatus: 'Paid',
                    deliveryNotice: null
                }, { transaction: t });
            }

            await PartyBalanceLog.create({
                userId: user?.id || null,
                orderId: logOrderId,
                type: 'CLEAR',
                amount: 0,
                previousBalance: previousCreditline,
                newBalance: 0,
                note: note || `Party balance cleared to ₹0.00 (${resolvedShopName}) by Admin`,
                createdById: req.user?.id || null,
                createdByName: req.user?.fullname || req.user?.name || 'Admin'
            }, { transaction: t });

        } else if (actionType === 'JAMA') {
            // ── ADVANCE JAMA: Add advance credit, clear all past dues ────────────
            finalCreditline = 0;
            finalDue = 0;
            for (const u of matchedUsers) {
                await u.update({ creditline: 0, advanceJama: parsedAmount, balanceType: 'JAMA' }, { transaction: t });
            }
            if (user && !matchedUsers.some(u => u.id === user.id)) {
                await user.update({ creditline: 0, advanceJama: parsedAmount, balanceType: 'JAMA' }, { transaction: t });
            }

            // Destroy all KHATA- opening balance orders
            for (const ko of khataOrders) {
                await ko.destroy({ transaction: t });
            }

            // Clear dues on past delivered regular orders
            for (const ord of pastDeliveredOrders) {
                const tot = parseFloat(ord.totalAmount || ord.payableAmount || 0);
                const curPaid = parseFloat(ord.paidAmount || 0);
                const needed = Math.max(0, tot - curPaid);

                // Destroy old CREDIT payment entries
                await OrderPayment.destroy({
                    where: { orderId: ord.id, paymentMethod: 'CREDIT' },
                    transaction: t
                });

                await ord.update({
                    dueAmount: 0,
                    creditAmount: 0,
                    paidAmount: tot,
                    paymentStatus: 'Paid',
                    deliveryNotice: null
                }, { transaction: t });

                if (needed > 0.01) {
                    await OrderPayment.create({
                        orderId: ord.id,
                        amount: needed,
                        paymentMethod: 'CASH',
                        isSubmitted: true,
                        submittedAt: new Date(),
                        notes: note ? `Advance credit adjustment: ${note}` : 'Cleared past due via Advance Jama Credit by Admin',
                        createdAt: new Date(),
                        updatedAt: new Date()
                    }, { transaction: t });
                }
            }

            // If contextOrder was not captured in regularOrders or khataOrders, ensure it is also settled
            if (contextOrder && !regularOrders.some(o => o.id === contextOrder.id) && !khataOrders.some(o => o.id === contextOrder.id)) {
                const tot = parseFloat(contextOrder.totalAmount || contextOrder.payableAmount || 0);
                await OrderPayment.destroy({
                    where: { orderId: contextOrder.id, paymentMethod: 'CREDIT' },
                    transaction: t
                });
                await contextOrder.update({
                    dueAmount: 0,
                    creditAmount: 0,
                    paidAmount: tot,
                    paymentStatus: 'Paid',
                    deliveryNotice: null
                }, { transaction: t });
            }

            await PartyBalanceLog.create({
                userId: user?.id || null,
                orderId: logOrderId,
                type: 'JAMA',
                amount: parsedAmount,
                previousBalance: previousCreditline,
                newBalance: parsedAmount,
                note: note || `Advance credit set to +₹${parsedAmount} (${resolvedShopName}) by Admin`,
                createdById: req.user?.id || null,
                createdByName: req.user?.fullname || req.user?.name || 'Admin'
            }, { transaction: t });

        } else if (actionType === 'DUE') {
            // ── CUSTOMER DUE: Reconcile all orders to match exact target due ─────
            // IMPORTANT: Do NOT overwrite user.creditline (which is the BASE credit limit set by admin)
            // Only update balanceType and clear any advance jama
            finalCreditline = parseFloat(user?.creditline || 0); // preserve existing base limit
            finalDue = parsedAmount;
            for (const u of matchedUsers) {
                await u.update({ advanceJama: 0, balanceType: 'DUE' }, { transaction: t });
            }
            if (user && !matchedUsers.some(u => u.id === user.id)) {
                await user.update({ advanceJama: 0, balanceType: 'DUE' }, { transaction: t });
            }

            let remainingDue = parsedAmount;

            // Reconcile past delivered regular orders: orders receive due up to parsedAmount; any orders beyond that become Paid!
            for (const ord of pastDeliveredOrders) {
                const tot = parseFloat(ord.totalAmount || ord.payableAmount || 0);

                // Destroy old CREDIT payment entries
                await OrderPayment.destroy({
                    where: { orderId: ord.id, paymentMethod: 'CREDIT' },
                    transaction: t
                });

                if (remainingDue > 0) {
                    const assignDue = Math.min(remainingDue, tot);
                    const assignPaid = Math.max(0, tot - assignDue);
                    await ord.update({
                        dueAmount: assignDue,
                        creditAmount: assignDue,
                        paidAmount: assignPaid,
                        paymentStatus: assignDue === 0 ? 'Paid' : (assignPaid === 0 ? 'Pending' : 'Partial'),
                        deliveryNotice: null
                    }, { transaction: t });

                    if (assignDue > 0) {
                        await OrderPayment.create({
                            orderId: ord.id,
                            amount: assignDue,
                            paymentMethod: 'CREDIT',
                            isSubmitted: false,
                            notes: `Adjusted Credit Due: ₹${assignDue}`,
                            createdAt: new Date(),
                            updatedAt: new Date()
                        }, { transaction: t });
                    }
                    if (assignPaid > 0) {
                        await OrderPayment.create({
                            orderId: ord.id,
                            amount: assignPaid,
                            paymentMethod: 'CASH',
                            isSubmitted: true,
                            submittedAt: new Date(),
                            notes: `Adjusted Paid Portion: ₹${assignPaid}`,
                            createdAt: new Date(),
                            updatedAt: new Date()
                        }, { transaction: t });
                    }
                    remainingDue -= assignDue;
                } else {
                    await ord.update({
                        dueAmount: 0,
                        creditAmount: 0,
                        paidAmount: tot,
                        paymentStatus: 'Paid',
                        deliveryNotice: null
                    }, { transaction: t });

                    await OrderPayment.create({
                        orderId: ord.id,
                        amount: tot,
                        paymentMethod: 'CASH',
                        isSubmitted: true,
                        submittedAt: new Date(),
                        notes: 'Order settled in full via Admin adjustment',
                        createdAt: new Date(),
                        updatedAt: new Date()
                    }, { transaction: t });
                }
            }

            if (remainingDue > 0) {
                // If regular orders could not absorb the entire target due (opening balance exists)
                let existingKhataOrder = khataOrders[0] || null;
                if (existingKhataOrder) {
                    await existingKhataOrder.update({
                        totalAmount: remainingDue,
                        dueAmount: remainingDue,
                        creditAmount: remainingDue,
                        paidAmount: 0,
                        paymentStatus: 'Pending',
                        orderStatus: 'Delivered',
                        paymentMethod: 'CREDIT',
                        notes: note ? `Opening Due / Khata Balance: ${note}` : 'Opening Due / Khata Balance (જૂની ખાતાવહી બાકી)'
                    }, { transaction: t });
                    // Destroy any duplicate khata orders
                    for (let k = 1; k < khataOrders.length; k++) {
                        await khataOrders[k].destroy({ transaction: t });
                    }
                } else {
                    const phoneSuffix = cleanPhone || Math.floor(100000 + Math.random() * 900000);
                    const randomSalt = Math.floor(100 + Math.random() * 900);
                    const khataOrderId = `KHATA-${phoneSuffix}-${randomSalt}`;
                    let earliestTime = Date.now();
                    if (userOrders.length > 0 && userOrders[0].createdAt) {
                        earliestTime = new Date(userOrders[0].createdAt).getTime() - 60000;
                    }

                    await Order.create({
                        orderId: khataOrderId,
                        userId: user?.id || null,
                        saleType: 'Direct',
                        customerName: resolvedPartyName,
                        customerNumber: cleanPhone || contextOrder?.customerNumber || null,
                        totalAmount: remainingDue,
                        dueAmount: remainingDue,
                        creditAmount: remainingDue,
                        paidAmount: 0,
                        paymentStatus: 'Pending',
                        paymentCollectStatus: 'N/A',
                        orderStatus: 'Delivered',
                        paymentMethod: 'CREDIT',
                        deliveryMode: 'Round',
                        notes: note ? `Opening Due / Khata Balance: ${note}` : 'Opening Due / Khata Balance (જૂની ખાતાવહી બાકી)',
                        createdAt: new Date(earliestTime),
                        godownId: user?.godownId || contextOrder?.godownId || null,
                        createdByAdminId: req.user?.id || null
                    }, { transaction: t });
                }
            } else {
                // Regular orders absorbed all due; destroy leftover khata orders
                for (const ko of khataOrders) {
                    await ko.destroy({ transaction: t });
                }
            }

            await PartyBalanceLog.create({
                userId: user?.id || null,
                orderId: logOrderId,
                type: 'BAKI',
                amount: parsedAmount,
                previousBalance: previousCreditline,
                newBalance: parsedAmount,
                note: note || `Party due set to ₹${parsedAmount} (${resolvedShopName}) by Admin`,
                createdById: req.user?.id || null,
                createdByName: req.user?.fullname || req.user?.name || 'Admin'
            }, { transaction: t });
        }

        await t.commit();

        // Broadcast user update & order update via socket so Delivery App & Admin Panels update in real-time
        try {
            if (user) {
                broadcastUserUpdated(user);
            }
            for (const u of matchedUsers) {
                if (u.id !== user?.id) {
                    broadcastUserUpdated(u);
                }
            }
            const io = getIO();
            if (io) {
                io.emit('party_balance_updated', {
                    userId: user?.id || null,
                    orderId: logOrderId,
                    balanceType: actionType,
                    amount: parsedAmount,
                    finalCreditline,
                    finalDue
                });
                if (logOrderId) {
                    io.to('admin_orders').emit('order:status_changed', {
                        id: logOrderId,
                        orderId: contextOrder?.orderId || null,
                        type: 'PARTY_BALANCE_ADJUSTED'
                    });
                }
            }
        } catch (socketErr) {
            logger.warn(`[adjustPartyBalance Socket Warning]: ${socketErr.message}`);
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, `Party balance updated successfully to ${actionType === 'CLEAR' ? '₹0.00 (Clear)' : (actionType === 'JAMA' ? `+₹${parsedAmount.toFixed(2)} (Jama)` : `₹${finalDue.toFixed(2)} (Due)`)}`, {
            userId: user?.id || null,
            partyName: resolvedPartyName,
            balanceType: actionType,
            userCreditline: finalCreditline,
            advanceJama: actionType === 'JAMA' ? parsedAmount : 0,
            previousUnpaidDue: finalDue
        });

    } catch (error) {
        if (t && !t.finished) {
            await t.rollback();
        }
        logger.error(`[Adjust Party Balance Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, error.message);
    }
};

/**
 * @desc    Scan barcode and move order to Packed status
 * @route   POST /api/admin/orders/scan-pack
 * @access  Private (Admin)
 */
export const scanAndPackOrder = async (req, res) => {
    try {
        const { orderId } = req.body;
        if (!orderId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, "ઓર્ડર ID જરૂરી છે (Order ID is required).");
        }

        const cleanId = String(orderId).replace(/^[#\s]+|[#\s]+$/g, '').trim();
        const isUuid = /^[0-9a-fA-F-]{36}$/.test(cleanId);

        const order = await Order.findOne({
            where: isUuid ? { id: cleanId } : { orderId: cleanId },
            include: [
                {
                    model: User,
                    as: 'user',
                    attributes: ['id', 'fullname', 'number'],
                    include: [
                        {
                            model: BusinessProfile,
                            as: 'businessProfile',
                            attributes: ['shopName']
                        }
                    ]
                }
            ]
        });

        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, `ઓર્ડર #${cleanId} સિસ્ટમમાં મળ્યો નથી.`);
        }

        const shopName = order.user?.businessProfile?.shopName || order.customerName || order.user?.fullname || '-';

        // Check if already cancelled
        if (['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'].includes(order.orderStatus)) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, `ઓર્ડર #${order.orderId} (${shopName}) કેન્સલ થયેલ છે, તેને Packed કરી શકાતો નથી.`);
        }

        // Check if downstream (e.g. Delivered)
        if (['Delivered', 'Payment Collect', 'Payment Verify'].includes(order.orderStatus)) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, `ઓર્ડર #${order.orderId} (${shopName}) પહેલેથી જ ${order.orderStatus} સ્ટેટસમાં છે.`);
        }

        const previousStatus = order.orderStatus;

        // Update to Packed
        order.orderStatus = 'Packed';
        order.packagingAt = order.packagingAt || new Date();
        order.packedAt = new Date();
        order.shippingAt = null;
        order.deliveredAt = null;
        await order.save();

        try {
            await logActivity(req, 'UPDATE', 'Order', order.id, `Order #${order.orderId} moved from ${previousStatus} to Packed via Barcode Scan.`);
        } catch (_) { }

        // Emit real-time update to admin socket room
        try {
            const io = getIO();
            if (io) {
                io.to('admin_notifications').emit('order_updated', { id: order.id, status: 'Packed' });
            }
        } catch (_) { }

        return sendSuccessResponse(res, HTTP_STATUS.OK, `ઓર્ડર #${order.orderId} (${shopName}) સફળતાપૂર્વક Packed થઈ ગયો છે.`, {
            id: order.id,
            orderId: order.orderId,
            customerName: shopName,
            orderStatus: order.orderStatus,
            previousStatus,
            packedAt: order.packedAt,
            grandTotal: order.payableAmount || order.totalAmount || order.grandTotal
        });
    } catch (error) {
        logger.error(`[Scan and Pack Order Error]: ${error.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, "ઓર્ડર પેક કરવામાં ભૂલ આવી.", error.message);
    }
};

export const resolvePartyNotice = async (req, res) => {
    try {
        const { orderId, userId } = req.body;
        await clearOrderDeliveryNotice({ orderId, userId });
        logger.info(`[Admin Resolve Party Notice]: Notice cleared centrally for orderId: ${orderId}, userId: ${userId}`);
        return sendSuccessResponse(res, HTTP_STATUS.OK, "Party notice resolved successfully.");
    } catch (err) {
        logger.error(`[Resolve Party Notice Error]: ${err.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, "Failed to resolve party notice.", err.message);
    }
};
/**
 * @desc    Get Party Ledger History + Current Balance Breakdown
 * @route   GET /api/admin/orders/party/:userId/ledger
 * @access  Private (Admin - dixitmathukiya75@gmail.com only)
 */
export const getPartyLedger = async (req, res) => {
    try {
        const adminEmail = (req.user?.email || '').trim().toLowerCase();
        if (adminEmail !== 'dixitmathukiya75@gmail.com') {
            return sendErrorResponse(res, HTTP_STATUS.FORBIDDEN, 'Access denied. Only authorized admin can view party ledger.');
        }

        const { userId } = req.params;
        if (!userId) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'userId is required.');
        }

        // Fetch party user details with balance fields
        const user = await User.findByPk(userId, {
            attributes: ['id', 'fullname', 'number', 'email', 'creditline', 'advanceJama', 'balanceType', 'blockcredit'],
            include: [{
                model: BusinessProfile,
                as: 'businessProfile',
                required: false,
                attributes: ['shopName', 'shopNameAlt', 'shopAddress', 'area']
            }]
        });

        if (!user) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Party not found.');
        }

        // Centralized financial settlement numbers (Single Source of Truth)
        const financials = await getCustomerCreditFinancials({ userId, user });

        // Accurate double-entry ledger calculation from partyLedger.service
        let ledgerResult = null;
        try {
            ledgerResult = await getPartyLedgerFromService(userId, {
                startDate: req.query.startDate,
                endDate: req.query.endDate,
                search: req.query.search,
                refresh: true
            });
        } catch (lErr) {
            logger.warn(`[getPartyLedgerService Warning]: ${lErr.message}`);
        }

        const entries = (ledgerResult?.entries || []).map(e => ({
            id: e.id,
            voucherNo: e.voucherNo,
            voucherType: e.voucherType,
            date: e.date,
            particulars: e.particulars,
            debit: parseFloat(e.debit || 0),
            credit: parseFloat(e.credit || 0),
            runningBalance: parseFloat(e.runningBalance || 0),
            paymentMethod: e.paymentMethod,
            bankName: e.bankName,
            referenceId: e.referenceId,
            note: e.note,
            createdAt: e.createdAt,
        }));

        const closingBalance = ledgerResult?.summary?.closingBalance ?? (financials.advanceJama > 0 ? financials.advanceJama : -financials.totalPendingDue);

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Party ledger fetched successfully.', {
            user: {
                id: user.id,
                fullname: user.fullname,
                number: user.number,
                email: user.email,
                shopName: user.businessProfile?.shopName || user.businessProfile?.shopNameAlt || user.fullname,
                shopAddress: user.businessProfile?.shopAddress || '',
                area: user.businessProfile?.area || '',
                // Centralized finance breakdown
                baseCreditLimit: financials.baseCreditLimit,
                creditline: financials.baseCreditLimit,
                usedCredit: financials.usedCredit,
                usedDue: financials.usedCredit,
                advanceJama: financials.advanceJama,
                totalPendingDue: financials.totalPendingDue,
                totalDue: financials.totalPendingDue,
                availableCredit: financials.availableCredit,
                balanceType: user.balanceType || (financials.advanceJama > 0 ? 'JAMA' : 'DUE'),
                blockcredit: user.blockcredit || false,
            },
            summary: ledgerResult?.summary || {
                openingBalance: 0,
                totalDebit: entries.reduce((s, e) => s + e.debit, 0),
                totalCredit: entries.reduce((s, e) => s + e.credit, 0),
                closingBalance
            },
            ledger: entries,
            closingBalance,
            totalEntries: entries.length,
        });
    } catch (err) {
        logger.error(`[getPartyLedger] Error: ${err.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to fetch party ledger.', err.message);
    }
};

/**
 * @desc Check if a customer/party has any active order currently in Shipping or Payment Collect
 * @route GET /api/admin/orders/check-party-shipping
 * @access Private (Admin)
 */
export const checkPartyActiveShipping = async (req, res) => {
    try {
        const { userId, customerPhone, customerName, excludeOrderId } = req.query;

        // 1. Gather all party identifiers (userIds, phone variations, shop names, customer names)
        const userIds = new Set();
        const phoneNumbers = new Set();
        const cleanPhones = new Set();
        const names = new Set();

        if (userId && String(userId).trim()) userIds.add(String(userId).trim());
        if (customerPhone && String(customerPhone).trim()) {
            phoneNumbers.add(String(customerPhone).trim());
            const clean = String(customerPhone).replace(/\D/g, '').slice(-10);
            if (clean && clean.length >= 7) cleanPhones.add(clean);
        }
        if (customerName && String(customerName).trim().length >= 3) {
            names.add(String(customerName).trim());
        }

        // If we have a userId, fetch the User record to get all their known numbers and names
        if (userId) {
            try {
                const userObj = await User.findByPk(userId, {
                    include: [{ model: BusinessProfile, as: 'businessProfile' }]
                });
                if (userObj) {
                    if (userObj.number) {
                        phoneNumbers.add(String(userObj.number).trim());
                        const clean = String(userObj.number).replace(/\D/g, '').slice(-10);
                        if (clean && clean.length >= 7) cleanPhones.add(clean);
                    }
                    if (userObj.phone) {
                        phoneNumbers.add(String(userObj.phone).trim());
                        const clean = String(userObj.phone).replace(/\D/g, '').slice(-10);
                        if (clean && clean.length >= 7) cleanPhones.add(clean);
                    }
                    if (userObj.fullname && userObj.fullname.trim().length >= 3) {
                        names.add(userObj.fullname.trim());
                    }
                    const shop = userObj.businessProfile?.shopName || userObj.businessProfile?.shopNameAlt;
                    if (shop && shop.trim().length >= 3) {
                        names.add(shop.trim());
                    }
                }
            } catch (uErr) {
                logger.warn(`[checkPartyActiveShipping] Could not fetch user details: ${uErr.message}`);
            }
        }

        // If we have clean phone but no user record yet, try to find user by phone to expand identifiers
        if (cleanPhones.size > 0 && userIds.size === 0) {
            try {
                for (const cp of cleanPhones) {
                    const matchedUser = await User.findOne({
                        where: {
                            [Op.or]: [
                                { number: { [Op.like]: `%${cp}` } },
                                { phone: { [Op.like]: `%${cp}` } }
                            ]
                        },
                        include: [{ model: BusinessProfile, as: 'businessProfile' }]
                    });
                    if (matchedUser) {
                        userIds.add(String(matchedUser.id));
                        if (matchedUser.fullname && matchedUser.fullname.trim().length >= 3) names.add(matchedUser.fullname.trim());
                        const shop = matchedUser.businessProfile?.shopName || matchedUser.businessProfile?.shopNameAlt;
                        if (shop && shop.trim().length >= 3) names.add(shop.trim());
                    }
                }
            } catch (err) {
                // ignore
            }
        }

        if (userIds.size === 0 && phoneNumbers.size === 0 && cleanPhones.size === 0 && names.size === 0) {
            return sendSuccessResponse(res, HTTP_STATUS.OK, 'OK', { hasActiveShipping: false });
        }

        // 2. Build Op.or conditions to match ANY order belonging to this party
        const partyConditions = [];

        if (userIds.size > 0) {
            partyConditions.push({ userId: { [Op.in]: Array.from(userIds) } });
        }

        for (const phone of phoneNumbers) {
            partyConditions.push({ customerNumber: phone });
        }

        for (const cp of cleanPhones) {
            partyConditions.push({ customerNumber: { [Op.like]: `%${cp}%` } });
        }

        for (const name of names) {
            partyConditions.push({ customerName: { [Op.iLike]: `%${name}%` } });
        }

        // 3. Statuses that represent active shipping / unverified delivery cycle
        const activeStatuses = ['Shipping', 'Shipped', 'Payment Collect'];

        const whereClause = {
            orderStatus: { [Op.in]: activeStatuses },
            [Op.or]: partyConditions
        };

        if (excludeOrderId) {
            whereClause[Op.and] = [
                { id: { [Op.ne]: excludeOrderId } },
                { orderId: { [Op.ne]: excludeOrderId } }
            ];
        }

        const activeOrder = await Order.findOne({
            where: whereClause,
            attributes: ['id', 'orderId', 'orderStatus', 'customerName', 'customerNumber', 'totalAmount', 'createdAt'],
            order: [['createdAt', 'DESC']]
        });

        if (activeOrder) {
            return sendSuccessResponse(res, HTTP_STATUS.OK, 'Active shipping order found', {
                hasActiveShipping: true,
                order: activeOrder
            });
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'No active shipping order', {
            hasActiveShipping: false
        });
    } catch (err) {
        logger.error(`[checkPartyActiveShipping Error]: ${err.message}`);
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to check active shipping orders.', err.message);
    }
};

