const fs = require('fs');
const path = require('path');
const pool = require('../config/database');
const s3Service = require('./s3Service');
const dbService = require('./dbService');
const logger = require('../utils/logger');

function getConnection() {
    if (!pool) {
        throw new Error("Database is disabled. Set DB_ENABLED=true and configure MySQL before generating handoff files from the backend.");
    }
    return pool.getConnection();
}

async function createHandoffBatch(options = {}) {
    const uploadToS3 = options.uploadToS3 !== false;
    const keepLocalFile = options.keepLocalFile === true;
    const transactionIds = Array.isArray(options.transactionIds) ? options.transactionIds.filter(Boolean) : [];
    const connection = await getConnection();
    let filePath;
    let s3Key;

    try {
        await connection.beginTransaction();

        const params = [];
        let query = `SELECT id, transaction_id, amount, status
                     FROM payments
                     WHERE status = 'READY_FOR_PROCESSING'`;

        if (transactionIds.length > 0) {
            query += ` AND transaction_id IN (${transactionIds.map(() => '?').join(',')})`;
            params.push(...transactionIds);
        }

        query += ` FOR UPDATE`;

        const [rows] = await connection.execute(query, params);

        if (rows.length === 0) {
            await connection.rollback();
            return { success: false, message: "No pending payments found." };
        }

        let fileContent = 'TransactionID,Amount,Status\n';
        const paymentIds = [];
        let totalAmount = 0;

        rows.forEach(row => {
            fileContent += `${row.transaction_id},${row.amount},INITIATED\n`;
            paymentIds.push(row.id);
            totalAmount += Number(row.amount || 0);
        });

        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const fileName = `ICICI_Batch_${dateStr}_${Date.now()}.txt`;

        const tempDirPath = path.join(__dirname, '../temp');
        if (!fs.existsSync(tempDirPath)) fs.mkdirSync(tempDirPath, { recursive: true });

        filePath = path.join(tempDirPath, fileName);
        fs.writeFileSync(filePath, fileContent);

        const [batchResult] = await connection.execute(
            `INSERT INTO payment_batches (batch_file_name, source_system, batch_reference, status, payment_count, total_amount)
             VALUES (?, 'UI', ?, 'GENERATING', ?, ?)`,
            [fileName, fileName, rows.length, totalAmount]
        );

        if (uploadToS3) {
            const s3Result = await s3Service.uploadFileToS3(
                filePath,
                process.env.UPLOAD_PAYMENT_FILE_PREFIX || process.env.OUTBOUND_WATCH_PREFIX || 'upload-payment-file/'
            );
            s3Key = s3Result.s3Key;
        }

        const placeholders = paymentIds.map(() => '?').join(',');
        await connection.execute(
            `UPDATE payments
             SET status = 'FILE_GENERATED', batch_id = ?, batch_file_name = ?
             WHERE id IN (${placeholders})`,
            [batchResult.insertId, fileName, ...paymentIds]
        );

        await connection.execute(
            `UPDATE payment_batches
             SET status = 'FILE_GENERATED', s3_key = ?, updated_at = NOW()
             WHERE id = ?`,
            [s3Key || null, batchResult.insertId]
        );

        await connection.commit();
        logger.success(`Handoff file generated successfully: ${fileName}`);

        if (!keepLocalFile && filePath && fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
            logger.info(`Cleaned up local handoff file: ${fileName}`);
        }

        return {
            success: true,
            filePath: keepLocalFile ? filePath : null,
            fileName,
            s3Key,
            batchId: batchResult.insertId,
            paymentCount: rows.length
        };
    } catch (error) {
        await connection.rollback();
        logger.error("Error generating handoff file:", error);

        if (s3Key) {
            try {
                await dbService.recordFileProcessingLog({
                    direction: 'OUTBOUND_UPLOAD',
                    fileName: path.basename(s3Key),
                    fileKey: s3Key,
                    status: 'FAILED',
                    message: error.message
                });
            } catch (moveError) {
                logger.error("Failed to record failed handoff upload log.", moveError);
            }
        }

        if (filePath && fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }

        throw error;
    } finally {
        connection.release();
    }
}

module.exports = {
    createHandoffBatch,
    generatePaymentFile: createHandoffBatch
};
