import cron from 'node-cron';
import { Op } from 'sequelize';
import { OTP } from '../models/index.js';
import logger from '../logger/apiLogger.js';

/**
 * An OTP is valid for 10 minutes and is removed when it is used (verify-otp).
 * Codes that are never used would stay in the otps table forever, so expired ones are deleted.
 * Deleting is safe on every pm2 instance (the same rows, nothing is sent).
 */
export const removeExpiredOtps = async () => {
    try {
        const removed = await OTP.destroy({ where: { expiresAt: { [Op.lt]: new Date() } } });
        if (removed > 0) logger.info(`[OTP Cleanup]: removed ${removed} expired OTP(s)`);
        return removed;
    } catch (err) {
        logger.error(`[OTP Cleanup Error]: ${err.message}`);
        return 0;
    }
};

/** Every 5 minutes: an unused OTP is gone at most 5 minutes after it expires. */
export const initOtpCleanupCron = () => {
    cron.schedule('*/5 * * * *', removeExpiredOtps);
    logger.info('[Cron]: Expired OTP cleanup (every 5 minutes) Initialized ✓');
};
