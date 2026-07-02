const crypto = require('crypto');
const path = require('path');
const s3Service = require('./s3Service');
const dbService = require('./dbService');
const logger = require('../utils/logger');

function sanitizeFileName(fileName) {
    const rawName = String(fileName || '').trim();
    return path.basename(rawName.replace(/\\/g, '/'));
}

function validateUpload({ fileName, contentBuffer }) {
    const cleanFileName = sanitizeFileName(fileName);
    const maxBytes = Number(process.env.MAX_HANDOFF_FILE_SIZE_BYTES || 5 * 1024 * 1024);

    if (!cleanFileName) {
        return { valid: false, message: 'File name is required.' };
    }

    if (cleanFileName !== fileName && String(fileName || '').includes('..')) {
        return { valid: false, message: 'Invalid file name.' };
    }

    if (!cleanFileName.toLowerCase().endsWith('.txt')) {
        return { valid: false, message: 'Only .txt handoff files are allowed.' };
    }

    if (!Buffer.isBuffer(contentBuffer) || contentBuffer.length === 0) {
        return { valid: false, message: 'Handoff file is empty.' };
    }

    if (!contentBuffer.toString('utf8').trim()) {
        return { valid: false, message: 'Handoff file has no readable content.' };
    }

    if (contentBuffer.length > maxBytes) {
        return { valid: false, message: `Handoff file exceeds maximum size ${maxBytes} bytes.` };
    }

    return { valid: true, fileName: cleanFileName };
}

function parsePaymentRowsFromHandoff(content) {
    const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length < 2) return [];

    const headers = lines[0].split(',').map(header => header.trim().toLowerCase());
    const transactionIndex = headers.findIndex(header => ['transactionid', 'transaction_id', 'reference_no', 'reference'].includes(header));
    const amountIndex = headers.findIndex(header => ['amount', 'payableamount', 'payable_amount'].includes(header));

    if (transactionIndex === -1 || amountIndex === -1) {
        return [];
    }

    return lines.slice(1)
        .map(line => line.split(',').map(value => value.trim()))
        .filter(columns => columns[transactionIndex])
        .map(columns => ({
            transactionId: columns[transactionIndex],
            amount: Number(columns[amountIndex] || 0) || 0
        }));
}

async function receiveExternalHandoffFile({ fileName, contentBuffer, metadata = {} }) {
    const validation = validateUpload({ fileName, contentBuffer });
    if (!validation.valid) {
        return { success: false, statusCode: 400, message: validation.message };
    }

    const cleanFileName = validation.fileName;
    const existingBatch = await dbService.findBatchByFileName(cleanFileName);
    if (existingBatch) {
        return {
            success: false,
            statusCode: 409,
            message: 'Duplicate file. This handoff file was already received.',
            fileName: cleanFileName,
            existingStatus: existingBatch.status
        };
    }

    const checksum = crypto.createHash('sha256').update(contentBuffer).digest('hex');
    const outboundPrefix = process.env.UPLOAD_PAYMENT_FILE_PREFIX || process.env.OUTBOUND_WATCH_PREFIX || 'upload-payment-file/';
    const s3Result = await s3Service.uploadBufferToS3(contentBuffer, cleanFileName, outboundPrefix);
    const content = contentBuffer.toString('utf8');
    const paymentRows = parsePaymentRowsFromHandoff(content);

    const batch = await dbService.createExternalHandoffBatch({
        fileName: cleanFileName,
        s3Key: s3Result.s3Key,
        sourceSystem: metadata.sourceSystem || metadata.source_system || 'LARAVEL',
        batchReference: metadata.batchReference || metadata.batch_reference || cleanFileName,
        paymentCount: Number(metadata.totalPaymentCount || metadata.total_payment_count || paymentRows.length || 0),
        totalAmount: Number(metadata.totalPaymentAmount || metadata.total_payment_amount || 0),
        checksum,
        paymentRows
    });

    await dbService.recordFileProcessingLog({
        direction: 'OUTBOUND_UPLOAD',
        fileName: cleanFileName,
        fileKey: s3Result.s3Key,
        status: 'SUCCESS',
        message: `Received from ${metadata.sourceSystem || metadata.source_system || 'LARAVEL'} and uploaded to S3.`
    });

    logger.success(`External handoff file received and stored in S3: ${cleanFileName}`);

    return {
        success: true,
        fileName: cleanFileName,
        s3Key: s3Result.s3Key,
        batchId: batch.batchId,
        paymentCount: batch.paymentCount,
        parsedPaymentRows: paymentRows.length,
        status: 'UPLOADED_TO_S3',
        nextStep: 'Outbound watcher will download this file from S3 upload-payment-file/ and upload it to bank SFTP.'
    };
}

module.exports = {
    receiveExternalHandoffFile
};
