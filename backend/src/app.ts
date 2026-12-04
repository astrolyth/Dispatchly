import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import pool from './db/pool.ts';

import authRoutes         from './routes/auth.ts';
import ticketRoutes       from './routes/tickets.ts';
import kbRoutes           from './routes/kb.ts';
import dashboardRoutes    from './routes/dashboard.ts';
import userRoutes         from './routes/users.ts';
import notificationRoutes from './routes/notifications.ts';
import catalogRoutes      from './routes/catalog.ts';
import emailRoutes        from './routes/email.ts';
import oncallRoutes       from './routes/oncall.ts';
import problemRoutes      from './routes/problems.ts';
import changeRoutes       from './routes/changes.ts';
import departmentRoutes   from './routes/departments.ts';
import skillRoutes        from './routes/skills.ts';
import agentStatusRoutes  from './routes/agentStatus.ts';
import dispatchRoutes     from './routes/dispatch.ts';
import auditRoutes        from './routes/audit.ts';
import attachmentRoutes   from './routes/attachments.ts';
import viewRoutes         from './routes/views.ts';

function createApp() {
  const app = express();

  // ─── Middleware ───────────────────────────────────────────────────────────────

  app.use(
    cors({
      origin: process.env.CORS_ORIGIN || 'http://localhost:5173',
      credentials: true,
    })
  );
  // The closeout route parses its own larger body (signature data URL); every other path keeps the default.
  const jsonParser = express.json();
  app.use((req, res, next) =>
    /\/dispatch\/closeout\/?$/i.test(req.path) ? next() : jsonParser(req, res, next)
  );
  app.use(cookieParser());

  // ─── Routes ───────────────────────────────────────────────────────────────────

  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', db: 'connected', timestamp: new Date().toISOString() });
    } catch {
      res.status(503).json({ status: 'error', db: 'disconnected' });
    }
  });

  app.use('/api/auth',          authRoutes);
  app.use('/api/users',         userRoutes);
  app.use('/api/tickets',       ticketRoutes);
  app.use('/api/kb',            kbRoutes);
  app.use('/api/dashboard',     dashboardRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/catalog',       catalogRoutes);
  app.use('/api/email',         emailRoutes);
  app.use('/api/oncall',        oncallRoutes);
  app.use('/api/problems',      problemRoutes);
  app.use('/api/changes',       changeRoutes);
  app.use('/api/departments',   departmentRoutes);
  app.use('/api/skills',        skillRoutes);
  app.use('/api/agent-status',  agentStatusRoutes);
  app.use('/api/dispatch',      dispatchRoutes);
  app.use('/api/audit',         auditRoutes);
  app.use('/api/attachments',   attachmentRoutes);
  app.use('/api/views',         viewRoutes);

  // ─── Built frontend (SPA) ─────────────────────────────────────────────────────

  app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

  // This file runs from src/ (tsx) or dist/src/ (compiled); frontend/ sits beside backend/.
  const backendRoot = path.resolve(import.meta.dirname, import.meta.filename.endsWith('.js') ? '../..' : '..');
  const dist = process.env.FRONTEND_DIST || path.resolve(backendRoot, '../frontend/dist');
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    app.use(express.static(dist));
    app.get(/^\/(?!api\/|health)/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }

  // ─── Global error handler ─────────────────────────────────────────────────────

  // Errors reaching here are Error objects (thrown, pg, body-parser), some carrying an HTTP status.
  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err.stack);
    const status = err.status || 500;
    // 4xx messages are written for the client; a 5xx message can carry SQL/schema details.
    res.status(status).json({ error: status < 500 ? err.message : 'Internal server error' });
  });

  return app;
}

export { createApp };
