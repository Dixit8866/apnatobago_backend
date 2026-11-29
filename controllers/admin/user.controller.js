import { Op } from 'sequelize';
import sequelize from '../../config/db.js';
import User from '../../models/user/User.js';
import CustomLevel from '../../models/superadmin-models/CustomLevel.js';
import { Order, OrderItem, Product, BusinessProfile, RouteCategory, RouteSection, AppSettings, Cart, Wishlist, PartyCalling, HelpSupport, SalesReturn, Godown, PartyBalanceLog, OrderPayment } from '../../models/index.js';
import HTTP_STATUS from '../../constants/httpStatusCodes.js';
import { sendErrorResponse, sendSuccessResponse } from '../../utils/response.util.js';
import { getPaginationOptions, formatPaginatedResponse } from '../../helpers/query.helper.js';
import { logActivity } from '../../helpers/activityLog.helper.js';
import { getCustomerCreditFinancials } from '../../services/financialSettlement.service.js';

const SAFE_ATTRIBUTES = { exclude: ['password', 'logintoken', 'fcmtoken'] };

export const createUser = async (req, res, next) => {
    try {
        const { fullname, email, dialcode, number, city, postcode, password, showtabacco, creditline, blockcredit, applevel, status, kycverification, routeCategoryId, routeSectionId, deliveryRoundId, latitude, longitude, godownId, billPrintTime, minimumOrderValue } = req.body;

        if (!fullname || !number || !password) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Fullname, number, and password are required.');
        }

        const existing = await User.findOne({ where: { number } });
        if (existing) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'User with this number already exists.');
        }

        // Handle Default App Level (Premium)
        let finalAppLevel = applevel;
        if (!finalAppLevel) {
            finalAppLevel = '6b0722c6-ee28-4058-b4de-a961d1b16da0';
        }

        let resolvedDeliveryRoundTiming = null;
        if (deliveryRoundId && deliveryRoundId !== 'none') {
            const settings = await AppSettings.findOne();
            let matched = false;
            if (settings && Array.isArray(settings.deliveryRoundSchedules) && settings.deliveryRoundSchedules.length > 0) {
                const normalizedSchedules = settings.deliveryRoundSchedules.map((round, index) => ({
                    id: round.id || `round_${index + 1}`,
                    ...round
                }));
                const matchedRound = normalizedSchedules.find(r => r.id === deliveryRoundId);
                if (matchedRound) {
                    resolvedDeliveryRoundTiming = matchedRound.time || `${matchedRound.start || ''} - ${matchedRound.end || ''}`;
                    matched = true;
                }
            }
            if (!matched) {
                const morningStart = settings?.morningDeliveryStart || '08:00';
                const morningEnd = settings?.morningDeliveryEnd || '13:00';
                const eveningStart = settings?.eveningDeliveryStart || '15:00';
                const eveningEnd = settings?.eveningDeliveryEnd || '17:00';

                if (deliveryRoundId === 'morning_round_1') {
                    resolvedDeliveryRoundTiming = `${morningStart} - ${morningEnd}`;
                } else if (deliveryRoundId === 'evening_round_1') {
                    resolvedDeliveryRoundTiming = `${eveningStart} - ${eveningEnd}`;
                }
            }
        }

        let targetGodownId = godownId || null;
        if (!targetGodownId) {
            const masterGodown = await Godown.findOne({
                where: { type: 'main', status: { [Op.ne]: 'Deleted' } }
            }) || await Godown.findOne({
                where: { name: 'Master Godown' }
            }) || await Godown.findOne({
                where: { status: 'Active' },
                order: [['createdAt', 'ASC']]
            });
            if (masterGodown) targetGodownId = masterGodown.id;
        }

        const user = await User.create({
            fullname, email, dialcode: dialcode || '+91', number, city, postcode, password,
            showtabacco: showtabacco ?? false,
            creditline: creditline || 0,
            blockcredit: blockcredit ?? false,
            applevel: finalAppLevel || null,
            routeCategoryId: (routeCategoryId === '' || routeCategoryId === 'none') ? null : routeCategoryId,
            routeSectionId: (routeSectionId === '' || routeSectionId === 'none') ? null : routeSectionId,
            deliveryRoundId: (deliveryRoundId === 'none' || !deliveryRoundId) ? null : deliveryRoundId,
            deliveryRoundTiming: resolvedDeliveryRoundTiming,
            status: status || 'Active',
            kycverification: kycverification || 'pending',
            kycVerifiedAt: (kycverification === 'verified') ? new Date() : null,
            orderReminder: true,
            reminderTime: '09:00 PM',
            latitude: (latitude === '' || latitude === undefined || latitude === null) ? null : parseFloat(latitude),
            longitude: (longitude === '' || longitude === undefined || longitude === null) ? null : parseFloat(longitude),
            godownId: targetGodownId,
            billPrintTime: (billPrintTime === '' || billPrintTime === 'none') ? null : billPrintTime,
            minimumOrderValue: minimumOrderValue ? parseFloat(minimumOrderValue) : 0,
        });

        // Handle Business Profile if provided
        const { shopName, shopNameAlt, gstNumber, shopAddress, businessCity, businessPostcode, area, businessArea } = req.body;
        if (shopName || shopAddress) {
            await BusinessProfile.create({
                userId: user.id,
                shopName: shopName || fullname,
                shopNameAlt: shopNameAlt || '',
                gstNumber,
                shopAddress: shopAddress || city || '',
                area: area || businessArea || null,
                city: businessCity || city || '',
                postcode: businessPostcode || postcode || '',
            });
        }

        const safeUser = await User.findByPk(user.id, { attributes: SAFE_ATTRIBUTES });

        logActivity(req, {
            module: 'Party Management',
            action: 'CREATE',
            description: `Created new Customer/Party "${fullname}" (${number})`,
            metadata: { userId: user.id }
        });

        return sendSuccessResponse(res, HTTP_STATUS.CREATED, 'User created successfully.', safeUser);
    } catch (error) {
        next(error);
    }
};

/**
 * Auto-sync: Any party with >= 30 days of no orders gets their kycverification set to 'pending'
 * NOTE: Users whose kycverification was updated within the last 7 days are skipped (admin grace period).
 */
export const syncInactivePartiesReKYC = async () => {
    try {
        const CANCELLED_STATUSES = "'Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'";
        const [results, metadata] = await sequelize.query(`
            UPDATE users
            SET kycverification = 'pending',
                "kycVerifiedAt" = NULL
            WHERE kycverification = 'verified'
              AND status != 'Deleted'
              AND "updatedAt" < NOW() - INTERVAL '7 days'
              AND ("kycVerifiedAt" IS NULL OR "kycVerifiedAt" < NOW() - INTERVAL '7 days')
              AND (
                  -- Has non-cancelled orders, but latest order is >= 30 days old
                  (
                      EXISTS (
                          SELECT 1 FROM orders o
                          WHERE o."userId" = users.id
                            AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                            AND o."deletedAt" IS NULL
                      )
                      AND (
                          SELECT MAX(COALESCE(o."orderDate", o."createdAt"))
                          FROM orders o
                          WHERE o."userId" = users.id
                            AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                            AND o."deletedAt" IS NULL
                      ) < CURRENT_DATE - INTERVAL '30 days'
                  )
                  OR
                  -- Has NO orders and registered >= 30 days ago
                  (
                      NOT EXISTS (
                          SELECT 1 FROM orders o
                          WHERE o."userId" = users.id
                            AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                            AND o."deletedAt" IS NULL
                      )
                      AND users."createdAt" < CURRENT_DATE - INTERVAL '30 days'
                  )
              )
        `);
        return metadata?.rowCount || 0;
    } catch (error) {
        console.error('[Re-KYC Sync Error]:', error.message);
        return 0;
    }
};

/**
 * Party filters of the Users page (search, KYC, route, round timing, godown); Deleted parties never included.
 * Used by the list, its Due / Jama boxes and the Due / Jama popup, so all of them always agree.
 */
const buildUserSearchWhere = ({ search = '', kycverification, routeCategoryId, deliveryRoundTiming, godownId } = {}) => {
    const searchWhere = {
        status: { [Op.ne]: 'Deleted' }
    };
    if (search) {
        searchWhere[Op.or] = [
            { fullname: { [Op.iLike]: `%${search}%` } },
            { number: { [Op.iLike]: `%${search}%` } },
            { email: { [Op.iLike]: `%${search}%` } },
            { '$businessProfile.shopName$': { [Op.iLike]: `%${search}%` } },
            { '$businessProfile.shopNameAlt$': { [Op.iLike]: `%${search}%` } }
        ];
    }
    if (kycverification) searchWhere.kycverification = kycverification;
    if (routeCategoryId) {
        if (typeof routeCategoryId === 'string' && routeCategoryId.includes(',')) {
            searchWhere.routeCategoryId = { [Op.in]: routeCategoryId.split(',') };
        } else {
            searchWhere.routeCategoryId = routeCategoryId;
        }
    }
    if (deliveryRoundTiming) searchWhere.deliveryRoundTiming = deliveryRoundTiming;
    if (godownId) searchWhere.godownId = godownId;
    return searchWhere;
};

/**
 * @desc    Parties behind the Users page boxes: type=due → balance above zero (baki),
 *          type=jama → balance below zero (advance we hold). Same filters as the list.
 * @route   GET /api/admin/users/party-balances?type=due|jama&search=&kycverification=&routeCategoryId=&godownId=
 */
export const getPartyBalances = async (req, res, next) => {
    try {
        const type = req.query.type === 'jama' ? 'jama' : 'due';
        const where = {
            ...buildUserSearchWhere(req.query),
            closingBalance: type === 'jama' ? { [Op.lt]: 0 } : { [Op.gt]: 0 }
        };
        const rows = await User.findAll({
            where,
            attributes: [
                'id', 'fullname', 'number', 'city', 'closingBalance',
                // Same rule as the Users list "Last Order" column (cancelled orders not counted)
                [sequelize.literal(`(
                    SELECT MAX(COALESCE(o."orderDate", o."createdAt"))
                    FROM orders o
                    WHERE o."userId" = "User".id
                      AND o."orderStatus" NOT IN ('Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel')
                      AND o."deletedAt" IS NULL
                )`), 'lastOrderDate']
            ],
            include: [{ model: BusinessProfile, as: 'businessProfile', attributes: ['shopName', 'shopNameAlt'], required: false }],
            order: [['closingBalance', type === 'jama' ? 'ASC' : 'DESC']],
            subQuery: false
        });
        const parties = rows.map((u) => ({
            id: u.id,
            shopName: u.businessProfile?.shopName || u.businessProfile?.shopNameAlt || u.fullname || '-',
            fullname: u.fullname || '',
            number: u.number || '',
            city: u.city || '',
            lastOrderDate: u.get('lastOrderDate') || null,
            amount: Math.round(Math.abs(parseFloat(u.closingBalance || 0)) * 100) / 100
        }));
        const total = Math.round(parties.reduce((s, p) => s + p.amount, 0) * 100) / 100;
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Party balances fetched.', { type, total, count: parties.length, parties });
    } catch (error) {
        next(error);
    }
};

export const getAllUsers = async (req, res, next) => {
    try {
        const { page = 1, limit = 50, search = '', status, kycverification, routeCategoryId, deliveryRoundTiming, godownId } = req.query;
        const { limit: limitOptions, offset } = getPaginationOptions(req.query);

        const searchWhere = buildUserSearchWhere({ search, kycverification, routeCategoryId, deliveryRoundTiming, godownId });

        const CANCELLED_STATUSES = "'Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'";
        const where = { ...searchWhere };

        const IS_RKYC_SQL = `(
            (
                EXISTS (
                    SELECT 1 FROM orders o
                    WHERE o."userId" = "User".id
                      AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                      AND o."deletedAt" IS NULL
                )
                AND (
                    SELECT MAX(COALESCE(o."orderDate", o."createdAt"))
                    FROM orders o
                    WHERE o."userId" = "User".id
                      AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                      AND o."deletedAt" IS NULL
                ) < CURRENT_DATE - INTERVAL '30 days'
            )
            OR
            (
                NOT EXISTS (
                    SELECT 1 FROM orders o
                    WHERE o."userId" = "User".id
                      AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                      AND o."deletedAt" IS NULL
                )
                AND "User"."createdAt" < CURRENT_DATE - INTERVAL '30 days'
            )
        )`;

        const DAILY_ORDER_SQL = `EXISTS (
            SELECT 1 FROM orders o
            WHERE o."userId" = "User".id
              AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
              AND o."deletedAt" IS NULL
              AND COALESCE(o."orderDate", o."createdAt") >= CURRENT_DATE - INTERVAL '2 days'
            HAVING COUNT(DISTINCT DATE(COALESCE(o."orderDate", o."createdAt"))) >= 3
        )`;

        const RKYC_CONDITION_SQL = `(
            ${IS_RKYC_SQL}
            AND ("User".kycverification IS NULL OR "User".kycverification != 'verified')
        )`;

        const KYC_PENDING_SQL = `(
            NOT ${IS_RKYC_SQL}
            AND ("User".kycverification IS NULL OR "User".kycverification != 'verified')
            AND NOT EXISTS (
                SELECT 1 FROM orders o
                WHERE o."userId" = "User".id
                  AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                  AND o."deletedAt" IS NULL
            )
        )`;

        const NON_ORDER_SQL = `(
            "User".kycverification = 'verified'
            AND NOT EXISTS (
                SELECT 1 FROM orders o
                WHERE o."userId" = "User".id
                  AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                  AND o."deletedAt" IS NULL
            )
        )`;

        const START_ORDER_SQL = `(
            EXISTS (
                SELECT 1 FROM orders o
                WHERE o."userId" = "User".id
                  AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                  AND o."deletedAt" IS NULL
            )
            AND NOT (${DAILY_ORDER_SQL})
            AND NOT (${RKYC_CONDITION_SQL})
        )`;

        const PARTY_DUE_SQL = `(
            COALESCE("User"."closingBalance", 0) > 0
        )`;

        if (status === 'Daily Order') {
            where[Op.and] = [
                ...(where[Op.and] || []),
                sequelize.literal(DAILY_ORDER_SQL)
            ];
        } else if (status === 'Kyc Pending') {
            where[Op.and] = [
                ...(where[Op.and] || []),
                sequelize.literal(KYC_PENDING_SQL)
            ];
        } else if (status === 'Non Order') {
            where[Op.and] = [
                ...(where[Op.and] || []),
                sequelize.literal(NON_ORDER_SQL)
            ];
        } else if (status === 'Start Order') {
            where[Op.and] = [
                ...(where[Op.and] || []),
                sequelize.literal(START_ORDER_SQL)
            ];
        } else if (status === 'R-KYC Pending' || status === 'Rkyc Pending') {
            where[Op.and] = [
                ...(where[Op.and] || []),
                sequelize.literal(RKYC_CONDITION_SQL)
            ];
        } else if (status === 'Party Due') {
            where[Op.and] = [
                ...(where[Op.and] || []),
                sequelize.literal(PARTY_DUE_SQL)
            ];
        } else if (status && status !== 'All') {
            where.status = status;
        }

        const include = [
            {
                model: BusinessProfile,
                as: 'businessProfile',
                attributes: ['id', 'shopName', 'shopNameAlt', 'shopAddress', 'area', 'postcode']
            },
            {
                model: RouteCategory,
                as: 'routeCategory',
                attributes: ['id', 'name', 'pincode']
            },
            {
                model: Godown,
                as: 'assignedGodown',
                attributes: ['id', 'name']
            }
        ];

        const countInclude = search ? [
            {
                model: BusinessProfile,
                as: 'businessProfile',
                attributes: ['id', 'shopName', 'shopNameAlt'],
                required: false
            }
        ] : [];

        // Parallel status counts (All, Kyc Pending, R-KYC Pending, Non Order, Start Order, Daily Order, Party Due)
        const [
            totalCount,
            dailyOrderCount,
            kycPendingCount,
            nonOrderCount,
            startOrderCount,
            rkycPendingCount,
            partyDueCount,
            activeCount,
            inactiveCount,
            deletedCount
        ] = await Promise.all([
            User.count({ where: searchWhere, include: countInclude, distinct: true, col: 'id' }),
            User.count({
                where: {
                    ...searchWhere,
                    [Op.and]: [
                        sequelize.literal(DAILY_ORDER_SQL)
                    ]
                },
                include: countInclude,
                distinct: true,
                col: 'id'
            }),
            User.count({
                where: {
                    ...searchWhere,
                    [Op.and]: [
                        sequelize.literal(KYC_PENDING_SQL)
                    ]
                },
                include: countInclude,
                distinct: true,
                col: 'id'
            }),
            User.count({
                where: {
                    ...searchWhere,
                    [Op.and]: [
                        sequelize.literal(NON_ORDER_SQL)
                    ]
                },
                include: countInclude,
                distinct: true,
                col: 'id'
            }),
            User.count({
                where: {
                    ...searchWhere,
                    [Op.and]: [
                        sequelize.literal(START_ORDER_SQL)
                    ]
                },
                include: countInclude,
                distinct: true,
                col: 'id'
            }),
            User.count({
                where: {
                    ...searchWhere,
                    [Op.and]: [
                        sequelize.literal(RKYC_CONDITION_SQL)
                    ]
                },
                include: countInclude,
                distinct: true,
                col: 'id'
            }),
            User.count({
                where: {
                    ...searchWhere,
                    [Op.and]: [
                        sequelize.literal(PARTY_DUE_SQL)
                    ]
                },
                include: countInclude,
                distinct: true,
                col: 'id'
            }),
            User.count({ where: { ...searchWhere, status: 'Active' }, include: countInclude, distinct: true, col: 'id' }),
            User.count({ where: { ...searchWhere, status: 'Inactive' }, include: countInclude, distinct: true, col: 'id' }),
            User.count({ where: { ...searchWhere, status: 'Deleted' }, include: countInclude, distinct: true, col: 'id' }),
        ]);

        // Total baki of all Party Due parties (same filter as the Party Due count)
        const partyDueTotalRow = await User.findOne({
            where: {
                ...searchWhere,
                [Op.and]: [
                    sequelize.literal(PARTY_DUE_SQL)
                ]
            },
            include: search ? [{ model: BusinessProfile, as: 'businessProfile', attributes: [], required: false }] : [],
            attributes: [[sequelize.fn('COALESCE', sequelize.fn('SUM', sequelize.col('User.closingBalance')), 0), 'total']],
            subQuery: false,
            raw: true
        });
        const partyDueTotal = Math.round(parseFloat(partyDueTotalRow?.total || 0) * 100) / 100;

        // Total jama (advance we hold for parties): parties whose balance is below zero, same filters
        const partyJamaRow = await User.findOne({
            where: {
                ...searchWhere,
                [Op.and]: [
                    sequelize.literal('(COALESCE("User"."closingBalance", 0) < 0)')
                ]
            },
            include: search ? [{ model: BusinessProfile, as: 'businessProfile', attributes: [], required: false }] : [],
            attributes: [
                [sequelize.fn('COALESCE', sequelize.fn('SUM', sequelize.literal('-"User"."closingBalance"')), 0), 'total'],
                [sequelize.fn('COUNT', sequelize.fn('DISTINCT', sequelize.col('User.id'))), 'count']
            ],
            subQuery: false,
            raw: true
        });
        const partyJamaTotal = Math.round(parseFloat(partyJamaRow?.total || 0) * 100) / 100;
        const partyJamaCount = Number(partyJamaRow?.count || 0);

        const statusCounts = {
            '': totalCount,
            'All': totalCount,
            'Party Due': partyDueCount,
            'Kyc Pending': kycPendingCount,
            'R-KYC Pending': rkycPendingCount,
            'Rkyc Pending': rkycPendingCount,
            'Non Order': nonOrderCount,
            'Start Order': startOrderCount,
            'Daily Order': dailyOrderCount,
            Active: activeCount,
            Inactive: inactiveCount,
            Deleted: deletedCount
        };

        // Calculate user counts by routeCategory, deliveryRoundTiming, and godownId in parallel
        const routeCountWhere = { ...where };
        delete routeCountWhere.routeCategoryId;
        routeCountWhere.routeCategoryId = { [Op.ne]: null };

        const timingCountWhere = { ...where };
        delete timingCountWhere.deliveryRoundTiming;
        timingCountWhere.deliveryRoundTiming = { [Op.ne]: null };

        const godownCountWhere = { ...where };
        delete godownCountWhere.godownId;
        godownCountWhere.godownId = { [Op.ne]: null };

        const [routeCountsRaw, timingCountsRaw, godownCountsRaw] = await Promise.all([
            User.count({
                where: routeCountWhere,
                include: countInclude,
                distinct: true,
                col: 'id',
                group: ['routeCategoryId']
            }),
            User.count({
                where: timingCountWhere,
                include: countInclude,
                distinct: true,
                col: 'id',
                group: ['deliveryRoundTiming']
            }),
            User.count({
                where: godownCountWhere,
                include: countInclude,
                distinct: true,
                col: 'id',
                group: ['godownId']
            })
        ]);

        const routeCounts = {};
        if (Array.isArray(routeCountsRaw)) {
            routeCountsRaw.forEach(r => {
                const id = r.routeCategoryId;
                if (id) {
                    routeCounts[id] = parseInt(r.count || 0, 10);
                }
            });
        }

        const timingCounts = {};
        if (Array.isArray(timingCountsRaw)) {
            timingCountsRaw.forEach(r => {
                const timing = r.deliveryRoundTiming;
                if (timing) {
                    timingCounts[timing] = parseInt(r.count || 0, 10);
                }
            });
        }

        const godownCounts = {};
        if (Array.isArray(godownCountsRaw)) {
            godownCountsRaw.forEach(r => {
                const id = r.godownId;
                if (id) {
                    godownCounts[id] = parseInt(r.count || 0, 10);
                }
            });
        }

        const queryAttributes = {
            exclude: ['password', 'logintoken', 'fcmtoken'],
            include: [
                [
                    sequelize.literal(`(
                        SELECT COUNT(o.id)
                        FROM orders o
                        WHERE o."userId" = "User".id
                          AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                          AND o."deletedAt" IS NULL
                    )`),
                    'orderCount'
                ],
                [
                    sequelize.literal(`(
                        SELECT MAX(COALESCE(o."orderDate", o."createdAt"))
                        FROM orders o
                        WHERE o."userId" = "User".id
                          AND o."orderStatus" NOT IN (${CANCELLED_STATUSES})
                          AND o."deletedAt" IS NULL
                    )`),
                    'lastOrderDate'
                ]
            ]
        };

        if (req.query.paginate === 'false') {
            const users = await User.findAll({ 
                where, 
                attributes: queryAttributes, 
                include,
                order: [['createdAt', 'DESC']]
            });
            return sendSuccessResponse(res, HTTP_STATUS.OK, 'Users fetched.', users);
        }

        const { count, rows } = await User.findAndCountAll({
            where,
            attributes: queryAttributes,
            include,
            limit: limitOptions,
            offset,
            order: [['createdAt', 'DESC']],
            distinct: true,
            subQuery: false
        });

        const responseData = formatPaginatedResponse({ count, rows }, page, limitOptions);
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Users fetched.', {
            ...responseData,
            statusCounts,
            partyDueTotal,
            partyJamaTotal,
            partyJamaCount,
            routeCounts,
            timingCounts,
            godownCounts
        });
    } catch (error) {
        next(error);
    }
};

export const getUserById = async (req, res, next) => {
    try {
        const user = await User.findByPk(req.params.id, { 
            attributes: SAFE_ATTRIBUTES,
            include: [
                { model: CustomLevel, as: 'rewardLevel', attributes: ['id', 'name'] },
                { model: BusinessProfile, as: 'businessProfile' },
                { model: RouteCategory, as: 'routeCategory', attributes: ['id', 'name', 'pincode'] },
                { model: RouteSection, as: 'routeSection', attributes: ['id', 'name', 'areaCategoryIds'] },
                { model: Godown, as: 'assignedGodown', attributes: ['id', 'name'] }
            ]
        });
        if (!user) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'User not found.');

        // Centralized calculation of customer's unpaid due and available credit (Single Source of Truth)
        const creditData = await getCustomerCreditFinancials({ userId: user.id, user });

        const userData = user.toJSON ? user.toJSON() : user;
        userData.baseCreditLimit = creditData.baseCreditLimit;
        userData.creditLimit = creditData.baseCreditLimit;
        userData.creditline = creditData.baseCreditLimit;
        userData.usedCredit = creditData.usedCredit;
        userData.totalUnpaidDue = creditData.totalUnpaidDue;
        userData.totalDue = creditData.totalDue;
        userData.availableCredit = creditData.availableCredit;
        userData.availableDue = creditData.availableCredit;
        userData.creditAmount = creditData.availableCredit;
        userData.pastDueOrders = creditData.pastDueOrders;
        userData.advanceJama = creditData.advanceJama;

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'User fetched.', userData);
    } catch (error) {
        next(error);
    }
};

/**
 * Dedicated API to fetch live customer credit info
 * GET /api/admin/users/:id/credit
 */
export const getUserCreditInfo = async (req, res, next) => {
    try {
        const { id } = req.params;
        const creditData = await getCustomerCreditFinancials({ userId: id });
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Customer credit info fetched successfully.', creditData);
    } catch (error) {
        next(error);
    }
};

export const updateUser = async (req, res, next) => {
    try {
        const { fullname, email, dialcode, number, city, postcode, password, showtabacco, creditline, blockcredit, applevel, status, kycverification, routeCategoryId, routeSectionId, deliveryRoundId, latitude, longitude, godownId, billPrintTime, minimumOrderValue } = req.body;
        const user = await User.findByPk(req.params.id);
        if (!user) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'User not found.');

        if (number && number !== user.number) {
            const existing = await User.findOne({ where: { number } });
            if (existing) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Number already in use.');
        }

        let finalDeliveryRoundId = undefined;
        let finalDeliveryRoundTiming = undefined;

        if (deliveryRoundId !== undefined) {
            if (deliveryRoundId === '' || deliveryRoundId === null || deliveryRoundId === 'none') {
                finalDeliveryRoundId = null;
                finalDeliveryRoundTiming = null;
            } else {
                finalDeliveryRoundId = deliveryRoundId;
                const settings = await AppSettings.findOne();
                let matched = false;
                if (settings && Array.isArray(settings.deliveryRoundSchedules) && settings.deliveryRoundSchedules.length > 0) {
                    const normalizedSchedules = settings.deliveryRoundSchedules.map((round, index) => ({
                        id: round.id || `round_${index + 1}`,
                        ...round
                    }));
                    const matchedRound = normalizedSchedules.find(r => r.id === deliveryRoundId);
                    if (matchedRound) {
                        finalDeliveryRoundTiming = matchedRound.time || `${matchedRound.start || ''} - ${matchedRound.end || ''}`;
                        matched = true;
                    }
                }
                if (!matched) {
                    const morningStart = settings?.morningDeliveryStart || '08:00';
                    const morningEnd = settings?.morningDeliveryEnd || '13:00';
                    const eveningStart = settings?.eveningDeliveryStart || '15:00';
                    const eveningEnd = settings?.eveningDeliveryEnd || '17:00';

                    if (deliveryRoundId === 'morning_round_1') {
                        finalDeliveryRoundTiming = `${morningStart} - ${morningEnd}`;
                    } else if (deliveryRoundId === 'evening_round_1') {
                        finalDeliveryRoundTiming = `${eveningStart} - ${eveningEnd}`;
                    } else {
                        finalDeliveryRoundTiming = null;
                    }
                }
            }
        }

        let targetCreditline = user.creditline;
        if (creditline !== undefined) {
            targetCreditline = Math.max(0, parseFloat(creditline) || 0);
        }

        const updateData = {
            fullname: fullname ?? user.fullname,
            email: email ?? user.email,
            dialcode: dialcode ?? user.dialcode,
            number: number ?? user.number,
            city: city ?? user.city,
            postcode: postcode ?? user.postcode,
            showtabacco: showtabacco !== undefined ? showtabacco : user.showtabacco,
            creditline: targetCreditline,
            blockcredit: blockcredit !== undefined ? blockcredit : ((targetCreditline > 0 && user.blockcredit) ? false : user.blockcredit),
            applevel: (applevel === '' || applevel === undefined) ? (applevel === '' ? null : user.applevel) : applevel,
            routeCategoryId: (routeCategoryId === '' || routeCategoryId === undefined || routeCategoryId === 'none') ? (routeCategoryId === '' || routeCategoryId === 'none' ? null : user.routeCategoryId) : routeCategoryId,
            routeSectionId: (routeSectionId === '' || routeSectionId === undefined || routeSectionId === 'none') ? (routeSectionId === '' || routeSectionId === 'none' ? null : user.routeSectionId) : routeSectionId,
            deliveryRoundId: finalDeliveryRoundId !== undefined ? finalDeliveryRoundId : user.deliveryRoundId,
            deliveryRoundTiming: finalDeliveryRoundTiming !== undefined ? finalDeliveryRoundTiming : user.deliveryRoundTiming,
            status: status ?? user.status,
            kycverification: kycverification ?? user.kycverification,
            kycVerifiedAt: (kycverification === 'verified') 
                ? (user.kycverification === 'verified' && user.kycVerifiedAt ? user.kycVerifiedAt : new Date())
                : (kycverification === 'pending' ? null : user.kycVerifiedAt),
            latitude: (latitude === '' || latitude === undefined) ? (latitude === '' ? null : user.latitude) : (latitude === null ? null : parseFloat(latitude)),
            longitude: (longitude === '' || longitude === undefined) ? (longitude === '' ? null : user.longitude) : (longitude === null ? null : parseFloat(longitude)),
            godownId: (godownId === '' || godownId === undefined) ? (godownId === '' ? null : user.godownId) : godownId,
            billPrintTime: billPrintTime !== undefined ? ((billPrintTime === '' || billPrintTime === 'none') ? null : billPrintTime) : user.billPrintTime,
            minimumOrderValue: minimumOrderValue !== undefined ? (minimumOrderValue === '' ? 0 : parseFloat(minimumOrderValue)) : user.minimumOrderValue,
        };
        if (password) updateData.password = password;

        await user.update(updateData);

        // Handle Business Profile update
        const { shopName, shopNameAlt, gstNumber, shopAddress, businessCity, businessPostcode, area, businessArea } = req.body;
        const targetArea = area !== undefined ? area : (businessArea !== undefined ? businessArea : undefined);
        if (shopName || shopNameAlt || shopAddress || gstNumber || businessCity || businessPostcode || targetArea !== undefined) {
            const [profile, created] = await BusinessProfile.findOrCreate({
                where: { userId: user.id },
                defaults: {
                    shopName: shopName || user.fullname,
                    shopNameAlt: shopNameAlt || '',
                    gstNumber,
                    shopAddress: shopAddress || user.city || '',
                    area: targetArea || null,
                    city: businessCity || user.city || '',
                    postcode: businessPostcode || user.postcode || '',
                }
            });

            if (!created) {
                const profileUpdates = {
                    shopName: shopName ?? profile.shopName,
                    shopNameAlt: shopNameAlt ?? profile.shopNameAlt,
                    gstNumber: gstNumber ?? profile.gstNumber,
                    shopAddress: shopAddress ?? profile.shopAddress,
                    city: businessCity ?? profile.city,
                    postcode: businessPostcode ?? profile.postcode,
                };
                if (targetArea !== undefined) profileUpdates.area = targetArea;
                await profile.update(profileUpdates);
            }
        }

        const updatedUser = await User.findByPk(req.params.id, { 
            attributes: SAFE_ATTRIBUTES,
            include: [
                { model: BusinessProfile, as: 'businessProfile' },
                { model: RouteCategory, as: 'routeCategory', attributes: ['id', 'name', 'pincode'] },
                { model: Godown, as: 'assignedGodown', attributes: ['id', 'name'] }
            ]
        });

        logActivity(req, {
            module: 'Party Management',
            action: 'UPDATE',
            description: `Updated Customer/Party "${user.fullname}"`,
            metadata: { userId: user.id }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'User updated successfully.', updatedUser);
    } catch (error) {
        next(error);
    }
};

export const deleteUser = async (req, res, next) => {
    const t = await User.sequelize.transaction();
    try {
        const user = await User.findByPk(req.params.id, { transaction: t });
        if (!user) {
            await t.rollback();
            return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'User not found.');
        }

        const userName = user.fullname;
        
        // Delete associated records first to avoid foreign key issues
        await BusinessProfile.destroy({ where: { userId: user.id }, transaction: t });
        await Cart.destroy({ where: { userId: user.id }, transaction: t });
        await Wishlist.destroy({ where: { userId: user.id }, transaction: t });
        await PartyCalling.destroy({ where: { userId: user.id }, transaction: t });
        await HelpSupport.destroy({ where: { userId: user.id }, force: true, transaction: t });
        await SalesReturn.destroy({ where: { userId: user.id }, force: true, transaction: t });
        
        // Dissociate orders (setting userId to null)
        await Order.update({ userId: null }, { where: { userId: user.id }, transaction: t });
        
        // Now delete the user itself
        await user.destroy({ transaction: t });
        
        await t.commit();

        logActivity(req, {
            module: 'Party Management',
            action: 'DELETE',
            description: `Deleted Customer/Party "${userName}"`,
            metadata: { userId: req.params.id }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'User deleted completely from database.');
    } catch (error) {
        await t.rollback();
        next(error);
    }
};

export const getUserAnalytics = async (req, res, next) => {
    try {
        const userId = req.params.id;
        const user = await User.findByPk(userId, { 
            attributes: SAFE_ATTRIBUTES,
            include: [{ model: CustomLevel, as: 'rewardLevel', attributes: ['id', 'name'] }]
        });
        if (!user) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'User not found.');

        const totalOrders = await Order.count({
            where: { userId, orderStatus: { [Op.ne]: 'Cancelled' } }
        });

        const totalSpent = await Order.sum('totalAmount', {
            where: { userId, orderStatus: { [Op.ne]: 'Cancelled' } }
        }) || 0;

        const recentOrders = await Order.findAll({
            where: { userId, orderStatus: { [Op.ne]: 'Cancelled' } },
            order: [['createdAt', 'DESC']],
            include: [
                {
                    model: OrderItem,
                    as: 'items',
                    include: [{ model: Product, as: 'product', attributes: ['name'] }]
                }
            ]
        });

        const avgOrderValue = totalOrders > 0 ? Math.round(totalSpent / totalOrders) : 0;
        const lastOrderDate = recentOrders.length > 0 ? recentOrders[0].createdAt : null;

        const analytics = {
            user,
            stats: {
                totalSpent,
                totalOrders,
                avgOrderValue,
                lastOrderDate,
                preferredCategory: 'N/A'
            },
            recentOrders
        };

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'User analytics fetched.', analytics);
    } catch (error) {
        next(error);
    }
};

/**
 * @desc    Assign a party (user) to a specific godown
 * @route   PATCH /api/admin/users/:id/assign-godown
 * @access  Private (Admin)
 */
export const assignUserGodown = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { godownId } = req.body; // null to remove assignment

        const user = await User.findByPk(id, { attributes: SAFE_ATTRIBUTES });
        if (!user) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Party not found.');

        await user.update({ godownId: godownId || null });

        return sendSuccessResponse(res, HTTP_STATUS.OK, godownId ? 'Party assigned to godown.' : 'Party godown assignment removed.', {
            id: user.id,
            fullname: user.fullname,
            godownId: user.godownId,
        });
    } catch (error) {
        next(error);
    }
};



