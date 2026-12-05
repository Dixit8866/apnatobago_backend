import express from 'express';
import { createOutletOrder, getOutletOrders, getOutletOrderById, updateOutletOrderStatus, updateOutletOrder, deleteOutletOrder, getOutletVerifySummary, verifyOutletOrderPaymentsBulk, getOutletVerifyDay, updateOutletVerifyDay } from '../../controllers/admin/outletOrder.controller.js';
import { protect, admin } from '../../middlewares/auth.middleware.js';

const router = express.Router();

router.use(protect);
router.use(admin);

router.post('/', createOutletOrder);
router.get('/', getOutletOrders);
// Bulk Payment Verify (before '/:id' so these paths are not read as an order id)
router.get('/verify-summary', getOutletVerifySummary);
router.post('/verify-payments', verifyOutletOrderPaymentsBulk);
// One day's verify: see / correct (Daily Order No. Hisab)
router.get('/verify-day', getOutletVerifyDay);
router.put('/verify-day', updateOutletVerifyDay);
router.get('/:id', getOutletOrderById);
router.put('/:id', updateOutletOrder);
router.put('/:id/status', updateOutletOrderStatus);
router.delete('/:id', deleteOutletOrder);

export default router;
