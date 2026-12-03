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
    logFailure('database_connection_error', err);
    process.exit(1);
  }
};

export { pool, connectDB };