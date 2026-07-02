const fs = require('fs');
const readline = require('readline');
const dbService = require('./dbService');
const logger = require('../utils/logger');

const VALID_BANK_STATUSES = new Set(['SUCCESS', 'FAILED', 'PENDING']);

async function processResponseFile(filePath, options = {}) {
    logger.info(`Starting parser for file: ${filePath}`);
    const fileStream = fs.createReadStream(filePath);
    const sourceFileName = options.sourceFileName || require('path').basename(filePath);

    const rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity
    });

    let isFirstLine = true;
    let processedCount = 0;
    let errorCount = 0;

    for await (const line of rl) {
        if (!line.trim()) continue;

        if (isFirstLine) {
            isFirstLine = false;
            continue;
        }

        try {
            const [TransactionID, Amount, Status, UTR_Number, ErrorMessage] = line.split(',');

            if (!TransactionID || !Status) throw new Error("Missing critical columns");
            const normalizedStatus = Status.trim().toUpperCase();
            if (!VALID_BANK_STATUSES.has(normalizedStatus)) {
                throw new Error(`Unsupported status: ${normalizedStatus}`);
            }

            await dbService.updatePaymentRecord({
                transactionId: TransactionID.trim(),
                status: normalizedStatus,
                utrNumber: (UTR_Number && UTR_Number.trim() !== 'NA') ? UTR_Number.trim() : null,
                errorMessage: (ErrorMessage && ErrorMessage.trim() !== 'None') ? ErrorMessage.trim() : null,
                sourceFileName
            });
            processedCount++;
        } catch (error) {
            logger.warn(`Row processing skipped [${line}]. Reason: ${error.message}`);
            errorCount++;
        }
    }

    logger.success(`Finished parsing. Success: ${processedCount}, Errors: ${errorCount}`);
    return { processedCount, errorCount };
}

module.exports = { processResponseFile };
