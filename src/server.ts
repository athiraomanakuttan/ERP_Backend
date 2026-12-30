import { createApp } from './app';
import { connectDatabase } from './config/database';
import { env } from './config/env';
import { logger } from './utils/logger';
import { startUpcomingLeaveReminderJob } from './services/upcomingLeave.service';

async function bootstrap(): Promise<void> {
  await connectDatabase();
  const app = createApp();
  const stopLeaveReminders = startUpcomingLeaveReminderJob();

  const server = app.listen(env.port, () => {
    logger.info(`EMS API listening on port ${env.port} (${env.nodeEnv})`);
  });

  const shutdown = (signal: string) => {
    logger.info(`${signal} received, shutting down gracefully`);
    stopLeaveReminders();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error('Failed to start server', err);
  process.exit(1);
});
