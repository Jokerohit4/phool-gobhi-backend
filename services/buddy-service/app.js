import { createErrorHandler, installProcessErrorLogging, recordRequestError, requestLogging } from './utils/logger.js';
import './bootstrap-secrets.js';
import { analyticsMiddleware } from './utils/analyticsTransport.js';
import dotenv from 'dotenv';
dotenv.config();
import { connectDB } from './db.js';
connectDB();
import express from 'express';
import prisma from './db/prisma.js';
import buddyRoutes from './routes/buddy.js';
import socialRoutes from './routes/social.js';

if (process.env.NODE_ENV !== 'test') installProcessErrorLogging();
const app = express();
app.use(requestLogging);
app.use(analyticsMiddleware());

// Middleware
app.use(express.json());

// Health must be registered before the router: buddyRoutes is mounted at
// '/' and its param routes (e.g. DELETE /photos/:photoId) could otherwise
// shadow /health — same ordering bug class gym-service hit in production.
// (CI pipeline validation touch — confirms a normal deploy after the
// rollback-fix change correctly claims 100% traffic without manual help.)
app.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'Buddy Service is healthy' });
  } catch (err) {
    recordRequestError(err, req);
    res.status(503).json({ status: 'unhealthy', error: 'Service unavailable' });
  }
});

// Routes
app.use('/', socialRoutes);
app.use('/', buddyRoutes);

app.use(createErrorHandler((err, _req, res) => {
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Photo is too large (max 8 MB)' });
  if (err?.code === 'LIMIT_FILE_COUNT' || err?.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({ error: 'Too many photos in one upload (max 6)' });
  }
}));

// Start server
const PORT = process.env.PORT || process.env.BUDDY_SERVICE_PORT || 5007;
app.listen(PORT, () => {
  console.log(`Buddy Service running on port ${PORT}`);
});
