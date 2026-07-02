const fs = require('fs');
const path = require('path');
const s3Service = require('./s3Service');
const sftpService = require('./sftpService');
const dbService = require('./dbService');
const logger = require('../utils/logger');

let isOutboundJobRunning = false;

async function processOutboundPayments() {
    if (isOutboundJobRunning) {
        logger.warn("Outbound Job: Previous run is still active. Skipping this schedule.");
        return;
    }

    isOutboundJobRunning = true;
    logger.info("--- Starting Outbound Payment Job ---");

    try {
        const outboundPrefix = process.env.UPLOAD_PAYMENT_FILE_PREFIX || process.env.OUTBOUND_WATCH_PREFIX || 'upload-payment-file/';
        const tempDirPath = path.join(__dirname, '../temp');

        if (!fs.existsSync(tempDirPath)) fs.mkdirSync(tempDirPath, { recursive: true });

        const pendingFiles = await s3Service.listTextFiles(outboundPrefix);
        if (pendingFiles.length === 0) {
            logger.info(`Outbound Job: No new S3 .txt files found under ${outboundPrefix}.`);
            return;
        }

        let processedCount = 0;
        let skippedProcessedCount = 0;
        let skippedLockedCount = 0;

        for (const file of pendingFiles) {
            let localFilePath;

            try {
                const alreadyProcessed = await dbService.hasFileAlreadyProcessed('OUTBOUND', file.key);
                if (alreadyProcessed) {
                    skippedProcessedCount++;
                    continue;
                }

                const lockResult = await dbService.markBatchAsSending(file.key);
                if (!lockResult.shouldProcess) {
                    skippedLockedCount++;
                    continue;
                }

                localFilePath = await s3Service.downloadFileFromS3(file.key, tempDirPath);
                await sftpService.uploadToBankServer(localFilePath, file.fileName);

                await dbService.markBatchAsSentToBank(file.key);
                await dbService.recordFileProcessingLog({
                    direction: 'OUTBOUND',
                    fileName: file.fileName,
                    fileKey: file.key,
                    status: 'SUCCESS',
                    message: 'Uploaded to bank SFTP and marked payments SENT_TO_BANK.'
                });

                logger.success(`Outbound Job: Completed ${file.fileName}`);
                processedCount++;
            } catch (error) {
                logger.error(`Outbound Job: Failed processing ${file.key}`, error);

                try {
                    await dbService.markBatchAsFailed(file.key, error.message);
                } catch (dbError) {
                    logger.error(`Outbound Job: Failed to mark batch as failed for ${file.key}`, dbError);
                }

                try {
                    await dbService.recordFileProcessingLog({
                        direction: 'OUTBOUND',
                        fileName: file.fileName,
                        fileKey: file.key,
                        status: 'FAILED',
                        message: error.message
                    });
                } catch (logError) {
                    logger.error(`Outbound Job: Failed to record file log for ${file.key}`, logError);
                }
            } finally {
                if (localFilePath && fs.existsSync(localFilePath)) {
                    fs.unlinkSync(localFilePath);
                    logger.info(`Cleaned up local file: ${path.basename(localFilePath)}`);
                }
            }
        }

        if (skippedProcessedCount > 0) {
            logger.info(`Outbound Job: Skipped ${skippedProcessedCount} already processed file(s) kept in S3 ${outboundPrefix} by design.`);
        }

        if (skippedLockedCount > 0) {
            logger.info(`Outbound Job: Skipped ${skippedLockedCount} locked or non-ready batch file(s).`);
        }

        if (processedCount === 0 && skippedProcessedCount === pendingFiles.length) {
            logger.info("Outbound Job: No new bank-transfer file needed in this run.");
        }

        logger.info("--- Outbound Payment Job Complete ---");
    } catch (error) {
        logger.error("Critical Error in Outbound Process", error);
    } finally {
        isOutboundJobRunning = false;
    }
}

module.exports = { processOutboundPayments };
