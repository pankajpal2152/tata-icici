const fileGeneratorService = require('../services/fileGeneratorService');
const handoffUploadService = require('../services/handoffUploadService');
const dbService = require('../services/dbService');
const outboundService = require('../services/outboundService');
const inboundService = require('../services/inboundService');
const reconciliationService = require('../services/reconciliationService');
const bankSimulatorService = require('../services/bankSimulatorService');
const logger = require('../utils/logger');
const fs = require('fs');
const path = require('path');

function isAuthorizedLaravelUpload(req) {
    const expectedKey = process.env.LARAVEL_API_KEY;
    if (!expectedKey) return true;
    const apiKey = req.get('x-api-key');
    const authorization = req.get('authorization') || '';
    return apiKey === expectedKey || authorization === `Bearer ${expectedKey}`;
}

function metadataFromRequest(req) {
    return {
        sourceSystem: req.body && req.body.sourceSystem || req.body && req.body.source_system || req.get('x-source-system') || 'LARAVEL',
        batchReference: req.body && req.body.batchReference || req.body && req.body.batch_reference || req.get('x-batch-reference'),
        totalPaymentCount: req.body && req.body.totalPaymentCount || req.body && req.body.total_payment_count || req.get('x-total-payment-count'),
        totalPaymentAmount: req.body && req.body.totalPaymentAmount || req.body && req.body.total_payment_amount || req.get('x-total-payment-amount'),
        generatedAt: req.body && req.body.generatedAt || req.body && req.body.generated_at || req.get('x-generated-at')
    };
}

function filePayloadFromRequest(req) {
    if (req.file) {
        return {
            fileName: req.file.originalname,
            contentBuffer: req.file.buffer
        };
    }

    if (typeof req.body === 'string') {
        return {
            fileName: req.get('x-file-name') || req.query.fileName,
            contentBuffer: Buffer.from(req.body, 'utf8')
        };
    }

    if (req.body && req.body.fileContent) {
        const encoding = req.body.encoding === 'base64' ? 'base64' : 'utf8';
        return {
            fileName: req.body.fileName || req.body.file_name || req.get('x-file-name') || req.query.fileName,
            contentBuffer: Buffer.from(String(req.body.fileContent), encoding)
        };
    }

    return {
        fileName: req.get('x-file-name') || req.query.fileName,
        contentBuffer: null
    };
}

function resetLocalMockStorageForDemo() {
    if (process.env.USE_REAL_SERVICES === 'true' || process.env.NODE_ENV === 'production') {
        return false;
    }

    const mockS3Path = path.join(__dirname, '../temp/mock-s3');
    const mockBankPath = path.join(__dirname, '../temp/mock-bank');
    fs.rmSync(mockS3Path, { recursive: true, force: true });
    fs.rmSync(mockBankPath, { recursive: true, force: true });
    return true;
}

async function handoffPayments(req, res) {
    try {
        logger.info("API request received: Payment Handoff");
        const result = await fileGeneratorService.createHandoffBatch({
            uploadToS3: true,
            transactionIds: req.body && req.body.transactionIds
        });

        if (!result.success) {
            return res.status(404).json({ message: result.message });
        }

        return res.status(201).json({
            message: "Payment handoff file generated and uploaded to S3.",
            batchId: result.batchId,
            fileName: result.fileName,
            s3Key: result.s3Key,
            paymentCount: result.paymentCount,
            nextStep: "Outbound watcher will pick this file from S3 upload-payment-file/ and upload it to bank SFTP."
        });
    } catch (error) {
        logger.error("API Error during payment handoff:", error);
        res.status(500).json({ error: "Failed to create payment handoff file" });
    }
}

async function uploadHandoffFile(req, res) {
    try {
        logger.info("API request received: External Handoff File Upload");

        if (!isAuthorizedLaravelUpload(req)) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized handoff upload request."
            });
        }

        const payload = filePayloadFromRequest(req);
        const result = await handoffUploadService.receiveExternalHandoffFile({
            ...payload,
            metadata: metadataFromRequest(req)
        });

        if (!result.success) {
            return res.status(result.statusCode || 400).json(result);
        }

        return res.status(201).json({
            success: true,
            message: "Handoff file received and uploaded to S3 upload-payment-file/.",
            fileName: result.fileName,
            s3Key: result.s3Key,
            batchId: result.batchId,
            paymentCount: result.paymentCount,
            parsedPaymentRows: result.parsedPaymentRows,
            status: result.status,
            nextStep: result.nextStep
        });
    } catch (error) {
        logger.error("API Error during external handoff upload:", error);
        res.status(500).json({ success: false, error: "Failed to receive handoff file" });
    }
}

async function getPayments(req, res) {
    try {
        const rows = await dbService.getPaymentsForView(req.query.view || 'pending');
        res.status(200).json({ payments: rows });
    } catch (error) {
        logger.error("API Error while fetching payments:", error);
        res.status(500).json({ error: "Failed to fetch payments" });
    }
}

async function initiatePayments(req, res) {
    try {
        const { transactionIds, action } = req.body || {};
        const toStatus = action === 'hold' ? 'ON_HOLD' : 'INITIATE_BANK_PAYMENT';
        const result = await dbService.transitionPayments({
            transactionIds,
            fromStatuses: ['PENDING_PROCESSING', 'ON_HOLD'],
            toStatus,
            message: action === 'hold'
                ? 'Payment moved to On Hold from UI.'
                : 'Payment moved to Initiate Bank Payment from UI.'
        });

        res.status(200).json({
            message: action === 'hold'
                ? 'Selected payment(s) moved to On Hold.'
                : 'Selected payment(s) moved to Initiate Bank Payment.',
            affectedRows: result.affectedRows
        });
    } catch (error) {
        logger.error("API Error while initiating payments:", error);
        res.status(500).json({ error: "Failed to update selected payments" });
    }
}

async function processToBank(req, res) {
    try {
        const { transactionIds } = req.body || {};
        const result = await dbService.transitionPayments({
            transactionIds,
            fromStatuses: ['INITIATE_BANK_PAYMENT'],
            toStatus: 'READY_FOR_PROCESSING',
            message: 'Payment moved to Process To Bank from UI.'
        });

        res.status(200).json({
            message: 'Selected payment(s) are ready for handoff generation.',
            affectedRows: result.affectedRows
        });
    } catch (error) {
        logger.error("API Error while moving payments to process-to-bank:", error);
        res.status(500).json({ error: "Failed to move selected payments to process-to-bank" });
    }
}

async function getDashboardSummary(req, res) {
    try {
        const [batches, fileLogs] = await Promise.all([
            dbService.getRecentBatches(),
            dbService.getRecentFileLogs()
        ]);

        res.status(200).json({ batches, fileLogs });
    } catch (error) {
        logger.error("API Error while fetching dashboard summary:", error);
        res.status(500).json({ error: "Failed to fetch dashboard summary" });
    }
}

async function getDatabaseHealth(req, res) {
    try {
        const health = await dbService.getDatabaseHealth();
        res.status(200).json(health);
    } catch (error) {
        logger.error("API Error while checking database health:", error);
        res.status(503).json({
            connected: false,
            error: error.message || "Database health check failed"
        });
    }
}

async function seedDemoPayments(req, res) {
    try {
        const result = await dbService.seedDemoPayments();
        const mockStorageReset = resetLocalMockStorageForDemo();
        res.status(201).json({
            message: "Demo payment rows are ready.",
            insertedOrUpdated: result.insertedOrUpdated,
            cleanup: result.cleanup,
            mockStorageReset
        });
    } catch (error) {
        logger.error("API Error while seeding demo payments:", error);
        res.status(500).json({ error: "Failed to seed demo payments" });
    }
}

async function runOutboundNow(req, res) {
    try {
        await outboundService.processOutboundPayments();
        res.status(200).json({ message: "Outbound watcher run completed." });
    } catch (error) {
        logger.error("API Error while running outbound watcher:", error);
        res.status(500).json({ error: "Failed to run outbound watcher" });
    }
}

async function runBankSimulatorNow(req, res) {
    try {
        const processedFiles = await bankSimulatorService.processPendingBankFiles();
        res.status(200).json({
            message: processedFiles.length
                ? `Mock bank processed ${processedFiles.length} request file(s).`
                : "Mock bank found no pending request files.",
            processedFiles
        });
    } catch (error) {
        logger.error("API Error while running mock bank simulator:", error);
        res.status(process.env.USE_REAL_SERVICES === 'true' ? 400 : 500).json({
            error: error.message || "Failed to run mock bank simulator"
        });
    }
}

async function runInboundNow(req, res) {
    try {
        const result = await inboundService.processInboundResponses();
        res.status(200).json({ message: "Inbound polling run completed.", result });
    } catch (error) {
        logger.error("API Error while running inbound polling:", error);
        res.status(500).json({ error: "Failed to run inbound polling" });
    }
}

async function runReconciliationNow(req, res) {
    try {
        const result = await reconciliationService.processReconciliationResponses();
        res.status(200).json({ message: "Reconciliation run completed.", result });
    } catch (error) {
        logger.error("API Error while running reconciliation:", error);
        res.status(500).json({ error: "Failed to run reconciliation" });
    }
}

async function downloadPaymentBatch(req, res) {
    try {
        logger.info("API request received: Manual Payment Batch Download");
        const transactionIds = req.query.transactionIds
            ? String(req.query.transactionIds).split(',').map(item => item.trim()).filter(Boolean)
            : undefined;

        const result = await fileGeneratorService.createHandoffBatch({
            uploadToS3: true,
            keepLocalFile: true,
            transactionIds
        });

        if (!result.success) {
            return res.status(404).json({ message: result.message });
        }

        res.setHeader('Content-Type', 'text/plain');
        res.setHeader('Content-Disposition', `attachment; filename="${result.fileName}"`);

        res.download(result.filePath, result.fileName, (err) => {
            if (err) logger.error("Express failed to stream file to client:", err);
            if (result.filePath && fs.existsSync(result.filePath)) {
                fs.unlinkSync(result.filePath);
            }
        });
    } catch (error) {
        logger.error("API Error during file generation:", error);
        res.status(500).json({ error: "Failed to generate file" });
    }
}

module.exports = {
    handoffPayments,
    uploadHandoffFile,
    getPayments,
    initiatePayments,
    processToBank,
    getDashboardSummary,
    getDatabaseHealth,
    seedDemoPayments,
    runOutboundNow,
    runBankSimulatorNow,
    runInboundNow,
    runReconciliationNow,
    downloadPaymentBatch
};
