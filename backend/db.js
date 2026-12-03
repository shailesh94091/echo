const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  user: process.env.PGUSER || 'synapse',
  host: process.env.PGHOST || 'localhost',
  database: process.env.PGDATABASE || 'vibe_core',
  password: process.env.PGPASSWORD, // no default: set it in .env
  port: process.env.PGPORT || 5432,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

module.exports = {
  query: (text, params) => pool.query(text, params),
};
