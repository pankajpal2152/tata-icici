const fs = require('fs');
const path = require('path');
const s3Service = require('./s3Service');
const parserService = require('./parserService');
const dbService = require('./dbService');
const logger = require('../utils/logger');

let isReconciliationJobRunning = false;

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

async function processResponseS3File(file, tempDirPath) {
    let localFilePath;

    try {
        const archivePrefix = process.env.ARCHIVE_PAYMENT_FILE_PREFIX || 'archive-payment-file/';
        const alreadyProcessed = await dbService.hasFileAlreadyProcessed('RECONCILIATION', file.key);
        if (alreadyProcessed) {
            return { status: 'SKIPPED_ALREADY_PROCESSED' };
        }

        localFilePath = await s3Service.downloadFileFromS3(file.key, tempDirPath);
        const result = await parserService.processResponseFile(localFilePath, {
            sourceFileName: file.fileName
        });

        const hasOnlyErrors = result.processedCount === 0 && result.errorCount > 0;
        if (hasOnlyErrors) {
            await dbService.recordFileProcessingLog({
                direction: 'RECONCILIATION',
                fileName: file.fileName,
                fileKey: file.key,
                status: 'FAILED',
                message: 'Response file had no valid rows. File was kept in S3 for review.'
            });
            logger.warn(`Reconciliation Job: ${file.fileName} had no valid rows. File remains in response-payment-file/.`);
            return { status: 'FAILED_NO_VALID_ROWS' };
        }

        const archiveResult = await s3Service.moveFileToFolder(file.key, archivePrefix);
        await dbService.recordFileProcessingLog({
            direction: 'RECONCILIATION',
            fileName: file.fileName,
            fileKey: file.key,
            status: 'SUCCESS',
            message: `Processed ${result.processedCount} row(s), skipped ${result.errorCount} row(s), then archived response file to ${archiveResult.s3Key}.`
        });

        logger.success(`Reconciliation Job: Completed and archived ${file.fileName} to ${archiveResult.s3Key}.`);
        return { status: 'SUCCESS' };
    } finally {
        await cleanupLocalFile(localFilePath);
    }
}

async function processReconciliationResponses() {
    if (isReconciliationJobRunning) {
        logger.warn("Reconciliation Job: Previous run is still active. Skipping this schedule.");
        return { skipped: true };
    }

    isReconciliationJobRunning = true;
    logger.info("--- Starting Reconciliation Job ---");

    try {
        const responsePrefix = process.env.RESPONSE_PAYMENT_FILE_PREFIX || process.env.INBOUND_WATCH_PREFIX || 'response-payment-file/';
        const tempDirPath = ensureTempDir();
        const pendingFiles = await s3Service.listTextFiles(responsePrefix);

        if (pendingFiles.length === 0) {
            logger.info(`Reconciliation Job: No new response files found under ${responsePrefix}.`);
            return { processedCount: 0, skippedCount: 0, failedCount: 0 };
        }

        let processedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;

        for (const file of pendingFiles) {
            try {
                const result = await processResponseS3File(file, tempDirPath);
                if (result.status === 'SUCCESS') processedCount++;
                else if (result.status === 'SKIPPED_ALREADY_PROCESSED') skippedCount++;
                else failedCount++;
            } catch (error) {
                failedCount++;
                logger.error(`Reconciliation Job: Failed processing ${file.key}`, error);
                try {
                    await dbService.recordFileProcessingLog({
                        direction: 'RECONCILIATION',
                        fileName: file.fileName,
                        fileKey: file.key,
                        status: 'FAILED',
                        message: error.message
                    });
                } catch (logError) {
                    logger.error(`Reconciliation Job: Failed to record file log for ${file.key}`, logError);
                }
            }
        }

        if (skippedCount > 0) {
            logger.info(`Reconciliation Job: Skipped ${skippedCount} already processed file(s).`);
        }

        logger.info("--- Reconciliation Job Complete ---");
        return { processedCount, skippedCount, failedCount };
    } catch (error) {
        logger.error("Critical Error in Reconciliation Process", error);
        return { error: error.message };
    } finally {
        isReconciliationJobRunning = false;
    }
}

module.exports = { processReconciliationResponses };
