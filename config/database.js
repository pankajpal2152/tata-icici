const mysql = require('mysql2/promise');
require('dotenv').config();
const logger = require('../utils/logger');
const isDatabaseEnabled = process.env.DB_ENABLED !== 'false';

if (!isDatabaseEnabled) {
    logger.warn("Database is disabled. API database calls will fail fast, and the UI can run in demo mode.");
    module.exports = null;
    return;
}

const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT || 5000)
});

if (process.env.DB_STARTUP_CHECK !== 'false') {
    pool.getConnection()
        .then(conn => {
            logger.success("Database connected successfully.");
            conn.release();
        })
        .catch(err => {
            logger.error("Database connection failed:", err && err.message ? err.message : err);
        });
}

module.exports = pool;