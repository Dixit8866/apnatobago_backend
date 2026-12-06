import { Op } from 'sequelize';
import { Vendor, PurchaseBill, VendorPayment, VendorOrder, BankSetting } from '../../models/index.js';
import { sendSuccessResponse, sendErrorResponse } from '../../utils/response.util.js';
import HTTP_STATUS from '../../constants/httpStatusCodes.js';
import logger from '../../logger/apiLogger.js';
import { logActivity } from '../../helpers/activityLog.helper.js';

/**
 * Vendor History (Purchase, Payment & Ledger):
 *   Balance = Purchase Bills − (Cash + Online + Kupan given to the vendor).
 *   Purchase counts on the bill's receivedDate, payments on paymentDate (India dates).
 *   Opening = balance before the From date, Pending Balance = balance at the end of the To date.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const todayIST = () => new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
const isYMD = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

/** { start, end } for India dates; no From = from the beginning, no To = up to now (end of today). */
const readRange = (query) => {
    const start = isYMD(query.startDate) ? new Date(`${query.startDate}T00:00:00.000+05:30`) : new Date(0);
    const endDay = isYMD(query.endDate) ? query.endDate : todayIST();
    const end = new Date(new Date(`${endDay}T00:00:00.000+05:30`).getTime() + DAY_MS);
    return { start, end };
};

const vendorCode = (v) => v.vendorId || `VND-${String(v.id).slice(0, 6).toUpperCase()}`;

/**
 * @desc    Vendor-wise Purchase / Payment / Kupan / Pending Balance for a period, with totals
 * @route   GET /api/admin/vendor-history?startDate=&endDate=&vendorId=&search=
 * @access  Private (Admin)
 */
export const getVendorHistory = async (req, res) => {
    try {
        const { start, end } = readRange(req.query);
        const search = String(req.query.search || '').trim();
        const vendorWhere = { status: { [Op.ne]: 'Deleted' } };
        if (UUID_RE.test(String(req.query.vendorId || ''))) vendorWhere.id = req.query.vendorId;
        if (search) {
            vendorWhere[Op.or] = [
                { name: { [Op.iLike]: `%${search}%` } },
                { companyName: { [Op.iLike]: `%${search}%` } },
                { vendorId: { [Op.iLike]: `%${search}%` } },
            ];
        }

        const vendors = await Vendor.findAll({ where: vendorWhere, attributes: ['id', 'name', 'companyName', 'vendorId', 'phoneNumber', 'whatsappNumber'], order: [['name', 'ASC']] });
        const ids = vendors.map(v => v.id);
        const [bills, payments] = ids.length
            ? await Promise.all([
                PurchaseBill.findAll({ where: { vendorId: ids, receivedDate: { [Op.lt]: end } }, attributes: ['vendorId', 'totalAmount', 'receivedDate'], raw: true }),
                VendorPayment.findAll({ where: { vendorId: ids, paymentDate: { [Op.lt]: end } }, attributes: ['vendorId', 'cash', 'online', 'kupan', 'paymentDate'], raw: true }),
            ])
            : [[], []];

        const lines = new Map(vendors.map(v => [String(v.id), {
            id: v.id,
            name: v.name,
            companyName: v.companyName || '',
            code: vendorCode(v),
            phone: v.whatsappNumber || v.phoneNumber || '',
            opening: 0, purchase: 0, cash: 0, online: 0, kupan: 0, payment: 0, pending: 0,
            bills: 0, payments: 0, transactions: 0, everActive: false,
        }]));

        for (const b of bills) {
            const line = lines.get(String(b.vendorId));
            if (!line) continue;
            line.everActive = true;
            const amt = Number(b.totalAmount) || 0;
            if (new Date(b.receivedDate) < start) { line.opening += amt; continue; }
            line.purchase += amt;
            line.bills += 1;
        }
        for (const p of payments) {
            const line = lines.get(String(p.vendorId));
            if (!line) continue;
            line.everActive = true;
            const cash = Number(p.cash) || 0;
            const online = Number(p.online) || 0;
            const kupan = Number(p.kupan) || 0;
            if (new Date(p.paymentDate) < start) { line.opening -= cash + online + kupan; continue; }
            line.cash += cash;
            line.online += online;
            line.kupan += kupan;
            line.payments += 1;
        }

        const rows = [...lines.values()]
            // Vendors that never had a bill or a payment are left out (unless picked)
            .filter(l => l.everActive || vendorWhere.id)
            .map(({ everActive, ...l }) => {
                const payment = l.cash + l.online;
                return {
                    ...l,
                    opening: r2(l.opening),
                    purchase: r2(l.purchase),
                    cash: r2(l.cash),
                    online: r2(l.online),
                    kupan: r2(l.kupan),
                    payment: r2(payment),
                    pending: r2(l.opening + l.purchase - payment - l.kupan),
                    transactions: l.bills + l.payments,
                };
            })
            .sort((a, b) => (b.pending - a.pending) || a.name.localeCompare(b.name));

        const sum = (k) => r2(rows.reduce((s, r) => s + r[k], 0));
        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Vendor history fetched successfully.', {
            rows,
            totals: {
                vendors: rows.length,
                opening: sum('opening'),
                purchase: sum('purchase'),
                cash: sum('cash'),
                online: sum('online'),
                payment: sum('payment'),
                kupan: sum('kupan'),
                pending: sum('pending'),
                transactions: rows.reduce((s, r) => s + r.transactions, 0),
            },
        });
    } catch (error) {
        logger.error(`[getVendorHistory Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to load vendor history.', error.message);
    }
};

/**
 * @desc    One vendor's ledger for a period, same shape as the Party Ledger: every row has
 *          Opening → Purchase → Total Amount → Cash / Bank / Kupan → Closing, and a row's Closing is the next
 *          row's Opening. Purchase bills on their receivedDate, payments on their paymentDate.
 *          ?search= filters rows by bill / ref no. (balances stay as in the full ledger).
 * @route   GET /api/admin/vendor-history/:vendorId/ledger?startDate=&endDate=&search=
 * @access  Private (Admin)
 */
export const getVendorLedger = async (req, res) => {
    try {
        const { vendorId } = req.params;
        if (!UUID_RE.test(String(vendorId || ''))) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Invalid vendor.');
        const vendor = await Vendor.findByPk(vendorId, { attributes: ['id', 'name', 'companyName', 'vendorId', 'phoneNumber', 'whatsappNumber', 'address', 'gstNumber'] });
        if (!vendor) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Vendor not found.');

        const { start, end } = readRange(req.query);
        const search = String(req.query.search || '').trim().toLowerCase();
        const [bills, payments] = await Promise.all([
            PurchaseBill.findAll({
                where: { vendorId, receivedDate: { [Op.lt]: end } },
                attributes: ['id', 'billNo', 'totalAmount', 'receivedDate', 'note'],
                include: [{ model: VendorOrder, as: 'vendorOrder', attributes: ['orderNo'], required: false }],
                order: [['receivedDate', 'ASC']]
            }),
            VendorPayment.findAll({
                where: { vendorId, paymentDate: { [Op.lt]: end } },
                attributes: ['id', 'paymentDate', 'purchaseBillId', 'cash', 'online', 'bankName', 'kupan', 'note', 'createdBy'],
                order: [['paymentDate', 'ASC']],
                raw: true
            }),
        ]);
        const billNoById = new Map(bills.map(b => [String(b.id), b.billNo]));

        let opening = 0;
        const entries = [];
        for (const b of bills) {
            const amt = Number(b.totalAmount) || 0;
            if (new Date(b.receivedDate) < start) { opening += amt; continue; }
            entries.push({
                type: 'PURCHASE', id: b.id, date: b.receivedDate, ref: b.billNo,
                purchase: r2(amt), cash: 0, bank: 0, kupan: 0, bankName: '',
                note: [b.vendorOrder?.orderNo ? `Order ${b.vendorOrder.orderNo}` : '', b.note || ''].filter(Boolean).join(' • ')
            });
        }
        for (const p of payments) {
            const cash = Number(p.cash) || 0;
            const bank = Number(p.online) || 0;
            const kupan = Number(p.kupan) || 0;
            if (new Date(p.paymentDate) < start) { opening -= cash + bank + kupan; continue; }
            const billNo = p.purchaseBillId ? (billNoById.get(String(p.purchaseBillId)) || '') : '';
            entries.push({
                type: 'PAYMENT', id: p.id, date: p.paymentDate, ref: `PAY-${String(p.id).slice(0, 6).toUpperCase()}`,
                purchase: 0, cash: r2(cash), bank: r2(bank), kupan: r2(kupan), bankName: p.bankName || '',
                billNo, note: [billNo ? `Bill ${billNo}` : '', p.note || ''].filter(Boolean).join(' • '), createdBy: p.createdBy || ''
            });
        }
        // Same day: the bill first, then the money paid on it
        entries.sort((a, b) => (new Date(a.date) - new Date(b.date)) || (a.type === b.type ? 0 : a.type === 'PURCHASE' ? -1 : 1));

        let balance = r2(opening);
        const allRows = entries.map((e, i) => {
            const open = balance;
            const totalAmount = r2(open + e.purchase);
            balance = r2(totalAmount - e.cash - e.bank - e.kupan);
            return { sr: i + 1, ...e, opening: open, totalAmount, closing: balance };
        });
        const rows = search
            ? allRows.filter(r => String(r.ref || '').toLowerCase().includes(search) || String(r.billNo || '').toLowerCase().includes(search) || String(r.note || '').toLowerCase().includes(search))
            : allRows;
        const sum = (k) => r2(allRows.reduce((s, r) => s + r[k], 0));

        // The vendor's latest bills, for "pay against a bill"
        const recentBills = await PurchaseBill.findAll({
            where: { vendorId },
            attributes: ['id', 'billNo', 'totalAmount', 'receivedDate'],
            order: [['receivedDate', 'DESC']],
            limit: 30,
            raw: true
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Vendor ledger fetched successfully.', {
            vendor: { id: vendor.id, name: vendor.name, companyName: vendor.companyName || '', code: vendorCode(vendor), phone: vendor.whatsappNumber || vendor.phoneNumber || '', address: vendor.address || '', gstNumber: vendor.gstNumber || '' },
            summary: {
                opening: r2(opening),
                purchase: sum('purchase'),
                totalAmount: r2(opening + sum('purchase')),
                cash: sum('cash'),
                bank: sum('bank'),
                kupan: sum('kupan'),
                payment: r2(sum('cash') + sum('bank')),
                closing: balance,
            },
            rows,
            bills: recentBills.map(b => ({ id: b.id, billNo: b.billNo, amount: r2(b.totalAmount), date: b.receivedDate })),
        });
    } catch (error) {
        logger.error(`[getVendorLedger Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to load vendor ledger.', error.message);
    }
};

/**
 * Payments set against the bills, bill by bill (Vendor Profile):
 *   a payment made against a bill goes to that bill first; the rest (and payments with no bill) go to the
 *   oldest bill still pending (FIFO). Kupan and money (Cash + Online) are set separately, kupan first.
 *   Money left after every bill is paid = advance.
 */
const allocatePayments = (bills, payments) => {
    const list = bills.map(b => ({ ...b, paid: 0, kupanJama: 0, left: r2(b.amount) }));
    const byId = new Map(list.map(b => [String(b.id), b]));
    let advance = 0;
    const put = (bill, amount, field) => {
        const take = r2(Math.min(bill.left, amount));
        if (take <= 0) return amount;
        bill[field] = r2(bill[field] + take);
        bill.left = r2(bill.left - take);
        return r2(amount - take);
    };
    for (const p of payments) {
        for (const [field, amount] of [['kupanJama', r2(p.kupan)], ['paid', r2(p.cash + p.online)]]) {
            let rest = amount;
            if (rest <= 0) continue;
            const linked = p.purchaseBillId ? byId.get(String(p.purchaseBillId)) : null;
            if (linked) rest = put(linked, rest, field);
            for (const b of list) {
                if (rest <= 0) break;
                if (b.left > 0) rest = put(b, rest, field);
            }
            advance = r2(advance + rest);
        }
    }
    return { bills: list, advance };
};

const billStatus = (b) => (b.left <= 0.005 ? 'Full Paid' : (b.paid + b.kupanJama > 0.005 ? 'Partial' : 'Pending'));

/**
 * @desc    Vendor Profile / Account: cards, Opening + Purchase − Payment = Current Balance for the period, and
 *          Purchase / Payment / Pending / Kupan details. Bill-wise payment = allocatePayments (as on the To date).
 * @route   GET /api/admin/vendor-history/:vendorId/account?startDate=&endDate=
 * @access  Private (Admin)
 */
export const getVendorAccount = async (req, res) => {
    try {
        const { vendorId } = req.params;
        if (!UUID_RE.test(String(vendorId || ''))) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Invalid vendor.');
        const vendor = await Vendor.findByPk(vendorId, { attributes: ['id', 'name', 'companyName', 'vendorId', 'phoneNumber', 'whatsappNumber', 'address', 'gstNumber', 'status'] });
        if (!vendor) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Vendor not found.');

        const { start, end } = readRange(req.query);
        const [billRows, paymentRows, lastBill] = await Promise.all([
            PurchaseBill.findAll({
                where: { vendorId, receivedDate: { [Op.lt]: end } },
                attributes: ['id', 'billNo', 'totalAmount', 'receivedDate', 'note'],
                include: [{ model: VendorOrder, as: 'vendorOrder', attributes: ['id', 'orderNo'], required: false }],
                order: [['receivedDate', 'ASC']]
            }),
            VendorPayment.findAll({
                where: { vendorId, paymentDate: { [Op.lt]: end } },
                attributes: ['id', 'paymentDate', 'purchaseBillId', 'cash', 'online', 'bankName', 'kupan', 'note', 'createdBy'],
                order: [['paymentDate', 'ASC'], ['createdAt', 'ASC']],
                raw: true
            }),
            PurchaseBill.findOne({ where: { vendorId }, attributes: ['receivedDate'], order: [['receivedDate', 'DESC']], raw: true }),
        ]);

        const bills = billRows.map(b => ({
            id: b.id,
            billNo: b.billNo,
            orderNo: b.vendorOrder?.orderNo || '',
            orderId: b.vendorOrder?.id || null,
            date: b.receivedDate,
            amount: r2(b.totalAmount),
            note: b.note || ''
        }));
        const payments = paymentRows.map(p => ({
            id: p.id,
            ref: `PAY-${String(p.id).slice(0, 6).toUpperCase()}`,
            date: p.paymentDate,
            purchaseBillId: p.purchaseBillId,
            cash: r2(p.cash),
            online: r2(p.online),
            kupan: r2(p.kupan),
            bankName: p.bankName || '',
            note: p.note || '',
            createdBy: p.createdBy || ''
        }));
        const { bills: allocated, advance } = allocatePayments(bills, payments);
        const billNoById = new Map(bills.map(b => [String(b.id), b.billNo]));
        const inRange = (d) => new Date(d) >= start;

        let opening = 0, purchase = 0, cash = 0, online = 0, kupan = 0;
        for (const b of bills) { if (inRange(b.date)) purchase += b.amount; else opening += b.amount; }
        for (const p of payments) {
            if (inRange(p.date)) { cash += p.cash; online += p.online; kupan += p.kupan; } else opening -= p.cash + p.online + p.kupan;
        }
        const payment = r2(cash + online);
        const current = r2(opening + purchase - payment - kupan);

        const billRow = (b) => ({
            id: b.id, date: b.date, billNo: b.billNo, orderNo: b.orderNo, orderId: b.orderId, note: b.note,
            amount: b.amount, paid: b.paid, kupan: b.kupanJama, pending: r2(b.left), status: billStatus(b)
        });
        const paymentRow = (p) => ({
            ...p, total: r2(p.cash + p.online + p.kupan),
            billNo: p.purchaseBillId ? (billNoById.get(String(p.purchaseBillId)) || '') : ''
        });
        const purchaseList = allocated.filter(b => inRange(b.date)).map(billRow);
        const paymentList = payments.filter(p => inRange(p.date)).map(paymentRow);
        const pendingList = allocated.filter(b => b.left > 0.005).map(billRow);
        const kupanList = payments.filter(p => inRange(p.date) && p.kupan > 0).map(paymentRow);
        const sum = (list, k) => r2(list.reduce((s, x) => s + (Number(x[k]) || 0), 0));

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'Vendor account fetched successfully.', {
            vendor: {
                id: vendor.id, name: vendor.name, companyName: vendor.companyName || '', code: vendorCode(vendor),
                phone: vendor.whatsappNumber || vendor.phoneNumber || '', address: vendor.address || '', gstNumber: vendor.gstNumber || '', status: vendor.status
            },
            cards: { purchase: r2(purchase), paid: payment, pending: current, lastPurchase: lastBill?.receivedDate || null },
            summary: { opening: r2(opening), purchase: r2(purchase), cash: r2(cash), online: r2(online), payment, kupan: r2(kupan), current, advance },
            purchases: { rows: purchaseList, totals: { amount: sum(purchaseList, 'amount'), paid: sum(purchaseList, 'paid'), kupan: sum(purchaseList, 'kupan'), pending: sum(purchaseList, 'pending') } },
            payments: { rows: paymentList, totals: { cash: sum(paymentList, 'cash'), online: sum(paymentList, 'online'), kupan: sum(paymentList, 'kupan'), total: sum(paymentList, 'total') } },
            pending: { rows: pendingList, totals: { amount: sum(pendingList, 'amount'), paid: sum(pendingList, 'paid'), kupan: sum(pendingList, 'kupan'), pending: sum(pendingList, 'pending') } },
            kupan: { rows: kupanList, totals: { kupan: sum(kupanList, 'kupan') } },
        });
    } catch (error) {
        logger.error(`[getVendorAccount Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to load vendor account.', error.message);
    }
};

/**
 * @desc    Record money given to a vendor: Cash + Online (bank account required) + Kupan, on a date (default today)
 * @route   POST /api/admin/vendor-history/payments   body: { vendorId, paymentDate?, cash, online, bankSettingId, kupan, note }
 * @access  Private (Admin)
 */
export const addVendorPayment = async (req, res) => {
    try {
        const { vendorId, paymentDate, bankSettingId, note, purchaseBillId } = req.body || {};
        if (!UUID_RE.test(String(vendorId || ''))) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'વેન્ડર પસંદ કરો. (Select a vendor)');
        const vendor = await Vendor.findByPk(vendorId, { attributes: ['id', 'name'] });
        if (!vendor) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Vendor not found.');

        const amounts = { cash: r2(req.body.cash), online: r2(req.body.online), kupan: r2(req.body.kupan) };
        if (['cash', 'online', 'kupan'].some(k => !Number.isFinite(Number(req.body[k] || 0)) || Number(req.body[k] || 0) < 0)) {
            return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'રકમ ખોટી છે, 0 કે તેથી વધુ લખો. (Amounts must be 0 or more)');
        }
        const total = r2(amounts.cash + amounts.online + amounts.kupan);
        if (total <= 0) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Cash, Online કે Kupan માંથી કોઈ રકમ લખો. (Enter an amount)');

        let bankName = null;
        if (amounts.online > 0) {
            const account = UUID_RE.test(String(bankSettingId || '')) ? await BankSetting.findByPk(bankSettingId, { attributes: ['id', 'bankName', 'accountName'], paranoid: false }) : null;
            if (!account) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'Online રકમ માટે બેંક ખાતું પસંદ કરો. (Select a bank account for Online)');
            bankName = `${account.bankName || 'Bank'}${account.accountName ? ` • ${account.accountName}` : ''}`;
        }

        // Optional bill this is paid against: must be this vendor's bill
        let linkedBillId = null;
        if (purchaseBillId) {
            const linked = UUID_RE.test(String(purchaseBillId)) ? await PurchaseBill.findOne({ where: { id: purchaseBillId, vendorId }, attributes: ['id'] }) : null;
            if (!linked) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'આ બિલ આ વેન્ડરનું નથી. (Bill does not belong to this vendor)');
            linkedBillId = linked.id;
        }

        // Today → now; an earlier day → noon of that day (India). Never a future day.
        const today = todayIST();
        const day = isYMD(paymentDate) ? paymentDate : today;
        if (day > today) return sendErrorResponse(res, HTTP_STATUS.BAD_REQUEST, 'આગળની તારીખ ન ચાલે. (Date cannot be in the future)');
        const when = day === today ? new Date() : new Date(`${day}T12:00:00.000+05:30`);

        const adminUser = req.admin || req.user;
        const payment = await VendorPayment.create({
            vendorId,
            paymentDate: when,
            purchaseBillId: linkedBillId,
            cash: amounts.cash,
            online: amounts.online,
            bankSettingId: amounts.online > 0 ? bankSettingId : null,
            bankName,
            kupan: amounts.kupan,
            amount: total,
            note: String(note || '').trim() || null,
            createdById: adminUser?.id || null,
            createdBy: adminUser?.name || adminUser?.fullname || 'Admin',
        });

        logActivity(req, {
            module: 'Vendor Payments',
            action: 'PAYMENT',
            description: `Paid vendor ${vendor.name} on ${day}: Cash ₹${amounts.cash}, Online ₹${amounts.online}${bankName ? ` (${bankName})` : ''}, Kupan ₹${amounts.kupan}`,
            metadata: { paymentId: payment.id, vendorId, ...amounts, day }
        });

        return sendSuccessResponse(res, HTTP_STATUS.CREATED, 'પેમેન્ટ ઉમેરાઈ ગયું. (Vendor payment added)', payment);
    } catch (error) {
        logger.error(`[addVendorPayment Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to add vendor payment.', error.message);
    }
};

/**
 * @desc    Remove a vendor payment entered by mistake (soft delete, logged)
 * @route   DELETE /api/admin/vendor-history/payments/:id
 * @access  Private (Admin)
 */
export const deleteVendorPayment = async (req, res) => {
    try {
        const payment = await VendorPayment.findByPk(req.params.id, { include: [{ model: Vendor, as: 'vendor', attributes: ['name'] }] });
        if (!payment) return sendErrorResponse(res, HTTP_STATUS.NOT_FOUND, 'Payment not found.');
        await payment.destroy();

        logActivity(req, {
            module: 'Vendor Payments',
            action: 'DELETE',
            description: `Removed vendor payment of ${payment.vendor?.name || 'vendor'}: Cash ₹${payment.cash}, Online ₹${payment.online}, Kupan ₹${payment.kupan}`,
            metadata: { paymentId: payment.id, vendorId: payment.vendorId }
        });

        return sendSuccessResponse(res, HTTP_STATUS.OK, 'પેમેન્ટ કાઢી નાખ્યું. (Vendor payment removed)');
    } catch (error) {
        logger.error(`[deleteVendorPayment Error]: ${error.message}`, { stack: error.stack });
        return sendErrorResponse(res, HTTP_STATUS.INTERNAL_SERVER_ERROR, 'Failed to remove vendor payment.', error.message);
    }
};
