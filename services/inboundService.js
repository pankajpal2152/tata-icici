const fs = require('fs');
const path = require('path');
const sftpService = require('./sftpService');
const s3Service = require('./s3Service');
const dbService = require('./dbService');
const logger = require('../utils/logger');

let isInboundPollingJobRunning = false;

function ensureTempDir() {
    const tempDirPath = path.join(__dirname, '../temp');
    if (!fs.existsSync(tempDirPath)) fs.mkdirSync(tempDirPath, { recursive: true });
    return tempDirPath;
}

function shouldCleanupLocal(filePath) {
    const tempRoot = path.resolve(path.join(__dirname, '../temp'));
    return path.resolve(filePath).startsWith(tempRoot);
}

async function cleanupLocalFile(filePath) {
    if (filePath && shouldCleanupLocal(filePath) && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
    }
}

async function storeBankOutputInS3(fileItem) {
    const responsePrefix = process.env.RESPONSE_PAYMENT_FILE_PREFIX || process.env.INBOUND_WATCH_PREFIX || 'response-payment-file/';
    const remoteKey = fileItem.remotePath || fileItem.fileName;

    try {
        const alreadyStored = await dbService.hasFileAlreadyProcessed('INBOUND_SFTP', remoteKey);
        if (alreadyStored) {
            logger.info(`Inbound Polling Job: Bank output already stored in S3, skipping ${remoteKey}.`);
            await sftpService.archiveRemoteFile(fileItem.remotePath);
            return null;
        }

        const s3Result = await s3Service.uploadFileToS3(fileItem.filePath, responsePrefix);
        await dbService.recordFileProcessingLog({
            direction: 'INBOUND_SFTP',
            fileName: fileItem.fileName,
            fileKey: remoteKey,
            status: 'SUCCESS',
            message: `Downloaded from bank SFTP and uploaded to S3: ${s3Result.s3Key}`,
            lastModifiedAt: fileItem.modifiedAt || null
        });

        await sftpService.archiveRemoteFile(fileItem.remotePath);

        return {
            filePath: fileItem.filePath,
            fileName: fileItem.fileName,
            fileKey: s3Result.s3Key
        };
    } catch (error) {
        await dbService.recordFileProcessingLog({
            direction: 'INBOUND_SFTP',
            fileName: fileItem.fileName,
            fileKey: remoteKey,
            status: 'FAILED',
            message: error.message,
            lastModifiedAt: fileItem.modifiedAt || null
        });
        throw error;
    }
}

async function processBankSftpResponses(tempDirPath) {
    const downloadedFiles = await sftpService.downloadFromBankServer(tempDirPath);

    if (downloadedFiles.length === 0) {
        logger.info("Inbound Polling Job: No new response files found on bank server.");
        return { downloadedCount: 0, uploadedCount: 0, failedCount: 0 };
    }

    let uploadedCount = 0;
    let failedCount = 0;

    for (const fileItem of downloadedFiles) {
        try {
            const s3FileItem = await storeBankOutputInS3(fileItem);
            if (s3FileItem) uploadedCount++;
        } catch (error) {
            failedCount++;
            logger.error(`Inbound Polling Job: Failed storing bank output ${fileItem.fileName}`, error);
        } finally {
            await cleanupLocalFile(fileItem.filePath);
        }
    }

    return {
        downloadedCount: downloadedFiles.length,
        uploadedCount,
        failedCount
    };
}

async function processInboundResponses() {
    if (isInboundPollingJobRunning) {
        logger.warn("Inbound Polling Job: Previous run is still active. Skipping this schedule.");
        return { skipped: true };
    }

    isInboundPollingJobRunning = true;
    logger.info("--- Starting Inbound Polling Job ---");

    try {
        const tempDirPath = ensureTempDir();
        const result = await processBankSftpResponses(tempDirPath);
        logger.info("--- Inbound Polling Job Complete ---");
        return result;
    } catch (error) {
        logger.error("Critical Error in Inbound Polling Process", error);
        return { error: error.message };
    } finally {
        isInboundPollingJobRunning = false;
    }
}

module.exports = { processInboundResponses };
