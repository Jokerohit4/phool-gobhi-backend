import { createErrorHandler, installProcessErrorLogging, recordRequestError, requestLogging } from './utils/logger.js';
import './bootstrap-secrets.js';
import { analyticsMiddleware } from './utils/analyticsTransport.js';
import dotenv from 'dotenv';
dotenv.config();
import { connectDB } from './db.js';
connectDB();
import express from 'express';
import prisma from './db/prisma.js';
import bookingRoutes from './routes/booking.js';

if (process.env.NODE_ENV !== 'test') installProcessErrorLogging();
const app = express();
app.use(requestLogging);
app.use(analyticsMiddleware());

app.use(express.json());

app.get('/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: 'Booking Service is healthy' });
  } catch (err) {
    recordRequestError(err, req);
    res.status(503).json({ status: 'unhealthy', error: 'Service unavailable' });
  }
});

app.use('/', bookingRoutes);

app.use(createErrorHandler());

const PORT = process.env.PORT || process.env.BOOKING_SERVICE_PORT || 5005;
app.listen(PORT, () => console.log(`Booking Service running on port ${PORT}`));
