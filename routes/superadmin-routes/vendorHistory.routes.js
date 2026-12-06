import express from 'express';
import { getVendorHistory, getVendorLedger, getVendorAccount, addVendorPayment, deleteVendorPayment } from '../../controllers/admin/vendorHistory.controller.js';
import { protect, admin } from '../../middlewares/auth.middleware.js';

const router = express.Router();

router.use(protect, admin);

router.get('/', getVendorHistory);
router.post('/payments', addVendorPayment);
router.delete('/payments/:id', deleteVendorPayment);
router.get('/:vendorId/ledger', getVendorLedger);
router.get('/:vendorId/account', getVendorAccount);

export default router;
