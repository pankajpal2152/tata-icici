const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

const MOCK_BANK_ROOT = path.join(__dirname, '../temp/mock-bank');

function ensureDirectory(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
}

function normalizeRemoteDir(dirPath) {
    const value = dirPath || '/';
    return value.endsWith('/') ? value : `${value}/`;
}

function getMockBankPath(remotePath) {
    return path.join(
        MOCK_BANK_ROOT,
        ...remotePath.replace(/\\/g, '/').split('/').filter(part => part && part !== '..')
    );
}

function createUtr(transactionId) {
    const cleanId = transactionId.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(-8);
    return `ICI${Date.now()}${cleanId}`.slice(0, 24);
}

function parseRequestFile(filePath) {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) return [];

    const lines = content.split(/\r?\n/).filter(Boolean);
    return lines.slice(1).map(line => {
        const [transactionId, amount] = line.split(',');
        return {
            transactionId: (transactionId || '').trim(),
            amount: (amount || '0').trim()
        };
    }).filter(row => row.transactionId);
}

async function processPendingBankFiles() {
    if (process.env.USE_REAL_SERVICES === 'true') {
        throw new Error('Bank simulator can only run when USE_REAL_SERVICES=false.');
    }

    const inputDir = getMockBankPath(normalizeRemoteDir(process.env.SFTP_INPUT_DIR || '/Input'));
    const outputDir = getMockBankPath(normalizeRemoteDir(process.env.SFTP_OUTPUT_DIR || '/Output'));
    const processedDir = getMockBankPath('/BankProcessed');

    ensureDirectory(inputDir);
    ensureDirectory(outputDir);
    ensureDirectory(processedDir);

    const requestFiles = fs.readdirSync(inputDir).filter(fileName => fileName.endsWith('.txt'));
    const processedFiles = [];

    for (const requestFile of requestFiles) {
        const requestPath = path.join(inputDir, requestFile);
        const rows = parseRequestFile(requestPath);

        if (rows.length === 0) {
            logger.warn(`[MOCK BANK] Skipping empty request file: ${requestFile}`);
            continue;
        }

        const responseFileName = `ICICI_Response_${Date.now()}_${requestFile}`;
        const responsePath = path.join(outputDir, responseFileName);
        const responseRows = [
            'TransactionID,Amount,Status,UTR_Number,ErrorMessage',
            ...rows.map(row => `${row.transactionId},${row.amount},SUCCESS,${createUtr(row.transactionId)},None`)
        ];

        fs.writeFileSync(responsePath, `${responseRows.join('\n')}\n`);

        const processedPath = path.join(processedDir, requestFile);
        if (fs.existsSync(processedPath)) {
            fs.rmSync(processedPath, { force: true });
        }
        fs.renameSync(requestPath, processedPath);

        processedFiles.push({
            requestFile,
            responseFileName,
            transactionCount: rows.length
        });

        logger.success(`[MOCK BANK] Processed ${requestFile} and created ${responseFileName}`);
    }

    return processedFiles;
}

module.exports = { processPendingBankFiles };
