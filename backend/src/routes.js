import { Router } from 'express';
import { apiLimiter } from './middleware/rate-limit.js';
import { authRouter } from './modules/auth/routes.js';
import { workspaceRouter } from './modules/workspaces/routes.js';
import { categoryRouter } from './modules/categories/routes.js';
import { renewalRouter } from './modules/renewals/routes.js';
import { paymentRouter } from './modules/payments/routes.js';
import { notificationRouter, deviceRouter, reminderRouter } from './modules/notifications/routes.js';
import { reportRouter } from './modules/reports/routes.js';
import { publicRouter } from './modules/public/routes.js';
import { platformRouter } from './modules/platform-admin/routes.js';

export const apiRouter = Router();
apiRouter.use(apiLimiter);

apiRouter.use('/auth', authRouter);
apiRouter.use('/public', publicRouter);
apiRouter.use('/workspaces/:workspaceId/categories', categoryRouter);
apiRouter.use('/workspaces/:workspaceId/renewals', renewalRouter);
apiRouter.use('/workspaces/:workspaceId/payments', paymentRouter);
apiRouter.use('/workspaces/:workspaceId', reminderRouter);
apiRouter.use('/workspaces/:workspaceId', reportRouter);
apiRouter.use('/workspaces', workspaceRouter);
apiRouter.use('/notifications', notificationRouter);
apiRouter.use('/devices', deviceRouter);
apiRouter.use('/platform-admin', platformRouter);
