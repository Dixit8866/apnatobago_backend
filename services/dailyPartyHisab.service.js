import { Op } from 'sequelize';
import sequelize from '../config/db.js';
import { Order, User, BusinessProfile, OutletOrder, OutletCashAdjustment, BankSetting } from '../models/index.js';
import { buildPartyLedgersBulk } from './partyLedger.service.js';
import logger from '../logger/apiLogger.js';

/**
 * Daily Order No. Hisab — every party that has started ordering, one line each, for one day (India time),
 * highest closing balance first, taken from the Party Ledger:
 *   Opening + Today Sales + Extra Income − Cash − Bank − Kupan − Return = Closing
 *   (Extra Income exists only on the Outlet Orders line)
 * Opening / Closing are the party's running ledger balance at the start / end of the day, so this page
 * always agrees with the Party Ledger (nothing is stored here: every load reads the ledger again).
 * Like the ledger, a bill counts only after its payment is verified; bills of the day still waiting for
 * Payment Verify are listed separately (pending) and not added.
 */

const CANCELLED_STATUSES = ['Cancelled', 'Admin Cancel', 'User Cancel', 'Delivery Boy Cancel'];
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const sum = (rows, key) => r2(rows.reduce((s, r) => s + (Number(r[key]) || 0), 0));
const last10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);
const billSortKey = (no) => Number(String(no || '').replace(/\D/g, '')) || Number.MAX_SAFE_INTEGER;
const signedOpening = (u) => {
    const raw = Math.max(0, Number(u?.openingBalance || 0));
    return String(u?.openingBalanceType || 'CR').toUpperCase() === 'DR' ? -raw : raw;
};

/** Today's date in India as YYYY-MM-DD. */
export const todayIST = () => new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10);

/**
 * Parties that have started ordering: at least one order that is not cancelled
 * (by userId, or by the party's phone like the Party Ledger). Parties that never ordered are not listed.
 */
const findOrderingParties = async () => {
    const notCancelled = CANCELLED_STATUSES.map((s) => `'${s}'`).join(', ');
    const [orderUsers, orderPhones] = await Promise.all([
        sequelize.query(`SELECT DISTINCT "userId" AS id FROM orders WHERE "deletedAt" IS NULL AND "userId" IS NOT NULL AND "orderStatus" NOT IN (${notCancelled})`, { type: 'SELECT' }),
        sequelize.query(`SELECT DISTINCT RIGHT(REGEXP_REPLACE("customerNumber", '[^0-9]', '', 'g'), 10) AS phone FROM orders WHERE "deletedAt" IS NULL AND "customerNumber" IS NOT NULL AND "orderStatus" NOT IN (${notCancelled})`, { type: 'SELECT' }),
    ]);
    return {
        ids: new Set(orderUsers.map((r) => String(r.id))),
        phones: new Set(orderPhones.map((r) => r.phone).filter((p) => p && p.length >= 7)),
    };
};

/** Orders placed on this day, per party (shown as "Pending / Confirmed" when no bill yet). */
const findOrdersPlaced = async (start, end, phoneToUser) => {
    const orders = await Order.findAll({
        where: { orderStatus: { [Op.notIn]: CANCELLED_STATUSES }, createdAt: { [Op.gte]: start, [Op.lt]: end } },
        attributes: ['id', 'orderId', 'userId', 'customerNumber', 'orderStatus', 'totalAmount'],
    });
    const byParty = new Map();
    for (const o of orders) {
        const uid = o.userId || phoneToUser.get(last10(o.customerNumber));
        if (!uid) continue;
        if (!byParty.has(String(uid))) byParty.set(String(uid), []);
        byParty.get(String(uid)).push({ id: o.id, orderId: o.orderId, status: o.orderStatus, amount: r2(o.totalAmount) });
    }
    return byParty;
};

const emptyLine = (party, balance) => ({
    userId: party.id,
    partyName: party.businessProfile?.shopName || party.businessProfile?.shopNameAlt || party.fullname || '-',
    mobile: party.number ? `+91 ${party.number}` : '',
    area: party.city || '',
    opening: r2(balance),
    sales: 0,
    cash: 0,
    bank: 0,
    bankReceiver: '',
    kupan: 0,
    returnVal: 0,
    extraIncome: 0,
    closing: r2(balance),
    adjust: 0,
    bills: [],
    pending: [],
    openOrders: [],
    active: false,
    sortKey: Number.MAX_SAFE_INTEGER,
});

/** One party's line for the day, from its running ledger (read only). */
const buildPartyLine = (party, synced, startMs, endMs, placedToday = []) => {
    const rows = synced.ledgerRows || [];
    const inDay = (r) => {
        const t = r.dateObj.getTime();
        return t >= startMs && t < endMs;
    };

    const dayRows = rows.filter(inDay);
    let opening;
    const firstDayIdx = rows.findIndex(inDay);
    if (firstDayIdx >= 0) {
        opening = Number(rows[firstDayIdx].openingBalance);
    } else {
        opening = signedOpening(synced.user);
        for (const r of rows) {
            if (r.dateObj.getTime() >= startMs) continue;
            if (r.closingBalance !== null && r.closingBalance !== undefined) opening = Number(r.closingBalance);
        }
    }

    const verified = dayRows.filter((r) => r.closingBalance !== null && r.closingBalance !== undefined);
    const closing = verified.length ? Number(verified[verified.length - 1].closingBalance) : opening;
    const sales = sum(verified, 'sales');
    const cash = sum(verified, 'cash');
    const bank = sum(verified, 'bank');
    const kupan = sum(verified, 'kupan');
    const returnVal = sum(verified, 'returnVal');
    // Balance reset / write-off lines change the balance without sales or payment
    const adjust = r2(closing - (opening + sales - cash - bank - kupan - returnVal));

    const ledgerOrderIds = new Set(dayRows.map((r) => r.orderId).filter(Boolean));
    const pending = dayRows
        .filter((r) => r.orderId && (r.closingBalance === null || r.closingBalance === undefined))
        .map((r) => ({ orderId: r.orderId, billNo: r.billNo, amount: r2(r.sales) }));
    const openOrders = placedToday.filter((o) => !ledgerOrderIds.has(o.id));
    const receivers = [...new Set(verified.map((r) => r.bankReceiver).filter((x) => x && x !== '-'))];
    const firstNo = [...dayRows.map((r) => r.billNo), ...openOrders.map((o) => o.orderId)]
        .map(billSortKey)
        .reduce((a, b) => Math.min(a, b), Number.MAX_SAFE_INTEGER);

    return {
        ...emptyLine(party, opening),
        partyName: synced.user?.shopName || synced.user?.fullname || emptyLine(party, 0).partyName,
        opening: r2(opening),
        sales,
        cash,
        bank,
        bankReceiver: receivers.join(', '),
        kupan,
        returnVal,
        closing: r2(closing),
        adjust: Math.abs(adjust) >= 0.01 ? adjust : 0,
        // Bill numbers, plus Party Ledger "Add" entries (RCPT-…) made that day
        bills: verified.filter((r) => r.orderId || String(r.billNo || '').startsWith('RCPT-')).map((r) => r.billNo),
        pending,
        openOrders,
        active: dayRows.length > 0 || openOrders.length > 0,
        sortKey: firstNo,
    };
};

const num = (v) => Number(v) || 0;

/**
 * Outlet Orders as one line, same rules as the dashboard:
 * - cancelled bills and drafts (status Pending) are not sales
 * - Sales = bill total before kupan, Kupan = bill discount, Cash / Bank = the bill's payments
 *   (outlet payments have no date of their own, so they count on the bill's day)
 * - Bank split per bank account with amounts
 * - each bill's balance = Sales − Kupan − Cash − Bank + Extra Income (pending / partly paid bills keep a balance);
 *   Opening = balance of all outlet bills before the day, Closing = Opening + the day's balances
 * - like party bills, an outlet bill counts only after its Payment Verify (on its bill day);
 *   the day's bills still waiting for verify are shown separately and not added
 */
/**
 * Money of one outlet bill (dashboard rules): Sales before kupan, Kupan = discount, Cash / Bank from its payments,
 * Extra Income = money taken over the bill at Payment Verify (it is inside Cash / Bank),
 * balance = Sales − Kupan − Cash − Bank + Extra Income (above 0: still to collect, below 0: more taken than the bill).
 */
const outletBillMoney = (o) => {
    const gross = num(o.totalAmount) > 0 ? num(o.totalAmount) : num(o.grandTotal) + num(o.discountAmount);
    const kupan = num(o.discountAmount);
    const extra = num(o.extraIncome);
    const list = Array.isArray(o.payments) && o.payments.length
        ? o.payments
        : [{ method: o.paymentMode || 'Cash', amount: o.paidAmount }];
    let cash = 0, bank = 0;
    const banks = [];
    const skipped = [];
    for (const pm of list) {
        const amt = num(pm?.amount);
        if (amt <= 0) continue;
        const m = String(pm?.method || pm?.paymentMode || '').toLowerCase();
        if (m.includes('kupan') || m.includes('coupon') || m.includes('return')) { skipped.push({ method: pm?.method || pm?.paymentMode, amount: amt }); continue; }
        if (m.includes('bank') || m.includes('online') || m.includes('upi') || pm?.bankSettingId) {
            bank += amt;
            banks.push([pm?.bankSettingId ? String(pm.bankSettingId) : '', amt]);
        } else {
            cash += amt;
        }
    }
    return { gross, kupan, cash, bank, extra, banks, skipped, balance: gross - kupan - cash - bank + extra, fromList: Array.isArray(o.payments) && o.payments.length > 0 };
};

const OUTLET_BILL_ATTRIBUTES = ['id', 'orderId', 'createdAt', 'customerName', 'customerPhone', 'shopName', 'orderStatus', 'paymentStatus', 'totalAmount', 'discountAmount', 'grandTotal', 'paidAmount', 'paymentMode', 'payments', 'extraIncome', 'paymentVerifiedAt'];
// Verified outlet bills only (drafts and cancelled bills are never counted)
const outletBillsUpTo = (end, godownId) => OutletOrder.findAll({
    where: {
        ...(godownId ? { godownId } : {}),
        createdAt: { [Op.lt]: end },
        orderStatus: { [Op.notIn]: [...CANCELLED_STATUSES, 'Pending'] },
        paymentVerifiedAt: { [Op.ne]: null },
    },
    attributes: OUTLET_BILL_ATTRIBUTES,
    raw: true,
});

const buildOutletLine = async (start, end, godownId) => {
    const godownWhere = godownId ? { godownId } : {};
    const [bills, drafts, unverified, gallaAdjustments, banks] = await Promise.all([
        outletBillsUpTo(end, godownId),
        OutletOrder.findAll({
            where: { ...godownWhere, createdAt: { [Op.gte]: start, [Op.lt]: end }, orderStatus: 'Pending' },
            attributes: ['orderId', 'totalAmount'],
            raw: true,
        }),
        // The day's bills still waiting for Payment Verify (not counted yet)
        OutletOrder.findAll({
            where: {
                ...godownWhere,
                createdAt: { [Op.gte]: start, [Op.lt]: end },
                orderStatus: { [Op.notIn]: [...CANCELLED_STATUSES, 'Pending'] },
                paymentVerifiedAt: null,
            },
            attributes: ['orderId', 'totalAmount', 'grandTotal', 'discountAmount'],
            raw: true,
        }),
        // Galla differences saved at Verify All on this day (Expense / Extra Income). They do not change
        // the outlet balance (the bills' cash is what customers paid); they show what is left in the galla.
        OutletCashAdjustment.findAll({
            where: { ...godownWhere, entryDate: { [Op.gte]: start, [Op.lt]: end } },
            attributes: ['type', 'amount', 'note', 'cashOnBills', 'cashCounted', 'details'],
            order: [['createdAt', 'ASC']],
            raw: true,
        }),
        BankSetting.findAll({ attributes: ['id', 'bankName', 'accountName'], paranoid: false, raw: true }),
    ]);
    const bankName = new Map(banks.map((b) => [String(b.id), [b.bankName, b.accountName].filter(Boolean).join(' • ') || 'Bank']));
    const gallaExpenses = gallaAdjustments.filter((a) => a.type === 'EXPENSE').map((a) => ({ amount: r2(a.amount), note: a.note || '' }));
    const gallaExpense = r2(gallaExpenses.reduce((s, a) => s + a.amount, 0));
    const gallaExtraIncome = r2(gallaAdjustments.filter((a) => a.type === 'EXTRA_INCOME').reduce((s, a) => s + num(a.amount), 0));
    // Cash found in the galla vs cash on the bills (only the Cash field; Online / Kupan / Baki differences are not galla cash)
    const gallaCashDiff = r2(gallaAdjustments.reduce((s, a) => s + (num(a.cashCounted) - num(a.cashOnBills)), 0));

    let opening = 0, sales = 0, cash = 0, bank = 0, kupan = 0, returnVal = 0, extraIncome = 0, dayBalance = 0;
    let billCount = 0, unpaidCount = 0, unpaidAmount = 0;
    const byBank = new Map();
    for (const o of bills) {
        const { gross, kupan: billKupan, cash: billCash, bank: billBank, extra: billExtra, banks: billBanks, balance } = outletBillMoney(o);
        if (new Date(o.createdAt) < start) {
            opening += balance;
            continue;
        }
        billCount += 1;
        sales += gross;
        kupan += billKupan;
        cash += billCash;
        bank += billBank;
        extraIncome += billExtra;
        dayBalance += balance;
        if (balance > 0.009) { unpaidCount += 1; unpaidAmount += balance; }
        for (const [id, amt] of billBanks) byBank.set(id, (byBank.get(id) || 0) + amt);
    }

    // Verify of the day: what was found vs the bills, per field (older galla entries: cash only).
    // More found than the bills in total (money of sales with no bill) → the day's line uses what was found:
    // Cash / Bank / Kupan / Return as verified and Today Sales + that extra. Closing stays as the bills give it.
    // Less found (Expense) → the line stays as the bills say; the Expense is shown on its own.
    const delta = { cash: 0, online: 0, kupan: 0, credit: 0, returnVal: 0 };
    for (const a of gallaAdjustments) {
        const d = a.details || {};
        if (d.actual && d.expected) {
            for (const f of Object.keys(delta)) delta[f] += num(d.actual[f]) - num(d.expected[f]);
        } else {
            delta.cash += (a.type === 'EXPENSE' ? -1 : 1) * num(a.amount);
        }
    }
    const netVerifyDiff = r2(gallaExtraIncome - gallaExpense);
    const useVerified = gallaAdjustments.length > 0 && netVerifyDiff > -0.005;
    let verifySales = 0;
    let verifyOnline = 0;
    if (useVerified) {
        verifySales = r2(delta.cash + delta.online + delta.kupan + delta.returnVal);
        verifyOnline = r2(delta.online);
        sales += verifySales;
        cash += delta.cash;
        bank += delta.online;
        kupan += delta.kupan;
        returnVal += delta.returnVal;
    }

    const bankSplit = [...byBank.entries()]
        .map(([id, amount]) => ({ name: id ? (bankName.get(id) || 'Bank') : 'Bank (account not selected)', amount: r2(amount) }))
        .sort((a, b) => b.amount - a.amount);
    if (verifyOnline > 0.005) bankSplit.push({ name: 'Online (Verify)', amount: verifyOnline });
    return {
        userId: 'outlet',
        isOutlet: true,
        partyName: 'Outlet Orders (આઉટલેટ ઓર્ડર)',
        mobile: '',
        area: '',
        opening: r2(opening),
        sales: r2(sales),
        cash: r2(cash),
        bank: r2(bank),
        bankReceiver: bankSplit.map((b) => `${b.name} ₹${b.amount.toLocaleString('en-IN')}`).join(', '),
        bankSplit,
        kupan: r2(kupan),
        returnVal: r2(returnVal),
        extraIncome: r2(extraIncome),
        closing: r2(opening + dayBalance),
        adjust: 0,
        bills: [],
        pending: [],
        openOrders: [],
        outlet: {
            bills: billCount,
            unpaidBills: unpaidCount,
            unpaidAmount: r2(unpaidAmount),
            drafts: drafts.length,
            draftAmount: r2(drafts.reduce((s, d) => s + num(d.totalAmount), 0)),
            unverifiedBills: unverified.length,
            unverifiedAmount: r2(unverified.reduce((s, u) => s + (num(u.totalAmount) > 0 ? num(u.totalAmount) : num(u.grandTotal) + num(u.discountAmount)), 0)),
            // Galla: cash in hand = bills' cash + (cash counted − cash on bills) at Verify All
            // (when the line already uses the verified amounts, Cash is that cash)
            expense: gallaExpense,
            expenses: gallaExpenses,
            gallaExtraIncome,
            gallaCashDiff: useVerified ? 0 : gallaCashDiff,
            gallaCash: useVerified ? r2(cash) : r2(cash + gallaCashDiff),
            // Sales found at Verify with no bill (inside Today Sales)
            verifySales: r2(verifySales),
            usesVerified: useVerified,
        },
        active: billCount > 0 || gallaAdjustments.length > 0,
    };
};

/**
 * Outlet bills (up to the end of the day) whose balance is not zero — the bills behind the outlet line's
 * Opening / Closing. Positive: still to collect. Negative: more money written on the bill than the bill.
 * Net of all balances = outlet Closing of that day.
 */
export const getOutletOpenBills = async (date, { godownId = null } = {}) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayIST();
    const start = new Date(`${day}T00:00:00.000+05:30`);
    const end = new Date(start.getTime() + DAY_MS);
    const [bills, banks] = await Promise.all([
        outletBillsUpTo(end, godownId),
        BankSetting.findAll({ attributes: ['id', 'bankName', 'accountName'], paranoid: false, raw: true }),
    ]);
    const bankName = new Map(banks.map((b) => [String(b.id), [b.bankName, b.accountName].filter(Boolean).join(' • ') || 'Bank']));
    const list = [];
    let toCollect = 0, extraTaken = 0;
    for (const o of bills) {
        const m = outletBillMoney(o);
        if (Math.abs(m.balance) < 0.01) continue;
        if (m.balance > 0) toCollect += m.balance; else extraTaken += -m.balance;
        list.push({
            id: o.id,
            orderId: o.orderId,
            createdAt: o.createdAt,
            customer: o.shopName || o.customerName || '-',
            phone: o.customerPhone || '',
            orderStatus: o.orderStatus,
            paymentStatus: o.paymentStatus,
            sales: r2(m.gross),
            kupan: r2(m.kupan),
            cash: r2(m.cash),
            bank: r2(m.bank),
            extraIncome: r2(m.extra),
            banks: m.banks.map(([id, amt]) => ({ name: id ? (bankName.get(id) || 'Bank') : 'Bank (account not selected)', amount: r2(amt) })),
            notCounted: m.skipped,
            paymentsMissing: !m.fromList,
            grandTotal: r2(o.grandTotal),
            paidAmount: r2(o.paidAmount),
            balance: r2(m.balance),
            beforeDay: new Date(o.createdAt) < start,
        });
    }
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return {
        date: day,
        bills: list,
        totals: { count: list.length, toCollect: r2(toCollect), extraTaken: r2(extraTaken), net: r2(toCollect - extraTaken) },
    };
};

/**
 * @param {string} date YYYY-MM-DD (India date); default today
 * @param {Object} [options] { godownId } — only parties of that godown
 */
export const getDailyPartyHisab = async (date, { godownId = null } = {}) => {
    const t0 = Date.now();
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayIST();
    const start = new Date(`${day}T00:00:00.000+05:30`);
    const end = new Date(start.getTime() + DAY_MS);
    const startMs = start.getTime();
    const endMs = end.getTime();

    const allParties = await User.findAll({
        where: { status: { [Op.ne]: 'Deleted' }, ...(godownId ? { godownId } : {}) },
        attributes: ['id', 'fullname', 'number', 'city', 'openingBalance', 'openingBalanceType'],
        include: [{ model: BusinessProfile, as: 'businessProfile', attributes: ['shopName', 'shopNameAlt'], required: false }],
    });
    const ordering = await findOrderingParties();
    const parties = allParties.filter((p) => ordering.ids.has(String(p.id)) || ordering.phones.has(last10(p.number)));
    const phoneToUser = new Map(parties.filter((p) => last10(p.number).length >= 7).map((p) => [last10(p.number), p.id]));
    // All parties' ledgers in a few queries (same rows as the Party Ledger page); bill items are not needed here
    let outletFailed = false;
    const [placed, ledgers, outletLine] = await Promise.all([
        findOrdersPlaced(start, end, phoneToUser),
        buildPartyLedgersBulk(parties.map((p) => p.id), { includeItems: false }),
        buildOutletLine(start, end, godownId).catch((err) => {
            logger.error(`[Daily Party Hisab] outlet line: ${err.message}`);
            outletFailed = true;
            return null;
        }),
    ]);

    const failed = [];
    const lines = parties.map((party) => {
        try {
            const synced = ledgers.get(String(party.id));
            if (!synced) throw new Error('ledger not built');
            return buildPartyLine(party, synced, startMs, endMs, placed.get(String(party.id)) || []);
        } catch (err) {
            logger.error(`[Daily Party Hisab] party ${party.id}: ${err.message}`);
            failed.push(party.id);
            return null;
        }
    });

    // Highest closing balance (most due) on top, jama (minus) at the bottom
    const list = lines.filter(Boolean).sort((a, b) =>
        (b.closing - a.closing) ||
        (a.sortKey - b.sortKey) ||
        String(a.partyName).localeCompare(String(b.partyName), 'gu'));
    const partyRows = list.map(({ sortKey, ...line }, i) => ({ sr: i + 1, ...line }));
    // Outlet Orders line always first; it counts in every money total, not in the party count
    const rows = outletLine ? [{ sr: null, ...outletLine }, ...partyRows] : partyRows;

    const pendingBills = rows.flatMap((r) => r.pending);
    logger.info(`[Daily Party Hisab] ${day}: ${partyRows.length} parties (${partyRows.filter((r) => r.active).length} active) + outlet in ${Date.now() - t0} ms`);
    return {
        date: day,
        rows,
        totals: {
            parties: partyRows.length,
            activeParties: partyRows.filter((r) => r.active).length,
            opening: sum(rows, 'opening'),
            sales: sum(rows, 'sales'),
            cash: sum(rows, 'cash'),
            bank: sum(rows, 'bank'),
            kupan: sum(rows, 'kupan'),
            returnVal: sum(rows, 'returnVal'),
            extraIncome: sum(rows, 'extraIncome'),
            adjust: sum(rows, 'adjust'),
            closing: sum(rows, 'closing'),
            outletExpense: rows.find((r) => r.isOutlet)?.outlet?.expense || 0,
            outletGallaExtraIncome: rows.find((r) => r.isOutlet)?.outlet?.gallaExtraIncome || 0,
            pendingCount: pendingBills.length,
            pendingAmount: sum(pendingBills, 'amount'),
            openOrderCount: rows.reduce((s, r) => s + r.openOrders.length, 0),
        },
        failedParties: failed.length + (outletFailed ? 1 : 0),
    };
};

export default { getDailyPartyHisab, getOutletOpenBills, todayIST };
