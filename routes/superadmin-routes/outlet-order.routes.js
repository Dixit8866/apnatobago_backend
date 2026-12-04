import express from 'express';
import { createOutletOrder, getOutletOrders, getOutletOrderById, updateOutletOrderStatus, updateOutletOrder, deleteOutletOrder, getOutletVerifySummary, verifyOutletOrderPaymentsBulk } from '../../controllers/admin/outletOrder.controller.js';
import { protect, admin } from '../../middlewares/auth.middleware.js';

const router = express.Router();

router.use(protect);
router.use(admin);

router.post('/', createOutletOrder);
router.get('/', getOutletOrders);
// Bulk Payment Verify (before '/:id' so these paths are not read as an order id)
router.get('/verify-summary', getOutletVerifySummary);
router.post('/verify-payments', verifyOutletOrderPaymentsBulk);
router.get('/:id', getOutletOrderById);
router.put('/:id', updateOutletOrder);
router.put('/:id/status', updateOutletOrderStatus);
router.delete('/:id', deleteOutletOrder);

export default router;
