import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { env } from './config/env.js';
import authRoutes from './routes/auth.routes.js';
import profileRoutes from './routes/profile.routes.js';
import jobRoutes from './routes/jobs.routes.js';
import replyRoutes from './routes/replies.routes.js';
import { errorHandler, notFound } from './middleware/error.js';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1); // correct req.ip / secure cookies behind one proxy (Render, Railway, Nginx)
  app.disable('x-powered-by');

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
  app.use(
    cors({
      // FRONTEND_URL may be a comma-separated list. Requests without an Origin (curl, same-origin) pass.
      origin(origin, callback) {
        callback(null, !origin || env.FRONTEND_URLS.includes(origin));
      },
      credentials: true, // the refresh cookie
      maxAge: 600,
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  app.use('/api/auth', authRoutes);
  app.use('/api/profile', profileRoutes);
  app.use('/api/jobs', jobRoutes);
  app.use('/api/replies', replyRoutes);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
