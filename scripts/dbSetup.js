const mysql = require('mysql2/promise');
require('dotenv').config();

const dbName = process.env.DB_NAME || 'payment_system';

function dbConfig(includeDatabase = false) {
    return {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: includeDatabase ? dbName : undefined,
        multipleStatements: true,
        connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT || 3000)
    };
}

async function columnExists(connection, tableName, columnName) {
    const [rows] = await connection.execute(
        `SELECT COUNT(*) AS count
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [dbName, tableName, columnName]
    );
    return rows[0].count > 0;
}

async function addColumnIfMissing(connection, tableName, columnName, definition) {
    if (!(await columnExists(connection, tableName, columnName))) {
        await connection.query(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
    }
}

async function run() {
    console.log(`[DB SETUP] Connecting to ${process.env.DB_HOST || '127.0.0.1'}:${process.env.DB_PORT || 3306}`);

    const admin = await mysql.createConnection(dbConfig(false));
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.end();

    const connection = await mysql.createConnection(dbConfig(true));

    await connection.query(`
        CREATE TABLE IF NOT EXISTS payment_batches (
            id INT AUTO_INCREMENT PRIMARY KEY,
            batch_file_name VARCHAR(255) UNIQUE NOT NULL,
            source_system VARCHAR(40) DEFAULT 'UI',
            batch_reference VARCHAR(255) DEFAULT NULL,
            s3_key VARCHAR(500) DEFAULT NULL,
            status VARCHAR(40) NOT NULL,
            payment_count INT DEFAULT 0,
            total_amount DECIMAL(14, 2) DEFAULT 0,
            file_checksum VARCHAR(128) DEFAULT NULL,
            error_message VARCHAR(500) DEFAULT NULL,
            generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            sent_to_bank_at TIMESTAMP NULL DEFAULT NULL,
            bank_response_received_at TIMESTAMP NULL DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_payment_batches_status (status),
            INDEX idx_payment_batches_source_system (source_system),
            INDEX idx_payment_batches_batch_reference (batch_reference),
            INDEX idx_payment_batches_s3_key (s3_key(191))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await connection.query(`
        CREATE TABLE IF NOT EXISTS payments (
            id INT AUTO_INCREMENT PRIMARY KEY,
            transaction_id VARCHAR(50) UNIQUE NOT NULL,
            amount DECIMAL(12, 2) NOT NULL,
            batch_id INT DEFAULT NULL,
            batch_file_name VARCHAR(255) DEFAULT NULL,
            status VARCHAR(40) DEFAULT 'PENDING_PROCESSING',
            utr_number VARCHAR(80) DEFAULT NULL,
            remarks VARCHAR(500) DEFAULT NULL,
            bank_response_file_name VARCHAR(255) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_payments_status (status),
            INDEX idx_payments_batch_id (batch_id),
            INDEX idx_payments_batch_file_name (batch_file_name),
            INDEX idx_payments_bank_response_file_name (bank_response_file_name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await connection.query(`
        CREATE TABLE IF NOT EXISTS payment_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            transaction_id VARCHAR(50) NOT NULL,
            old_status VARCHAR(40),
            new_status VARCHAR(40),
            log_message VARCHAR(500),
            source_file_name VARCHAR(255) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_payment_logs_transaction_id (transaction_id),
            INDEX idx_payment_logs_source_file_name (source_file_name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await connection.query(`
        CREATE TABLE IF NOT EXISTS file_processing_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            direction VARCHAR(20) NOT NULL,
            file_name VARCHAR(255) NOT NULL,
            file_key VARCHAR(500) NOT NULL,
            status VARCHAR(30) NOT NULL,
            message VARCHAR(500) DEFAULT NULL,
            last_modified_at TIMESTAMP NULL DEFAULT NULL,
            processed_at TIMESTAMP NULL DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_file_processing_lookup (direction, status, file_name),
            INDEX idx_file_processing_key (direction, file_key(191), status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await connection.query(`
        CREATE TABLE IF NOT EXISTS watcher_state (
            id INT AUTO_INCREMENT PRIMARY KEY,
            watcher_name VARCHAR(80) UNIQUE NOT NULL,
            last_processed_file_name VARCHAR(255) DEFAULT NULL,
            last_processed_modified_time TIMESTAMP NULL DEFAULT NULL,
            last_run_at TIMESTAMP NULL DEFAULT NULL,
            status VARCHAR(40) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_watcher_state_name (watcher_name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await addColumnIfMissing(connection, 'payments', 'batch_id', 'INT DEFAULT NULL');
    await addColumnIfMissing(connection, 'payments', 'batch_file_name', 'VARCHAR(255) DEFAULT NULL');
    await addColumnIfMissing(connection, 'payments', 'bank_response_file_name', 'VARCHAR(255) DEFAULT NULL');
    await addColumnIfMissing(connection, 'payment_batches', 'source_system', "VARCHAR(40) DEFAULT 'UI'");
    await addColumnIfMissing(connection, 'payment_batches', 'batch_reference', 'VARCHAR(255) DEFAULT NULL');
    await addColumnIfMissing(connection, 'payment_batches', 'total_amount', 'DECIMAL(14, 2) DEFAULT 0');
    await addColumnIfMissing(connection, 'payment_batches', 'file_checksum', 'VARCHAR(128) DEFAULT NULL');
    await addColumnIfMissing(connection, 'payment_batches', 'bank_response_received_at', 'TIMESTAMP NULL DEFAULT NULL');
    await addColumnIfMissing(connection, 'payment_logs', 'source_file_name', 'VARCHAR(255) DEFAULT NULL');
    await addColumnIfMissing(connection, 'file_processing_logs', 'last_modified_at', 'TIMESTAMP NULL DEFAULT NULL');
    await addColumnIfMissing(connection, 'file_processing_logs', 'processed_at', 'TIMESTAMP NULL DEFAULT NULL');

    const demoRows = [
        ['OTP_96', 1.00],
        ['OTP_99', 0.50],
        ['OTP_104', 20.00],
        ['OTP_118', 2.00],
        ['OTP_142', 2000.00],
        ['P0070', 6000.00],
        ['P0163', 165200.00],
        ['P0173', 249975.00],
        ['P0177', 27000.00],
        ['P0180', 3000.00]
    ];

    for (const [transactionId, amount] of demoRows) {
        await connection.execute(
            `INSERT INTO payments (transaction_id, amount, status, batch_id, batch_file_name, utr_number, remarks)
             VALUES (?, ?, 'PENDING_PROCESSING', NULL, NULL, NULL, NULL)
             ON DUPLICATE KEY UPDATE
                amount = VALUES(amount),
                status = VALUES(status),
                batch_id = NULL,
                batch_file_name = NULL,
                utr_number = NULL,
                remarks = NULL`,
            [transactionId, amount]
        );
    }

    const [counts] = await connection.query(`
        SELECT
            (SELECT COUNT(*) FROM payments) AS payments,
            (SELECT COUNT(*) FROM payment_batches) AS payment_batches,
            (SELECT COUNT(*) FROM payment_logs) AS payment_logs,
            (SELECT COUNT(*) FROM file_processing_logs) AS file_processing_logs,
            (SELECT COUNT(*) FROM watcher_state) AS watcher_state
    `);

    console.log('[DB SETUP] Complete.');
    console.table(counts);
    await connection.end();
}

run().catch(error => {
    console.error('[DB SETUP] Failed:', error.message || error.code || error);
    console.error('[DB SETUP] Start XAMPP MySQL and check DB_HOST, DB_PORT, DB_USER, DB_PASSWORD in .env.');
    process.exitCode = 1;
});
