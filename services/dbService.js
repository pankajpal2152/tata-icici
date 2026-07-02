const pool = require('../config/database');
const logger = require('../utils/logger');

function getConnection() {
    if (!pool) {
        throw new Error("Database is disabled. Set DB_ENABLED=true and configure MySQL to use database-backed APIs.");
    }
    return pool.getConnection();
}

const VIEW_STATUS_MAP = {
    pending: ['PENDING_PROCESSING'],
    initiate: ['INITIATE_BANK_PAYMENT'],
    process: ['READY_FOR_PROCESSING', 'FILE_GENERATED'],
    hold: ['ON_HOLD'],
    underProcess: ['SENT_TO_BANK', 'PENDING'],
    closed: ['SUCCESS', 'FAILED']
};

function buildInClause(values) {
    return values.map(() => '?').join(',');
}

function isLocalDemoMode() {
    return process.env.USE_REAL_SERVICES !== 'true' && process.env.NODE_ENV !== 'production';
}

async function getPaymentsForView(view = 'pending') {
    const statuses = VIEW_STATUS_MAP[view] || VIEW_STATUS_MAP.pending;
    const connection = await getConnection();

    try {
        const [rows] = await connection.execute(
            `SELECT id, transaction_id, amount, batch_file_name, status, utr_number, remarks, created_at, updated_at
             FROM payments
             WHERE status IN (${buildInClause(statuses)})
             ORDER BY updated_at DESC, id DESC`,
            statuses
        );
        return rows;
    } finally {
        connection.release();
    }
}

async function transitionPayments({ transactionIds, fromStatuses, toStatus, message }) {
    if (!Array.isArray(transactionIds) || transactionIds.length === 0) {
        return { affectedRows: 0 };
    }

    const connection = await getConnection();

    try {
        await connection.beginTransaction();

        const idPlaceholders = buildInClause(transactionIds);
        const statusPlaceholders = buildInClause(fromStatuses);

        await connection.execute(
            `INSERT INTO payment_logs (transaction_id, old_status, new_status, log_message)
             SELECT transaction_id, status, ?, ?
             FROM payments
             WHERE transaction_id IN (${idPlaceholders})
             AND status IN (${statusPlaceholders})`,
            [toStatus, message, ...transactionIds, ...fromStatuses]
        );

        const [result] = await connection.execute(
            `UPDATE payments
             SET status = ?, remarks = NULL
             WHERE transaction_id IN (${idPlaceholders})
             AND status IN (${statusPlaceholders})`,
            [toStatus, ...transactionIds, ...fromStatuses]
        );

        await connection.commit();
        return { affectedRows: result.affectedRows };
    } catch (error) {
        await connection.rollback();
        logger.error("Database: Failed to transition payments.", error);
        throw error;
    } finally {
        connection.release();
    }
}

async function seedDemoPayments() {
    const demoRows = [
        ['OTP_96', 1.00, 'PENDING_PROCESSING'],
        ['OTP_99', 0.50, 'PENDING_PROCESSING'],
        ['OTP_104', 20.00, 'PENDING_PROCESSING'],
        ['OTP_118', 2.00, 'PENDING_PROCESSING'],
        ['OTP_142', 2000.00, 'PENDING_PROCESSING'],
        ['P0070', 6000.00, 'PENDING_PROCESSING'],
        ['P0163', 165200.00, 'PENDING_PROCESSING'],
        ['P0173', 249975.00, 'PENDING_PROCESSING'],
        ['P0177', 27000.00, 'PENDING_PROCESSING'],
        ['P0180', 3000.00, 'PENDING_PROCESSING']
    ];

    const connection = await getConnection();

    try {
        await connection.beginTransaction();
        const cleanup = {
            enabled: false,
            deletedPayments: 0,
            deletedPaymentLogs: 0,
            deletedBatches: 0,
            deletedFileLogs: 0
        };

        if (isLocalDemoMode()) {
            cleanup.enabled = true;

            const [paymentLogsResult] = await connection.execute(
                `DELETE FROM payment_logs
                 WHERE transaction_id REGEXP '^(E2E_|LARAVEL_API_)'
                 OR COALESCE(source_file_name, '') REGEXP '^(ICICI_Batch_|Laravel_Batch_|ICICI_Response_)'`
            );
            cleanup.deletedPaymentLogs = paymentLogsResult.affectedRows;

            const [paymentsResult] = await connection.execute(
                `DELETE FROM payments
                 WHERE transaction_id REGEXP '^(E2E_|LARAVEL_API_)'`
            );
            cleanup.deletedPayments = paymentsResult.affectedRows;

            const [fileLogsResult] = await connection.execute(
                `DELETE FROM file_processing_logs
                 WHERE file_name REGEXP '^(ICICI_Batch_|Laravel_Batch_|ICICI_Response_)'
                 OR file_key REGEXP '(^outbound/|^inbound/|^upload-payment-file/|^response-payment-file/|^archive-payment-file/|^/Output/)'`
            );
            cleanup.deletedFileLogs = fileLogsResult.affectedRows;

            const [batchesResult] = await connection.execute(
                `DELETE FROM payment_batches
                 WHERE batch_file_name REGEXP '^(ICICI_Batch_|Laravel_Batch_)'`
            );
            cleanup.deletedBatches = batchesResult.affectedRows;
        }

        for (const row of demoRows) {
            await connection.execute(
                `INSERT INTO payments (transaction_id, amount, status)
                 VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    amount = VALUES(amount),
                    status = VALUES(status),
                    batch_id = NULL,
                    batch_file_name = NULL,
                    utr_number = NULL,
                    remarks = NULL`,
                row
            );
        }

        await connection.commit();
        return { insertedOrUpdated: demoRows.length, cleanup };
    } catch (error) {
        await connection.rollback();
        logger.error("Database: Failed to seed demo payments.", error);
        throw error;
    } finally {
        connection.release();
    }
}

async function getRecentBatches(limit = 8) {
    const connection = await getConnection();

    try {
        const [rows] = await connection.execute(
            `SELECT id, batch_file_name, source_system, batch_reference, s3_key, status, payment_count,
                    total_amount, error_message, generated_at, sent_to_bank_at, bank_response_received_at, updated_at
             FROM payment_batches
             ORDER BY id DESC
             LIMIT ?`,
            [Number(limit)]
        );
        return rows;
    } finally {
        connection.release();
    }
}

async function getRecentFileLogs(limit = 8) {
    const connection = await getConnection();

    try {
        const [rows] = await connection.execute(
            `SELECT direction, file_name, file_key, status, message, last_modified_at, processed_at, created_at
             FROM file_processing_logs
             ORDER BY id DESC
             LIMIT ?`,
            [Number(limit)]
        );
        return rows;
    } finally {
        connection.release();
    }
}

async function getDatabaseHealth() {
    const connection = await getConnection();

    try {
        const [databaseRows] = await connection.query('SELECT DATABASE() AS database_name, NOW() AS checked_at');
        const [tableRows] = await connection.query(`
            SELECT TABLE_NAME AS table_name, TABLE_ROWS AS estimated_rows
            FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = DATABASE()
            ORDER BY TABLE_NAME
        `);
        const [paymentStatusRows] = await connection.query(`
            SELECT status, COUNT(*) AS total
            FROM payments
            GROUP BY status
            ORDER BY status
        `);

        return {
            connected: true,
            database: databaseRows[0],
            tables: tableRows,
            paymentStatuses: paymentStatusRows
        };
    } finally {
        connection.release();
    }
}

async function recordFileProcessingLog({ direction, fileName, fileKey, status, message, lastModifiedAt }) {
    const connection = await getConnection();
    try {
        await connection.execute(
            `INSERT INTO file_processing_logs (direction, file_name, file_key, status, message, last_modified_at, processed_at)
             VALUES (?, ?, ?, ?, ?, ?, NOW())`,
            [direction, fileName, fileKey, status, message || null, lastModifiedAt || null]
        );
    } catch (error) {
        logger.error("Database: Failed to insert file processing log.", error);
        throw error;
    } finally {
        connection.release();
    }
}

async function hasFileAlreadyProcessed(direction, fileKey) {
    const connection = await getConnection();
    try {
        const [rows] = await connection.execute(
            `SELECT id FROM file_processing_logs
             WHERE direction = ? AND file_key = ? AND status = 'SUCCESS'
             LIMIT 1`,
            [direction, fileKey]
        );
        return rows.length > 0;
    } finally {
        connection.release();
    }
}

async function findBatchByFileName(fileName) {
    const connection = await getConnection();
    try {
        const [rows] = await connection.execute(
            `SELECT id, batch_file_name, status, s3_key
             FROM payment_batches
             WHERE batch_file_name = ?
             LIMIT 1`,
            [fileName]
        );
        return rows[0] || null;
    } finally {
        connection.release();
    }
}

async function createExternalHandoffBatch({
    fileName,
    s3Key,
    sourceSystem,
    batchReference,
    paymentCount,
    totalAmount,
    checksum,
    paymentRows = []
}) {
    const connection = await getConnection();

    try {
        await connection.beginTransaction();

        const [batchResult] = await connection.execute(
            `INSERT INTO payment_batches (
                batch_file_name,
                source_system,
                batch_reference,
                s3_key,
                status,
                payment_count,
                total_amount,
                file_checksum
             )
             VALUES (?, ?, ?, ?, 'UPLOADED_TO_S3', ?, ?, ?)`,
            [
                fileName,
                sourceSystem || 'LARAVEL',
                batchReference || fileName,
                s3Key,
                Number(paymentCount || paymentRows.length || 0),
                Number(totalAmount || 0),
                checksum || null
            ]
        );

        for (const row of paymentRows) {
            await connection.execute(
                `INSERT INTO payments (transaction_id, amount, status, batch_id, batch_file_name)
                 VALUES (?, ?, 'FILE_GENERATED', ?, ?)
                 ON DUPLICATE KEY UPDATE
                    amount = VALUES(amount),
                    batch_id = VALUES(batch_id),
                    batch_file_name = VALUES(batch_file_name),
                    status = CASE
                        WHEN payments.status IN ('SUCCESS', 'FAILED') THEN payments.status
                        ELSE 'FILE_GENERATED'
                    END,
                    utr_number = CASE
                        WHEN payments.status IN ('SUCCESS', 'FAILED') THEN payments.utr_number
                        ELSE NULL
                    END,
                    remarks = CASE
                        WHEN payments.status IN ('SUCCESS', 'FAILED') THEN payments.remarks
                        ELSE NULL
                    END`,
                [row.transactionId, row.amount, batchResult.insertId, fileName]
            );

            await connection.execute(
                `INSERT INTO payment_logs (transaction_id, old_status, new_status, log_message, source_file_name)
                 VALUES (?, NULL, 'FILE_GENERATED', ?, ?)`,
                [row.transactionId, `Received handoff file from ${sourceSystem || 'LARAVEL'}.`, fileName]
            );
        }

        await connection.commit();
        return {
            batchId: batchResult.insertId,
            paymentCount: Number(paymentCount || paymentRows.length || 0)
        };
    } catch (error) {
        await connection.rollback();
        logger.error("Database: Failed to create external handoff batch.", error);
        throw error;
    } finally {
        connection.release();
    }
}

async function markBatchAsSending(s3Key) {
    const connection = await getConnection();
    try {
        await connection.beginTransaction();

        const [rows] = await connection.execute(
            `SELECT id, batch_file_name, s3_key, status
             FROM payment_batches
             WHERE s3_key = ?
             FOR UPDATE`,
            [s3Key]
        );

        if (rows.length === 0) {
            throw new Error(`No payment batch found for S3 key: ${s3Key}`);
        }

        const batch = rows[0];
        if (!['FILE_GENERATED', 'UPLOADED_TO_S3', 'READY_FOR_BANK_TRANSFER', 'OUTBOUND_FAILED', 'BANK_UPLOAD_FAILED'].includes(batch.status)) {
            await connection.rollback();
            return { shouldProcess: false, batch };
        }

        await connection.execute(
            `UPDATE payment_batches
             SET status = 'SENDING_TO_BANK', updated_at = NOW()
             WHERE id = ?`,
            [batch.id]
        );

        await connection.commit();
        return { shouldProcess: true, batch };
    } catch (error) {
        await connection.rollback();
        logger.error("Database: Failed to lock batch for outbound processing.", error);
        throw error;
    } finally {
        connection.release();
    }
}

async function markBatchAsSentToBank(s3Key) {
    const connection = await getConnection();
    try {
        await connection.beginTransaction();

        const [batchRows] = await connection.execute(
            `SELECT id, batch_file_name
             FROM payment_batches
             WHERE s3_key = ?
             FOR UPDATE`,
            [s3Key]
        );

        if (batchRows.length === 0) {
            throw new Error(`No payment batch found for S3 key: ${s3Key}`);
        }

        const batch = batchRows[0];

        await connection.execute(
            `INSERT INTO payment_logs (transaction_id, old_status, new_status, log_message, source_file_name)
             SELECT transaction_id, status, 'SENT_TO_BANK', ?, ?
             FROM payments
             WHERE batch_id = ? AND status = 'FILE_GENERATED'`,
            [`Uploaded to bank SFTP from ${batch.batch_file_name}`, batch.batch_file_name, batch.id]
        );

        const [paymentResult] = await connection.execute(
            `UPDATE payments
             SET status = 'SENT_TO_BANK'
             WHERE batch_id = ? AND status = 'FILE_GENERATED'`,
            [batch.id]
        );

        await connection.execute(
            `UPDATE payment_batches
             SET status = 'SENT_TO_BANK', sent_to_bank_at = NOW(), updated_at = NOW()
             WHERE id = ?`,
            [batch.id]
        );

        await connection.commit();
        logger.info(`Database: Updated ${paymentResult.affectedRows} payment(s) to SENT_TO_BANK for ${batch.batch_file_name}.`);
        return true;
    } catch (error) {
        await connection.rollback();
        logger.error("Database: Failed to update sent-to-bank status.", error);
        throw error;
    } finally {
        connection.release();
    }
}

async function markBatchAsFailed(s3Key, reason) {
    const connection = await getConnection();
    try {
        const [result] = await connection.execute(
            `UPDATE payment_batches
             SET status = 'BANK_UPLOAD_FAILED', error_message = ?, updated_at = NOW()
             WHERE s3_key = ?`,
            [String(reason || '').slice(0, 500), s3Key]
        );
        logger.warn(`Database: Marked ${result.affectedRows} batch(es) as BANK_UPLOAD_FAILED for ${s3Key}.`);
    } finally {
        connection.release();
    }
}

async function updatePaymentRecord({ transactionId, status, utrNumber, errorMessage, sourceFileName }) {
    const connection = await getConnection();
    try {
        await connection.beginTransaction();

        const [rows] = await connection.execute(
            'SELECT status, utr_number FROM payments WHERE transaction_id = ? FOR UPDATE',
            [transactionId]
        );

        if (rows.length === 0) {
            throw new Error(`Transaction ${transactionId} not found.`);
        }

        const currentRecord = rows[0];

        // Skip if already processed with a valid UTR
        if (currentRecord.utr_number && currentRecord.utr_number !== 'NA') {
            logger.warn(`Transaction ${transactionId} already has a UTR. Skipping duplicate update.`);
            await connection.rollback();
            return;
        }

        await connection.execute(
            `UPDATE payments
             SET status = ?, utr_number = ?, remarks = ?, bank_response_file_name = ?
             WHERE transaction_id = ?`,
            [status, utrNumber, errorMessage, sourceFileName || null, transactionId]
        );

        await connection.execute(
            `UPDATE payment_batches b
             JOIN payments p ON p.batch_id = b.id
             SET b.status = 'BANK_RESPONSE_RECEIVED',
                 b.bank_response_received_at = COALESCE(b.bank_response_received_at, NOW()),
                 b.updated_at = NOW()
             WHERE p.transaction_id = ?`,
            [transactionId]
        );

        await connection.execute(
            `INSERT INTO payment_logs (transaction_id, old_status, new_status, log_message, source_file_name)
             VALUES (?, ?, ?, ?, ?)`,
            [transactionId, currentRecord.status, status, `SFTP Update. UTR: ${utrNumber || 'N/A'}`, sourceFileName || null]
        );

        await connection.commit();
        logger.info(`Successfully updated transaction ${transactionId} -> ${status}`);
    } catch (error) {
        await connection.rollback();
        logger.error(`Database transaction failed for ${transactionId}`, error);
        throw error;
    } finally {
        connection.release();
    }
}

module.exports = {
    getPaymentsForView,
    transitionPayments,
    seedDemoPayments,
    getRecentBatches,
    getRecentFileLogs,
    getDatabaseHealth,
    updatePaymentRecord,
    recordFileProcessingLog,
    hasFileAlreadyProcessed,
    findBatchByFileName,
    createExternalHandoffBatch,
    markBatchAsSending,
    markBatchAsSentToBank,
    markBatchAsFailed
};
