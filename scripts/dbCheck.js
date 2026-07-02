const mysql = require('mysql2/promise');
require('dotenv').config();

async function run() {
    const config = {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: process.env.DB_NAME || 'payment_system',
        connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT || 3000)
    };

    console.log(`[DB CHECK] Connecting to ${config.host}:${config.port}/${config.database}`);
    const connection = await mysql.createConnection(config);

    const [dbRows] = await connection.query('SELECT DATABASE() AS database_name, NOW() AS checked_at');
    const [tableRows] = await connection.query(`
        SELECT TABLE_NAME AS table_name, TABLE_ROWS AS estimated_rows
        FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = DATABASE()
        ORDER BY TABLE_NAME
    `);
    const [statusRows] = await connection.query(`
        SELECT status, COUNT(*) AS total
        FROM payments
        GROUP BY status
        ORDER BY status
    `);

    console.log('[DB CHECK] Connected successfully.');
    console.table(dbRows);
    console.table(tableRows);
    console.table(statusRows);

    await connection.end();
}

run().catch(error => {
    console.error('[DB CHECK] Failed:', error.message || error.code || error);
    console.error('[DB CHECK] Start XAMPP MySQL and check DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME in .env.');
    process.exitCode = 1;
});
