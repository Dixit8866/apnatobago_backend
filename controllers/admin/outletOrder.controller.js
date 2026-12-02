import { OutletOrder, OutletOrderItem, Product, ProductVariant, ProductPricing, CustomLevel, User, Volume, InventoryStock, InventoryTransaction, Godown } from '../../models/index.js';
import { issueOrderStock, restoreOutletOrderStock } from '../../helpers/inventory.helper.js';
import { sendSuccessResponse, sendErrorResponse } from '../../utils/response.util.js';
import HTTP_STATUS from '../../constants/httpStatusCodes.js';
import logger from '../../logger/apiLogger.js';
import sequelize from '../../config/db.js';
import { Op } from 'sequelize';
import { getPaginationOptions, formatPaginatedResponse } from '../../helpers/query.helper.js';
import { logActivity } from '../../helpers/activityLog.helper.js';

/**
 * Resolve price prioritizing Premium level pricing for outlet orders
 */
const resolvePremiumItemPrice = (variant, itemQty = 1, itemPrice = null, sellUnit = 'Base') => {
    let priceNum = Number(itemPrice);
    if (priceNum && priceNum > 0) return priceNum;

    const pricings = variant?.pricings || [];
    const premiumPricings = pricings.filter(p => 
        p.customLevel?.name?.toLowerCase() === 'premium' || 
        p.customLevelId === '6b0722c6-ee28-4058-b4de-a961d1b16da0'
    );
    const candidatePricings = premiumPricings.length > 0 ? premiumPricings : pricings;

    let matched = candidatePricings.find(p => {
        const min = p.minQty !== null && p.minQty !== undefined ? Number(p.minQty) : null;
        const max = p.maxQty !== null && p.maxQty !== undefined ? Number(p.maxQty) : null;
        if (min !== null && max !== null) return itemQty >= min && itemQty <= max;
        if (min !== null) return itemQty >= min;
        return false;
    }) || candidatePricings[0];

    let rawPrice = (matched && Number(matched.price) > 0) ? Number(matched.price) : Number(variant?.purchasePrice || 0);
    if (sellUnit === 'Inner') {
        const bUPP = Number(variant?.baseUnitsPerPack || 1);
        return parseFloat((rawPrice / bUPP).toFixed(2));
    }
    return parseFloat(rawPrice.toFixed(2));
};

/**
 * Generate a unique human-readable Order ID for Outlet Orders (e.g. OTL-100001)
 */
const generateUniqueOutletOrderId = async () => {
    let nextId = 100001;
    const lastOrder = await OutletOrder.findOne({
        order: [['createdAt', 'DESC']],
        attributes: ['orderId'],
        paranoid: false
    });

    if (lastOrder && lastOrder.orderId) {
        const parts = lastOrder.orderId.split('-');
        const lastNum = parts.length > 1 ? Number(parts[1]) : Number(lastOrder.orderId);
        if (Number.isFinite(lastNum) && lastNum >= 100000) {
            nextId = lastNum + 1;
        }
    }

    let unique = false;
    let candidate = `OTL-${nextId}`;
    while (!unique) {
        const existing = await OutletOrder.findOne({
            where: { orderId: candidate },
            paranoid: false,
            attributes: ['id']
        });
        if (!existing) {
            unique = true;
        } else {
            nextId++;
            candidate = `OTL-${nextId}`;
        }
    }

    return candidate;
};

/**
 * @desc    Create a new Outlet Order
 * @route   POST /api/admin/outlet-orders
 * @access  Private (Admin)
 */
export const createOutletOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const {
            userId,
            customerName,
            customerPhone,
            shopName,
            godownId,
            items,
            paidAmount = 0,
            paymentMode = 'Cash',
            payments = [],
            deliveryDate = null,
            fulfillmentMode = 'Outlet',
            orderStatus = 'Completed',
            note = '',
            discountAmount = 0
        } = req.body;

        if (!items || !Array.isArray(items) || items.length === 0) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Please add at least one item to the outlet order.');
        }

        // Compulsory Multiple Payments Validation
        if (!payments || !Array.isArray(payments) || payments.length === 0 || !payments.some(p => Number(p.amount) > 0)) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'ચુકવણીની રીત (Multiple Payments) અને રકમ ભરવી ફરજિયાત છે. (Multiple Payments selection and valid amount are compulsory)');
        }

        let userObj = null;
        if (userId) {
            userObj = await User.findByPk(userId, { transaction: t });
        }

        const targetGodownId = godownId || userObj?.godownId;
        if (!targetGodownId) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Please select a valid Godown for stock deduction.');
        }

        const generatedOrderId = await generateUniqueOutletOrderId();

        let totalOrderAmount = 0;
        const processedItems = [];

        // 1. Process & Validate Items
        for (const item of items) {
            const variant = await ProductVariant.findByPk(item.variantId, {
                include: [
                    { model: Product, as: 'product' },
                    { model: Volume, as: 'volumeRef', required: false },
                    {
                        model: ProductPricing,
                        as: 'pricings',
                        required: false,
                        include: [{ model: CustomLevel, as: 'customLevel', attributes: ['id', 'name'], required: false }]
                    }
                ],
                transaction: t
            });

            if (!variant) {
                await t.rollback();
                return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, `Variant not found for item ${item.productId}`);
            }

            const itemQty = Number(item.quantity || 1);
            const itemUnitPrice = resolvePremiumItemPrice(variant, itemQty, item.price, item.sellUnit || 'Base');
            const itemDiscount = Number(item.discount || 0);
            const itemSubtotal = Math.max(0, (itemQty * itemUnitPrice) - itemDiscount);

            totalOrderAmount += itemSubtotal;

            const variantSnapshot = {
                id: variant.id,
                volume: variant.volume,
                volumeRef: variant.volumeRef ? { id: variant.volumeRef.id, name: variant.volumeRef.name } : null,
                extra: variant.extra,
                purchasePrice: variant.purchasePrice,
                baseUnitsPerPack: variant.baseUnitsPerPack,
                baseUnitLabel: variant.baseUnitLabel,
                innerUnitLabel: variant.innerUnitLabel,
                sellingVolume: variant.sellingVolume,
                productName: variant.product?.name,
                boxNumber: variant.product?.boxNumber
            };

            processedItems.push({
                productId: variant.productId,
                variantId: variant.id,
                quantity: itemQty,
                price: itemUnitPrice,
                sellUnit: item.sellUnit || 'Base',
                discount: itemDiscount,
                subtotal: itemSubtotal,
                variantInfo: variantSnapshot,
                variant
            });
        }

        const finalGrandTotal = Math.max(0, totalOrderAmount - Number(discountAmount || 0));
        
        // Sum total paid from payments array
        const numPaidAmount = payments.reduce((sum, p) => sum + Number(p.amount || 0), 0);

        let paymentStatus = 'Pending';
        if (numPaidAmount >= finalGrandTotal && finalGrandTotal > 0) {
            paymentStatus = 'Paid';
        } else if (numPaidAmount > 0) {
            paymentStatus = 'Partial';
        }

        const finalCustomerName = (customerName && customerName.trim()) ? customerName.trim() : (userObj?.fullname || 'Guest');
        const finalCustomerPhone = customerPhone || userObj?.number || '';
        const finalShopName = shopName || userObj?.shopName || 'Direct Outlet';

        // Primary payment mode label
        const primaryMode = payments.length > 1 ? 'Multiple' : (payments[0]?.method || paymentMode || 'Cash');

        // 2. Check for Existing Pending Outlet Order for this Party to Auto Merge
        let targetOutletOrder = null;
        let isMerged = false;

        if (userId && orderStatus === 'Pending') {
            const existingPendingOutletOrder = await OutletOrder.findOne({
                where: {
                    userId,
                    orderStatus: 'Pending'
                },
                order: [['createdAt', 'DESC']],
                transaction: t
            });

            if (existingPendingOutletOrder) {
                targetOutletOrder = existingPendingOutletOrder;
                isMerged = true;
                logger.info(`[createOutletOrder] Found existing pending outlet order #${targetOutletOrder.orderId} for party ${userId}. Auto-merging.`);
            }
        }

        if (!targetOutletOrder) {
            targetOutletOrder = await OutletOrder.create({
                orderId: generatedOrderId,
                userId: userId || null,
                customerName: finalCustomerName,
                customerPhone: finalCustomerPhone,
                shopName: finalShopName,
                godownId: targetGodownId,
                orderStatus: orderStatus || 'Completed',
                fulfillmentStatus: 'Fulfilled',
                paymentStatus,
                totalAmount: totalOrderAmount,
                discountAmount: Number(discountAmount || 0),
                grandTotal: finalGrandTotal,
                paidAmount: numPaidAmount,
                paymentMode: primaryMode,
                payments: payments,
                deliveryDate: deliveryDate || new Date().toISOString().split('T')[0],
                fulfillmentMode: 'Outlet',
                note: note || 'Outlet Order Entry',
                createdBy: req.body.createdBy || req.user?.name || req.user?.fullname || 'Admin'
            }, { transaction: t });

            // 3. Create Items
            for (const pItem of processedItems) {
                await OutletOrderItem.create({
                    outletOrderId: targetOutletOrder.id,
                    productId: pItem.productId,
                    variantId: pItem.variantId,
                    quantity: pItem.quantity,
                    price: pItem.price,
                    sellUnit: pItem.sellUnit,
                    discount: pItem.discount,
                    subtotal: pItem.subtotal,
                    variantInfo: pItem.variantInfo
                }, { transaction: t });
            }
        } else {
            // Merge Items into existing pending outlet order
            for (const pItem of processedItems) {
                const matchedItem = await OutletOrderItem.findOne({
                    where: {
                        outletOrderId: targetOutletOrder.id,
                        variantId: pItem.variantId,
                        sellUnit: pItem.sellUnit || 'Base'
                    },
                    transaction: t
                });

                if (matchedItem) {
                    const newQty = Number(matchedItem.quantity) + Number(pItem.quantity);
                    const newSubtotal = Number(matchedItem.subtotal) + Number(pItem.subtotal);
                    await matchedItem.update({
                        quantity: newQty,
                        subtotal: newSubtotal
                    }, { transaction: t });
                } else {
                    await OutletOrderItem.create({
                        outletOrderId: targetOutletOrder.id,
                        productId: pItem.productId,
                        variantId: pItem.variantId,
                        quantity: pItem.quantity,
                        price: pItem.price,
                        sellUnit: pItem.sellUnit,
                        discount: pItem.discount,
                        subtotal: pItem.subtotal,
                        variantInfo: pItem.variantInfo
                    }, { transaction: t });
                }
            }

            const allOutletItems = await OutletOrderItem.findAll({
                where: { outletOrderId: targetOutletOrder.id },
                transaction: t
            });

            const mergedTotalAmount = allOutletItems.reduce((sum, it) => sum + Number(it.subtotal || 0), 0);
            const mergedDiscountAmount = Number(targetOutletOrder.discountAmount || 0) + Number(discountAmount || 0);
            const mergedGrandTotal = Math.max(0, mergedTotalAmount - mergedDiscountAmount);
            const mergedPaidAmount = Number(targetOutletOrder.paidAmount || 0) + Number(numPaidAmount || 0);

            let mergedPaymentStatus = 'Pending';
            if (mergedPaidAmount >= mergedGrandTotal && mergedGrandTotal > 0) mergedPaymentStatus = 'Paid';
            else if (mergedPaidAmount > 0) mergedPaymentStatus = 'Partial';

            const mergedPayments = [
                ...(Array.isArray(targetOutletOrder.payments) ? targetOutletOrder.payments : []),
                ...(Array.isArray(payments) ? payments : [])
            ];

            await targetOutletOrder.update({
                totalAmount: mergedTotalAmount,
                discountAmount: mergedDiscountAmount,
                grandTotal: mergedGrandTotal,
                paidAmount: mergedPaidAmount,
                paymentStatus: mergedPaymentStatus,
                payments: mergedPayments,
                note: targetOutletOrder.note ? `${targetOutletOrder.note} | ${note || 'Merged'}` : note
            }, { transaction: t });
        }

        // 3. Take stock out (Stock Service: oldest lot first, this godown only, ledger entry per lot)
        await issueOrderStock({
            refType: 'OUTLET_ORDER',
            refId: targetOutletOrder.id,
            refNo: targetOutletOrder.orderId || generatedOrderId,
            godownId: targetGodownId,
            items: processedItems.map((p) => ({ variantId: p.variantId, quantity: p.quantity, sellUnit: p.sellUnit })),
            actor: req.user,
        }, t);

        await t.commit();

        // 4. Log Activity for Activity Monitoring
        logActivity(req, {
            module: 'Outlet Orders',
            action: isMerged ? 'UPDATE' : 'CREATE',
            description: isMerged
                ? `Auto-merged Outlet Order into existing Pending Order #${targetOutletOrder.orderId} for ${finalCustomerName} (${finalShopName}) with amount ₹${targetOutletOrder.grandTotal}`
                : `Created Outlet Order #${targetOutletOrder.orderId} for ${finalCustomerName} (${finalShopName}) with amount ₹${targetOutletOrder.grandTotal}`,
            metadata: {
                orderId: targetOutletOrder.id,
                generatedOrderId: targetOutletOrder.orderId,
                grandTotal: targetOutletOrder.grandTotal,
                godownId: targetGodownId,
                itemsCount: processedItems.length,
                isMerged
            }
        });

        return sendSuccessResponse(res, HTTP_STATUS.CREATED, isMerged ? `Outlet order auto-merged successfully into existing Pending Order #${targetOutletOrder.orderId}` : 'Outlet order created successfully.', {
            order: targetOutletOrder
        });
    } catch (error) {
        await t.rollback();
        logger.error(`[createOutletOrder Error]: ${error.message}`, { stack: error.stack });
        if (error.name === 'StockError') return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, error.message, { stock: error.details });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to create outlet order.', error.message);
    }
};

/**
 * @desc    Get List of Outlet Orders (Paginated, Filtered & Status Counts)
 * @route   GET /api/admin/outlet-orders
 * @access  Private (Admin)
 */
export const getOutletOrders = async (req, res) => {
    try {
        const { search, godownId, paymentStatus, status, date, startDate, endDate, today, userId, all, allGodowns } = req.query;
        const pagination = getPaginationOptions(req.query);
        const { limit, offset, page } = pagination;

        const whereCondition = {};
        // "Verify બાકી" tab: bills of every date still waiting for Payment Verify (drafts / cancelled never need it)
        const isVerifyPendingTab = status === 'VerifyPending';
        const VERIFY_SKIP_STATUSES = ['Pending', 'Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'];

        if (userId) {
            whereCondition.userId = userId;
        }

        if (godownId && godownId !== 'all' && all !== 'true' && allGodowns !== 'true') {
            whereCondition.godownId = godownId;
        }

        if (paymentStatus) {
            whereCondition.paymentStatus = paymentStatus;
        }

        if (search) {
            whereCondition[Op.or] = [
                { orderId: { [Op.iLike]: `%${search}%` } },
                { customerName: { [Op.iLike]: `%${search}%` } },
                { customerPhone: { [Op.iLike]: `%${search}%` } },
                { shopName: { [Op.iLike]: `%${search}%` } }
            ];
        } else if (!userId && !isVerifyPendingTab) {
            if (startDate || endDate) {
                const sDate = startDate ? new Date(startDate) : new Date('2020-01-01');
                sDate.setHours(0, 0, 0, 0);
                const eDate = endDate ? new Date(`${endDate}T23:59:59.999Z`) : new Date();
                whereCondition.createdAt = { [Op.between]: [sDate, eDate] };
            } else if (status === 'Today' || today === 'true' || (date && date !== '' && date !== 'undefined')) {
                const targetDateStr = (date && date !== '' && date !== 'undefined') ? date : new Date().toISOString().split('T')[0];
                const startOfDay = new Date(targetDateStr);
                startOfDay.setHours(0, 0, 0, 0);
                const endOfDay = new Date(targetDateStr);
                endOfDay.setHours(23, 59, 59, 999);
                whereCondition.createdAt = { [Op.between]: [startOfDay, endOfDay] };
            } else if (status && status !== 'All' && status !== 'History' && status !== 'PaymentCollection') {
                whereCondition.orderStatus = status;
            }
        }

        if (isVerifyPendingTab) {
            whereCondition.paymentVerifiedAt = null;
            whereCondition.orderStatus = { [Op.notIn]: VERIFY_SKIP_STATUSES };
        }

        const result = await OutletOrder.findAndCountAll({
            where: whereCondition,
            include: [
                { model: Godown, as: 'godown', attributes: ['id', 'name'], required: false },
                { model: User, as: 'user', attributes: ['id', 'fullname', 'number'], required: false },
                {
                    model: OutletOrderItem,
                    as: 'items',
                    required: false,
                    include: [
                        { model: Product, as: 'product', attributes: ['id', 'name', 'boxNumber'], required: false },
                        { 
                            model: ProductVariant, 
                            as: 'variant', 
                            attributes: ['id', 'volume', 'extra', 'purchasePrice', 'baseUnitsPerPack', 'volumeId'], 
                            required: false,
                            include: [{ model: Volume, as: 'volumeRef', attributes: ['id', 'name'], required: false }]
                        }
                    ]
                }
            ],
            limit,
            offset,
            order: [['createdAt', 'DESC']],
            distinct: true
            // No subQuery: false here: limit/offset must page the orders, not the order × items joined rows
        });

        // Calculate Purchase Cost & Profit for each returned order
        const formattedRows = result.rows.map(orderItem => {
            const plain = orderItem.get({ plain: true });
            let totalPurchaseCost = 0;
            if (plain.items && plain.items.length > 0) {
                plain.items.forEach(it => {
                    const qty = Number(it.quantity || 0);
                    const sellUnit = it.sellUnit || 'Base';
                    const vInfo = it.variantInfo || {};
                    const pPrice = Number(vInfo.purchasePrice || it.variant?.purchasePrice || 0);
                    const bUPP = Number(vInfo.baseUnitsPerPack || it.variant?.baseUnitsPerPack || 1);
                    const unitCost = sellUnit === 'Inner' ? (pPrice / bUPP) : pPrice;
                    totalPurchaseCost += (unitCost * qty);
                });
            }
            const grandTotal = Number(plain.grandTotal || plain.totalAmount || 0);
            // Extra Income (taken over the bill at Payment Verify) is pure profit
            const profit = grandTotal - totalPurchaseCost + Number(plain.extraIncome || 0);

            return {
                ...plain,
                purchaseCost: totalPurchaseCost,
                profit: profit
            };
        });

        // Compute Financial Summary across all matching orders
        const allOrdersForSummary = await OutletOrder.findAll({
            where: whereCondition,
            attributes: ['id', 'createdBy', 'grandTotal', 'totalAmount', 'paidAmount', 'paymentMode', 'payments', 'extraIncome'],
            include: [
                {
                    model: OutletOrderItem,
                    as: 'items',
                    required: false,
                    attributes: ['quantity', 'sellUnit', 'variantInfo'],
                    include: [
                        { model: ProductVariant, as: 'variant', attributes: ['id', 'purchasePrice', 'baseUnitsPerPack'], required: false }
                    ]
                }
            ],
            subQuery: false
        });

        let totalSales = 0;
        let totalPaid = 0;
        let totalDue = 0;
        let cashPaid = 0;
        let bankPaid = 0;
        let totalPurchaseCost = 0;
        let totalExtraIncome = 0;
        const employeeMap = {};

        allOrdersForSummary.forEach(o => {
            const creator = o.createdBy || 'Admin';
            if (!employeeMap[creator]) {
                employeeMap[creator] = { employeeName: creator, cash: 0, bank: 0, total: 0, due: 0, ordersCount: 0 };
            }

            const gt = Number(o.grandTotal || o.totalAmount || 0);
            const paid = Number(o.paidAmount || 0);
            const extra = Number(o.extraIncome || 0);
            // Paid includes the Extra Income, so the bill's due is Grand Total + Extra Income − Paid
            const due = Math.max(0, gt + extra - paid);
            totalExtraIncome += extra;

            totalSales += gt;
            totalPaid += paid;
            totalDue += due;

            employeeMap[creator].ordersCount += 1;
            employeeMap[creator].total += gt;
            employeeMap[creator].due += due;

            const pmArr = o.payments && Array.isArray(o.payments) && o.payments.length > 0
                ? o.payments
                : [{ method: o.paymentMode || 'Cash', amount: paid }];

            pmArr.forEach(pm => {
                const amt = Number(pm.amount || 0);
                if (pm.method === 'Bank' || pm.method === 'Online') {
                    bankPaid += amt;
                    employeeMap[creator].bank += amt;
                } else {
                    cashPaid += amt;
                    employeeMap[creator].cash += amt;
                }
            });

            if (o.items && o.items.length > 0) {
                o.items.forEach(it => {
                    const qty = Number(it.quantity || 0);
                    const sellUnit = it.sellUnit || 'Base';
                    const vInfo = it.variantInfo || {};
                    const pPrice = Number(vInfo.purchasePrice || it.variant?.purchasePrice || 0);
                    const bUPP = Number(vInfo.baseUnitsPerPack || it.variant?.baseUnitsPerPack || 1);
                    const unitCost = sellUnit === 'Inner' ? (pPrice / bUPP) : pPrice;
                    totalPurchaseCost += (unitCost * qty);
                });
            }
        });

        const totalProfit = totalSales - totalPurchaseCost + totalExtraIncome;

        // Same filter one period earlier (previous day for a one-day filter), for the "vs. previous day" % on the cards
        const shiftDateStr = (str, days) => {
            const d = new Date(`${str}T00:00:00Z`);
            d.setUTCDate(d.getUTCDate() + days);
            return d.toISOString().split('T')[0];
        };
        let previousRange = null;
        if (!search && !userId && !isVerifyPendingTab) {
            if (startDate && endDate) {
                const days = Math.round((new Date(endDate) - new Date(startDate)) / 86400000) + 1;
                if (days > 0) {
                    const prevStart = new Date(shiftDateStr(startDate, -days));
                    prevStart.setHours(0, 0, 0, 0);
                    previousRange = [prevStart, new Date(`${shiftDateStr(endDate, -days)}T23:59:59.999Z`)];
                }
            } else if (!startDate && !endDate && (status === 'Today' || today === 'true' || (date && date !== '' && date !== 'undefined'))) {
                const prevDayStr = shiftDateStr((date && date !== '' && date !== 'undefined') ? date : new Date().toISOString().split('T')[0], -1);
                const prevStart = new Date(prevDayStr);
                prevStart.setHours(0, 0, 0, 0);
                const prevEnd = new Date(prevDayStr);
                prevEnd.setHours(23, 59, 59, 999);
                previousRange = [prevStart, prevEnd];
            }
        }

        let previous = null;
        if (previousRange) {
            const prevOrders = await OutletOrder.findAll({
                where: { ...whereCondition, createdAt: { [Op.between]: previousRange } },
                attributes: ['grandTotal', 'totalAmount', 'paidAmount', 'extraIncome'],
                raw: true
            });
            previous = { totalOrders: prevOrders.length, totalSales: 0, totalPaid: 0, totalDue: 0 };
            prevOrders.forEach(o => {
                const gt = Number(o.grandTotal || o.totalAmount || 0);
                const paid = Number(o.paidAmount || 0);
                previous.totalSales += gt;
                previous.totalPaid += paid;
                previous.totalDue += Math.max(0, gt + Number(o.extraIncome || 0) - paid);
            });
        }

        const totalsSummary = {
            totalSales,
            totalPaid,
            totalDue,
            cashPaid,
            bankPaid,
            totalPurchaseCost,
            totalExtraIncome,
            totalProfit,
            employeeBreakdown: Object.values(employeeMap),
            previous
        };

        // Tab counts
        const todayStr = new Date().toISOString().split('T')[0];
        const startOfToday = new Date(todayStr);
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date(todayStr);
        endOfToday.setHours(23, 59, 59, 999);

        const baseCountWhere = godownId ? { godownId } : {};

        const [todayCount, totalHistoryCount, verifyPendingCount] = await Promise.all([
            OutletOrder.count({ where: { ...baseCountWhere, createdAt: { [Op.between]: [startOfToday, endOfToday] } } }),
            OutletOrder.count({ where: baseCountWhere }),
            OutletOrder.count({ where: { ...baseCountWhere, paymentVerifiedAt: null, orderStatus: { [Op.notIn]: VERIFY_SKIP_STATUSES } } })
        ]);

        const statusCounts = {
            Today: todayCount,
            History: totalHistoryCount,
            PaymentCollection: totalHistoryCount,
            VerifyPending: verifyPendingCount
        };

        const formatted = formatPaginatedResponse({ count: result.count, rows: formattedRows }, page, limit);
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Outlet orders fetched successfully.', {
            ...formatted,
            statusCounts,
            totalsSummary
        });
    } catch (error) {
        logger.error(`[getOutletOrders Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to fetch outlet orders.', error.message);
    }
};

/**
 * @desc    Update Outlet Order Status
 * @route   PUT /api/admin/outlet-orders/:id/status
 * @access  Private (Admin)
 */
export const updateOutletOrderStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { orderStatus } = req.body;

        const order = await OutletOrder.findByPk(id);
        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Outlet order not found.');
        }

        const oldStatus = order.orderStatus;

        // If order status is changed to Cancelled from an active status, restore stock to inventory
        const isNewCancelled = orderStatus === 'Cancelled' || orderStatus === 'Admin Cancel' || String(orderStatus).includes('Cancel');
        const wasOldCancelled = oldStatus === 'Cancelled' || oldStatus === 'Admin Cancel' || String(oldStatus).includes('Cancel');

        if (isNewCancelled && !wasOldCancelled) {
            await sequelize.transaction(async (t) => {
                await restoreOutletOrderStock(order, req.user, t, `Cancelled Outlet Order #${order.orderId} (stock put back)`);
                await order.update({ orderStatus }, { transaction: t });
            });
        } else {
            await order.update({ orderStatus });
        }

        logActivity(req, {
            module: 'Outlet Orders',
            action: 'STATUS_CHANGE',
            description: `Updated status of Outlet Order #${order.orderId} from ${oldStatus} to ${orderStatus}${isNewCancelled ? ' (Stock Restored)' : ''}`,
            metadata: { orderId: order.id, oldStatus, newStatus: orderStatus }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Outlet order status updated successfully.', order);
    } catch (error) {
        logger.error(`[updateOutletOrderStatus Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to update outlet order status.', error.message);
    }
};

/**
 * @desc    Payment Verify of an Outlet bill — final Cash / Online / Kupan / Credit, plus Extra Income
 *          (money taken over the bill; it is already inside Cash / Online and counts as profit).
 *          Must balance: Bill − Kupan − Cash − Online − Credit + Extra Income = 0.
 *          Credit stays on the bill as its due. Only verified bills count in Daily Order No. Hisab.
 * @route   PUT /api/admin/outlet-orders/:id/verify-payment
 * @access  Private (Admin)
 */
export const verifyOutletOrderPayment = async (req, res) => {
    try {
        const order = await OutletOrder.findByPk(req.params.id);
        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Outlet order not found.');
        }

        const status = String(order.orderStatus || '');
        if (status.includes('Cancel')) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'કેન્સલ થયેલ બિલનું પેમેન્ટ વેરિફાય ન થાય. (Cancelled bill cannot be verified)');
        }
        if (status === 'Pending') {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Draft બિલનું પેમેન્ટ વેરિફાય ન થાય, પહેલા ઓર્ડર પૂર્ણ કરો. (Draft bill cannot be verified)');
        }

        const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
        const readAmount = (v) => {
            if (v === undefined || v === null || v === '') return 0;
            const n = Number(v);
            return Number.isFinite(n) ? r2(n) : NaN;
        };
        const cash = readAmount(req.body.cash);
        const online = readAmount(req.body.online);
        const kupan = readAmount(req.body.kupan);
        const credit = readAmount(req.body.credit);
        const extraIncome = readAmount(req.body.extraIncome);
        const bankSettingId = req.body.bankSettingId || null;
        const verifyNote = String(req.body.note || '').trim();

        if ([cash, online, kupan, credit, extraIncome].some(v => !Number.isFinite(v) || v < 0)) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'રકમ ખોટી છે, 0 કે તેથી વધુ રકમ લખો. (Amounts must be 0 or more)');
        }

        const gross = Number(order.totalAmount) > 0 ? r2(order.totalAmount) : r2(Number(order.grandTotal || 0) + Number(order.discountAmount || 0));
        if (kupan > gross + 0.009) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, `કુપન બિલ રકમ (₹${gross}) થી વધારે ન હોય. (Kupan cannot exceed the bill)`);
        }
        if (extraIncome > r2(cash + online) + 0.009) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Extra Income, Cash + Online થી વધારે ન હોય. (Extra Income must be inside Cash / Online)');
        }
        const remaining = r2(gross - kupan - cash - online - credit + extraIncome);
        if (Math.abs(remaining) >= 0.01) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, `હિસાબ મળતો નથી, બાકી ₹${remaining} છે. (Bill − Kupan − Cash − Online − Credit + Extra Income must be 0)`);
        }

        // Online: one bank account; a bill already split over several accounts keeps its split when the amount is unchanged
        const existing = Array.isArray(order.payments) ? order.payments : [];
        const isBankPayment = (pm) => {
            const m = String(pm?.method || pm?.paymentMode || '').toLowerCase();
            return m.includes('bank') || m.includes('online') || m.includes('upi') || Boolean(pm?.bankSettingId);
        };
        const existingBank = existing.filter(pm => isBankPayment(pm) && Number(pm?.amount) > 0);
        let bankRows = [];
        if (online > 0) {
            if (bankSettingId) {
                bankRows = [{ method: 'Bank', bankSettingId, amount: online }];
            } else if (existingBank.length && Math.abs(r2(existingBank.reduce((s, pm) => s + Number(pm.amount || 0), 0)) - online) < 0.01) {
                bankRows = existingBank.map(pm => ({ method: 'Bank', bankSettingId: pm.bankSettingId || null, amount: r2(pm.amount) }));
            } else {
                return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Online રકમ માટે બેંક ખાતું પસંદ કરો. (Select a bank account for Online)');
            }
        }

        const newPayments = [
            ...(cash > 0 ? [{ method: 'Cash', bankSettingId: null, amount: cash }] : []),
            ...bankRows
        ];
        const paid = r2(cash + online);
        const grandTotal = r2(Math.max(0, gross - kupan));
        const paymentStatus = credit > 0.009 ? (paid > 0 ? 'Partial' : 'Pending') : 'Paid';
        const verifier = req.user?.name || req.user?.fullname || 'Admin';
        const wasVerified = Boolean(order.paymentVerifiedAt);

        await order.update({
            payments: newPayments,
            paidAmount: paid,
            discountAmount: kupan,
            grandTotal,
            paymentStatus,
            paymentMode: newPayments.length > 1 ? 'Multiple' : (newPayments[0]?.method || order.paymentMode || 'Cash'),
            extraIncome,
            paymentVerifiedAt: order.paymentVerifiedAt || new Date(),
            paymentVerifiedBy: verifier,
            ...(verifyNote ? { note: order.note ? `${order.note} | Verify: ${verifyNote}` : `Verify: ${verifyNote}` } : {})
        });

        logActivity(req, {
            module: 'Outlet Orders',
            action: 'UPDATE',
            description: `${wasVerified ? 'Re-verified' : 'Verified'} payment of Outlet Order #${order.orderId}: Cash ₹${cash}, Online ₹${online}, Kupan ₹${kupan}, Credit ₹${credit}, Extra Income ₹${extraIncome}`,
            metadata: { orderId: order.id, cash, online, bankSettingId, kupan, credit, extraIncome, wasVerified }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'પેમેન્ટ વેરિફાય થઈ ગયું. (Outlet payment verified)', order);
    } catch (error) {
        logger.error(`[verifyOutletOrderPayment Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to verify outlet payment.', error.message);
    }
};

/**
 * @desc    Get Outlet Order Details by ID
 * @route   GET /api/admin/outlet-orders/:id
 * @access  Private (Admin)
 */
export const getOutletOrderById = async (req, res) => {
    try {
        const { id } = req.params;

        const order = await OutletOrder.findByPk(id, {
            include: [
                { model: Godown, as: 'godown', attributes: ['id', 'name'] },
                { model: User, as: 'user', attributes: ['id', 'fullname', 'number'] },
                {
                    model: OutletOrderItem,
                    as: 'items',
                    include: [
                        { model: Product, as: 'product', attributes: ['id', 'name', 'boxNumber'] },
                        { 
                            model: ProductVariant, 
                            as: 'variant', 
                            attributes: ['id', 'volume', 'extra', 'purchasePrice', 'baseUnitsPerPack', 'volumeId'],
                            include: [{ model: Volume, as: 'volumeRef', attributes: ['id', 'name'], required: false }]
                        }                  
                    ]
                }
            ]
        });

        if (!order) {
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Outlet order not found.');
        }

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Outlet order details fetched successfully.', order);
    } catch (error) {
        logger.error(`[getOutletOrderById Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to fetch outlet order details.', error.message);
    }
};

/**
 * @desc    Update an existing Outlet Order with stock adjustment sync
 * @route   PUT /api/admin/outlet-orders/:id
 * @access  Private (Admin)
 */
export const updateOutletOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const { id } = req.params;
        const {
            userId,
            customerName,
            customerPhone,
            shopName,
            godownId,
            items,
            paidAmount = 0,
            paymentMode = 'Cash',
            payments = [],
            deliveryDate = null,
            fulfillmentMode = 'Outlet',
            orderStatus = 'Completed',
            note = '',
            discountAmount = 0
        } = req.body;

        const order = await OutletOrder.findByPk(id, { transaction: t });
        if (!order) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Outlet order not found.');
        }

        if (!items || !Array.isArray(items) || items.length === 0) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Please add at least one item to the outlet order.');
        }

        const targetGodownId = godownId || order.godownId;

        // 1. STEP 1: PUT BACK EVERYTHING THIS ORDER TOOK (same lots, ledger entries)
        await restoreOutletOrderStock(order, req.user, t, `Updated Outlet Order #${order.orderId} (old lines put back)`);

        // Delete old items
        await OutletOrderItem.destroy({
            where: { outletOrderId: order.id },
            transaction: t
        });

        // 2. STEP 2: PROCESS & VALIDATE NEW ITEMS AND DEDUCT NEW STOCK
        let totalOrderAmount = 0;
        const processedItems = [];

        for (const item of items) {
            const variant = await ProductVariant.findByPk(item.variantId, {
                include: [
                    { model: Product, as: 'product' },
                    { model: Volume, as: 'volumeRef', required: false },
                    {
                        model: ProductPricing,
                        as: 'pricings',
                        required: false,
                        include: [{ model: CustomLevel, as: 'customLevel', attributes: ['id', 'name'], required: false }]
                    }
                ],
                transaction: t
            });

            if (!variant) {
                await t.rollback();
                return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, `Variant not found for item ${item.productId}`);
            }

            const itemQty = Number(item.quantity || 1);
            const itemUnitPrice = resolvePremiumItemPrice(variant, itemQty, item.price, item.sellUnit || 'Base');
            const itemDiscount = Number(item.discount || 0);
            const itemSubtotal = Math.max(0, (itemQty * itemUnitPrice) - itemDiscount);

            totalOrderAmount += itemSubtotal;

            const variantSnapshot = {
                id: variant.id,
                volume: variant.volume,
                volumeRef: variant.volumeRef ? { id: variant.volumeRef.id, name: variant.volumeRef.name } : null,
                extra: variant.extra,
                purchasePrice: variant.purchasePrice,
                baseUnitsPerPack: variant.baseUnitsPerPack,
                baseUnitLabel: variant.baseUnitLabel,
                innerUnitLabel: variant.innerUnitLabel,
                sellingVolume: variant.sellingVolume,
                productName: variant.product?.name,
                boxNumber: variant.product?.boxNumber
            };

            processedItems.push({
                productId: variant.productId,
                variantId: variant.id,
                quantity: itemQty,
                price: itemUnitPrice,
                sellUnit: item.sellUnit || 'Base',
                discount: itemDiscount,
                subtotal: itemSubtotal,
                variantInfo: variantSnapshot,
                variant
            });
        }

        const finalGrandTotal = Math.max(0, totalOrderAmount - Number(discountAmount || 0));
        const numPaidAmount = (payments && Array.isArray(payments) && payments.length > 0)
            ? payments.reduce((sum, p) => sum + Number(p.amount || 0), 0)
            : Number(paidAmount || 0);

        let paymentStatus = 'Pending';
        if (numPaidAmount >= finalGrandTotal && finalGrandTotal > 0) {
            paymentStatus = 'Paid';
        } else if (numPaidAmount > 0) {
            paymentStatus = 'Partial';
        }

        const primaryMode = (payments && payments.length > 1) ? 'Multiple' : (payments[0]?.method || paymentMode || 'Cash');

        // 3. STEP 3: CREATE NEW ITEMS & DEDUCT NEW INVENTORY STOCK
        for (const pItem of processedItems) {
            await OutletOrderItem.create({
                outletOrderId: order.id,
                productId: pItem.productId,
                variantId: pItem.variantId,
                quantity: pItem.quantity,
                price: pItem.price,
                sellUnit: pItem.sellUnit,
                discount: pItem.discount,
                subtotal: pItem.subtotal,
                variantInfo: pItem.variantInfo
            }, { transaction: t });

        }

        await issueOrderStock({
            refType: 'OUTLET_ORDER',
            refId: order.id,
            refNo: order.orderId,
            godownId: targetGodownId,
            items: processedItems.map((p) => ({ variantId: p.variantId, quantity: p.quantity, sellUnit: p.sellUnit })),
            actor: req.user,
            note: `Updated Outlet Order #${order.orderId}`,
        }, t);

        // 4. STEP 4: UPDATE ORDER RECORD
        await order.update({
            userId: userId || order.userId,
            customerName: customerName || order.customerName,
            customerPhone: customerPhone || order.customerPhone,
            shopName: shopName || order.shopName,
            godownId: targetGodownId,
            orderStatus: orderStatus || order.orderStatus,
            paymentStatus,
            totalAmount: totalOrderAmount,
            discountAmount: Number(discountAmount || 0),
            grandTotal: finalGrandTotal,
            paidAmount: numPaidAmount,
            paymentMode: primaryMode,
            payments: payments || order.payments,
            deliveryDate: deliveryDate || order.deliveryDate,
            note: note || order.note
        }, { transaction: t });

        await t.commit();

        logActivity(req, {
            module: 'Outlet Orders',
            action: 'UPDATE',
            description: `Updated Outlet Order #${order.orderId} (Grand Total: ₹${finalGrandTotal}) with stock recalculation`,
            metadata: { orderId: order.id, grandTotal: finalGrandTotal, itemsCount: processedItems.length }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Outlet order updated successfully.', { order });
    } catch (error) {
        await t.rollback();
        logger.error(`[updateOutletOrder Error]: ${error.message}`, { stack: error.stack });
        if (error.name === 'StockError') return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, error.message, { stock: error.details });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to update outlet order.', error.message);
    }
};

/**
 * @desc    Delete an Outlet Order and restore inventory stock
 * @route   DELETE /api/admin/outlet-orders/:id
 * @access  Private (Admin)
 */
export const deleteOutletOrder = async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const { id } = req.params;

        const order = await OutletOrder.findByPk(id, { transaction: t });
        if (!order) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Outlet order not found.');
        }

        // 1. Put back everything this order still holds (same lots, ledger entries; a cancelled order has nothing left)
        await restoreOutletOrderStock(order, req.user, t, `Deleted Outlet Order #${order.orderId} (stock put back)`);

        // 2. Delete order items
        await OutletOrderItem.destroy({
            where: { outletOrderId: order.id },
            transaction: t
        });

        // 3. Delete order
        await order.destroy({ transaction: t });

        await t.commit();

        logActivity(req, {
            module: 'Outlet Orders',
            action: 'DELETE',
            description: `Deleted Outlet Order #${order.orderId}`,
            metadata: { orderId: order.id, orderIdString: order.orderId }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Outlet order deleted successfully.');
    } catch (error) {
        await t.rollback();
        logger.error(`[deleteOutletOrder Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to delete outlet order.', error.message);
    }
};
