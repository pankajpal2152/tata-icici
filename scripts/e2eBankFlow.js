const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config();

process.env.DB_ENABLED = 'true';
process.env.USE_REAL_SERVICES = 'false';
process.env.UPLOAD_PAYMENT_FILE_PREFIX = process.env.UPLOAD_PAYMENT_FILE_PREFIX || 'upload-payment-file/';
process.env.RESPONSE_PAYMENT_FILE_PREFIX = process.env.RESPONSE_PAYMENT_FILE_PREFIX || 'response-payment-file/';
process.env.ARCHIVE_PAYMENT_FILE_PREFIX = process.env.ARCHIVE_PAYMENT_FILE_PREFIX || 'archive-payment-file/';
process.env.DB_CONNECT_TIMEOUT = process.env.DB_CONNECT_TIMEOUT || '3000';
process.env.DB_STARTUP_CHECK = 'false';

const dbName = process.env.DB_NAME || 'payment_system';
const tempDir = path.join(__dirname, '../temp');
const mockS3Dir = path.join(tempDir, 'mock-s3');
const mockBankDir = path.join(tempDir, 'mock-bank');

function prefixToMockS3Path(prefix) {
    return path.join(
        mockS3Dir,
        ...String(prefix || '').replace(/\\/g, '/').split('/').filter(Boolean)
    );
}

function countTxtFilesInMockS3Prefix(prefix) {
    const prefixPath = prefixToMockS3Path(prefix);
    if (!fs.existsSync(prefixPath)) return 0;
    return fs.readdirSync(prefixPath).filter(fileName => fileName.endsWith('.txt')).length;
}

function logStep(message) {
    console.log(`\n[E2E] ${message}`);
}

function getBaseDbConfig(includeDatabase = false) {
    return {
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER || 'root',
        password: process.env.DB_PASSWORD || '',
        database: includeDatabase ? dbName : undefined,
        connectTimeout: Number(process.env.DB_CONNECT_TIMEOUT || 3000),
        multipleStatements: true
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

async function ensureSchema() {
    logStep('Preparing MySQL schema');
    const admin = await mysql.createConnection(getBaseDbConfig(false));
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await admin.end();

    const connection = await mysql.createConnection(getBaseDbConfig(true));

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
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
    `);

    await connection.query(`
        CREATE TABLE IF NOT EXISTS payments (
            id INT AUTO_INCREMENT PRIMARY KEY,
            transaction_id VARCHAR(50) UNIQUE NOT NULL,
            amount DECIMAL(10, 2) NOT NULL,
            batch_id INT DEFAULT NULL,
            batch_file_name VARCHAR(255) DEFAULT NULL,
            status VARCHAR(30) DEFAULT 'PENDING_PROCESSING',
            utr_number VARCHAR(50) DEFAULT NULL,
            remarks VARCHAR(255) DEFAULT NULL,
            bank_response_file_name VARCHAR(255) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
    `);

    await connection.query(`
        CREATE TABLE IF NOT EXISTS payment_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            transaction_id VARCHAR(50) NOT NULL,
            old_status VARCHAR(30),
            new_status VARCHAR(30),
            log_message VARCHAR(255),
            source_file_name VARCHAR(255) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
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
        )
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
    await connection.end();
}

function resetMockFolders() {
    logStep('Resetting mock S3 and mock bank folders');
    fs.rmSync(mockS3Dir, { recursive: true, force: true });
    fs.rmSync(mockBankDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });
}

async function resetPreviousFileLogs(connection) {
    logStep('Clearing previous local file-processing logs for a clean demo view');
    await connection.execute(
        `DELETE FROM file_processing_logs
         WHERE file_name REGEXP '^(ICICI_Batch_|ICICI_Response_)'
         OR file_key REGEXP '(^upload-payment-file/|^response-payment-file/|^archive-payment-file/|^/Output/)'`
    );
}

async function seedTestPayment(connection, transactionId) {
    logStep(`Seeding test payment ${transactionId}`);

    await connection.execute(
        `INSERT INTO payments (transaction_id, amount, status, batch_id, batch_file_name, utr_number, remarks)
         VALUES (?, 1234.56, 'READY_FOR_PROCESSING', NULL, NULL, NULL, NULL)
         ON DUPLICATE KEY UPDATE
            amount = VALUES(amount),
            status = 'READY_FOR_PROCESSING',
            batch_id = NULL,
            batch_file_name = NULL,
            utr_number = NULL,
            remarks = NULL`,
        [transactionId]
    );
}

async function fetchPayment(connection, transactionId) {
    const [rows] = await connection.execute(
        `SELECT transaction_id, amount, status, utr_number, remarks, batch_file_name, updated_at
         FROM payments
         WHERE transaction_id = ?`,
        [transactionId]
    );
    return rows[0];
}

async function fetchAuditLogs(connection, transactionId) {
    const [rows] = await connection.execute(
        `SELECT old_status, new_status, log_message, source_file_name, created_at
         FROM payment_logs
         WHERE transaction_id = ?
         ORDER BY id ASC`,
        [transactionId]
    );
    return rows;
}

async function run() {
    const transactionId = process.env.E2E_TRANSACTION_ID || `E2E_${Date.now()}`;

    try {
        await ensureSchema();
        resetMockFolders();

        const verifyConnection = await mysql.createConnection(getBaseDbConfig(true));
        await resetPreviousFileLogs(verifyConnection);
        await seedTestPayment(verifyConnection, transactionId);

        const fileGeneratorService = require('../services/fileGeneratorService');
        const outboundService = require('../services/outboundService');
        const bankSimulatorService = require('../services/bankSimulatorService');
        const inboundService = require('../services/inboundService');
        const reconciliationService = require('../services/reconciliationService');
        const pool = require('../config/database');

        logStep('Generating handoff .txt file and uploading it to mock S3 upload-payment-file folder');
        const handoff = await fileGeneratorService.createHandoffBatch({
            uploadToS3: true,
            transactionIds: [transactionId]
        });
        console.log(`[E2E] Handoff file: ${handoff.fileName}`);
        console.log(`[E2E] S3 key: ${handoff.s3Key}`);

        logStep('Running outbound watcher to send pending file to mock bank input');
        await outboundService.processOutboundPayments();

        logStep('Running mock bank processor to generate bank response file');
        const bankResults = await bankSimulatorService.processPendingBankFiles();
        console.log(`[E2E] Bank simulator processed files: ${bankResults.length}`);

        logStep('Running inbound poller to upload bank response into mock S3 response-payment-file folder');
        await inboundService.processInboundResponses();

        logStep('Running reconciliation watcher to parse bank response, update MySQL, and archive S3 response file');
        await reconciliationService.processReconciliationResponses();

        const finalPayment = await fetchPayment(verifyConnection, transactionId);
        const auditLogs = await fetchAuditLogs(verifyConnection, transactionId);
        const responseFilesRemaining = countTxtFilesInMockS3Prefix(process.env.RESPONSE_PAYMENT_FILE_PREFIX);
        const archivedResponseFiles = countTxtFilesInMockS3Prefix(process.env.ARCHIVE_PAYMENT_FILE_PREFIX);

        console.log('\n[E2E] Final payment row:');
        console.table([finalPayment]);

        console.log('\n[E2E] Payment audit logs:');
        console.table(auditLogs);
        console.log(`[E2E] Response files remaining in ${process.env.RESPONSE_PAYMENT_FILE_PREFIX}: ${responseFilesRemaining}`);
        console.log(`[E2E] Archived response files in ${process.env.ARCHIVE_PAYMENT_FILE_PREFIX}: ${archivedResponseFiles}`);

        const passed = finalPayment
            && finalPayment.status === 'SUCCESS'
            && finalPayment.utr_number
            && finalPayment.batch_file_name
            && responseFilesRemaining === 0
            && archivedResponseFiles > 0;

        if (!passed) {
            throw new Error('E2E failed: payment row or S3 archive state did not match the expected final result.');
        }

        console.log('\n[E2E] PASS: handoff file generated, sent to mock bank, response parsed, MySQL updated with UTR, and response archived in S3.');

        await verifyConnection.end();
        await pool.end();
    } catch (error) {
        console.error('\n[E2E] FAIL:', error.message || error.code || error.errno || 'Unknown error');
        if (error.code || error.errno || error.sqlMessage) {
            console.error('[E2E] Error details:', {
                code: error.code,
                errno: error.errno,
                sqlState: error.sqlState,
                sqlMessage: error.sqlMessage
            });
        }
        if (error.stack) {
            console.error('[E2E] Stack:', error.stack);
        }
        console.error('[E2E] Check DB_ENABLED, DB_HOST, DB_USER, DB_PASSWORD, and ensure MySQL is running.');
        process.exitCode = 1;
    }
}

run();
