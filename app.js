const express = require('express');
const cron = require('node-cron');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
require('dotenv').config();
const logger = require('./utils/logger');
const paymentController = require('./controllers/paymentController');
const outboundService = require('./services/outboundService');
const inboundService = require('./services/inboundService');
const reconciliationService = require('./services/reconciliationService');
const app = express();
const maxHandoffFileSize = Number(process.env.MAX_HANDOFF_FILE_SIZE_BYTES || 5 * 1024 * 1024);
const handoffUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxHandoffFileSize }
});
const handoffTextParser = express.text({
    type: ['text/plain', 'text/*'],
    limit: maxHandoffFileSize
});

function parseHandoffUpload(req, res, next) {
    const contentType = req.headers['content-type'] || '';

    if (contentType.startsWith('multipart/form-data')) {
        return handoffUpload.single('file')(req, res, (error) => {
            if (error) {
                return res.status(400).json({
                    success: false,
                    message: error.message || 'Invalid multipart handoff upload.'
                });
            }
            return next();
        });
    }

    if (contentType.startsWith('text/')) {
        return handoffTextParser(req, res, next);
    }

    return next();
}

app.use(express.json());
app.get('/favicon.ico', (req, res) => res.status(204).end());
app.use(express.static(path.join(__dirname, 'public')));

// Ensure temp directory exists on startup
const tempDirPath = path.join(__dirname, 'temp');
if (!fs.existsSync(tempDirPath)) fs.mkdirSync(tempDirPath);

// --- API ROUTES ---
app.post('/api/handoff-files/upload', parseHandoffUpload, paymentController.uploadHandoffFile);
app.get('/api/payments', paymentController.getPayments);
app.post('/api/payments/initiate', paymentController.initiatePayments);
app.post('/api/payments/process-to-bank', paymentController.processToBank);
app.post('/api/payments/handoff', paymentController.handoffPayments);
app.get('/api/payments/download-batch', paymentController.downloadPaymentBatch);
app.get('/api/payments/dashboard-summary', paymentController.getDashboardSummary);
app.post('/api/demo/seed-payments', paymentController.seedDemoPayments);
app.post('/api/demo/run-outbound', paymentController.runOutboundNow);
app.post('/api/demo/run-bank-simulator', paymentController.runBankSimulatorNow);
app.post('/api/demo/run-inbound', paymentController.runInboundNow);
app.post('/api/demo/run-reconciliation', paymentController.runReconciliationNow);
app.get('/health', (req, res) => res.status(200).json({ status: 'OK' }));
app.get('/health/db', paymentController.getDatabaseHealth);
app.get('/bank-payment', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- CRON SCHEDULERS ---
logger.info("Initializing Cron Schedulers...");

// Outbound Phase: watches S3 upload-payment-file/ for new .txt files every minute by default.
cron.schedule(process.env.OUTBOUND_CRON || '* * * * *', async () => {
    await outboundService.processOutboundPayments();
});

// Inbound Polling Phase: watches bank output every hour and stores response .txt files in S3 response-payment-file/.
cron.schedule(process.env.INBOUND_CRON || '0 * * * *', async () => {
    await inboundService.processInboundResponses();
});

// Reconciliation Phase: watches S3 response-payment-file/, updates DB, then archives processed response files.
cron.schedule(process.env.RECONCILIATION_CRON || '* * * * *', async () => {
    await reconciliationService.processReconciliationResponses();
});

// --- START SERVER ---
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    logger.success(`Payment Integration API running on port ${PORT}`);
    logger.success(`Environment: ${process.env.NODE_ENV}`);
});
