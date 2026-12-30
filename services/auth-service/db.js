import { logFailure } from './utils/logger.js';
// db.js
import pkg from 'pg';
import dotenv from 'dotenv';
dotenv.config();

const { Pool } = pkg;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

pool.on('error', (err) => {
  logFailure('database_pool_error', err);
});

const connectDB = async () => {
  try {
    const client = await pool.connect();
    client.release();
    console.log('PostgreSQL connected (auth-service)');
  } catch (err) {
    // Never exit here. Cloud Run throttles an idle instance's CPU, so this
    // startup check can drop mid-handshake; exiting then killed the request that
    // woke the instance. The pool connects again when a query needs it.
    logFailure('database_connection_error', err);
  }
};

export { pool, connectDB };