import express from 'express';
import * as userController from '../../controllers/admin/user.controller.js';
import { updateUserLocation } from '../../controllers/common/userLocation.controller.js';
import { protect, admin } from '../../middlewares/auth.middleware.js';

const router = express.Router();

router.use(protect, admin);

router.post('/', userController.createUser);
router.get('/', userController.getAllUsers);
router.get('/party-balances', userController.getPartyBalances);
router.get('/:id', userController.getUserById);
router.get('/:id/credit', userController.getUserCreditInfo);
router.get('/:id/analytics', userController.getUserAnalytics);
router.put('/:id', userController.updateUser);
router.put('/:id/location', updateUserLocation);
router.patch('/:id/assign-godown', userController.assignUserGodown);
router.delete('/:id', userController.deleteUser);

export default router;
