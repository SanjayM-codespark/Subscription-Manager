import { env } from './config/env.js';
import { createApp } from './app.js';
import { logger } from './utils/logger.js';

createApp().listen(env.PORT, () => logger.info(`API listening on :${env.PORT}`));
