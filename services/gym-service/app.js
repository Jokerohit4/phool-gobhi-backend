import { createErrorHandler, installProcessErrorLogging, recordRequestError, requestLogging } from './utils/logger.js';
import './bootstrap-secrets.js';
import { analyticsMiddleware } from './utils/analyticsTransport.js';
import dotenv from 'dotenv';
dotenv.config();
import { connectDB } from './db.js';
connectDB();
import express from 'express';
import prisma from './db/prisma.js';
import gymRoutes from './routes/gym.js';

if (process.env.NODE_ENV !== 'test') installProcessErrorLogging();
const app = express();
app.use(requestLogging);
app.use(analyticsMiddleware());

// Middleware
app.use(express.json());

// Health must be registered before the router: gymRoutes is mounted at '/'
// and its GET /:id would otherwise capture /health as a gym id.
app.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'Gym Service is healthy' });
  } catch (err) {
    recordRequestError(err, req);
    res.status(503).json({ status: 'unhealthy', error: 'Service unavailable' });
  }
});

// Routes
app.use('/', gymRoutes);

app.use(createErrorHandler((err, _req, res) => {
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File is too large (max 10 MB)' });
}));

// Start server
const PORT = process.env.PORT || process.env.GYM_SERVICE_PORT || 5004;
app.listen(PORT, () => {
  console.log(`Gym Service running on port ${PORT}`);
});
