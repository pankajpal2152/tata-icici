process.env.AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE =
    process.env.AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE || '1';

const AWS = require('aws-sdk');
const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
require('dotenv').config();

AWS.config.update({
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    region: process.env.AWS_REGION
});

const s3 = new AWS.S3();
const BUCKET_NAME = process.env.S3_BUCKET_NAME;
const MOCK_S3_ROOT = path.join(__dirname, '../temp/mock-s3');

function normalizePrefix(prefix = '') {
    return prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix;
}

function isDirectChildOfPrefix(key, prefix) {
    const normalizedPrefix = normalizePrefix(prefix);
    if (!key.startsWith(normalizedPrefix)) return false;

    const remainder = key.slice(normalizedPrefix.length);
    return remainder.length > 0 && !remainder.includes('/');
}

function safeKeyParts(key) {
    return key.replace(/\\/g, '/').split('/').filter(part => part && part !== '..');
}

function getMockPath(key) {
    return path.join(MOCK_S3_ROOT, ...safeKeyParts(key));
}

function ensureDirectory(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
}

function isMockMode() {
    return process.env.USE_REAL_SERVICES !== 'true';
}

function walkMockFiles(dirPath, prefixParts = []) {
    if (!fs.existsSync(dirPath)) return [];

    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const files = [];

    for (const entry of entries) {
        const currentPath = path.join(dirPath, entry.name);
        const currentParts = [...prefixParts, entry.name];

        if (entry.isDirectory()) {
            files.push(...walkMockFiles(currentPath, currentParts));
        } else {
            const stats = fs.statSync(currentPath);
            files.push({
                key: currentParts.join('/'),
                fileName: entry.name,
                size: stats.size,
                lastModified: stats.mtime
            });
        }
    }

    return files;
}

async function uploadFileToS3(filePath, destinationFolder = 'upload-payment-file/') {
    const fileName = path.basename(filePath);
    const s3Key = `${normalizePrefix(destinationFolder)}${fileName}`;

    if (isMockMode()) {
        const mockPath = getMockPath(s3Key);
        ensureDirectory(path.dirname(mockPath));
        fs.copyFileSync(filePath, mockPath);
        logger.info(`[MOCK S3] Stored ${fileName} at ${mockPath}`);
        return { success: true, s3Key };
    }

    const fileStream = fs.createReadStream(filePath);
    try {
        const result = await s3.upload({ Bucket: BUCKET_NAME, Key: s3Key, Body: fileStream }).promise();
        logger.success(`S3 Upload successful: ${result.Location}`);
        return { success: true, s3Key: s3Key, url: result.Location };
    } catch (error) {
        logger.error(`S3 Upload failed for ${fileName}`, error);
        throw error;
    }
}

async function uploadBufferToS3(buffer, fileName, destinationFolder = 'upload-payment-file/', contentType = 'text/plain') {
    const cleanFileName = path.basename(String(fileName || '').replace(/\\/g, '/'));
    const s3Key = `${normalizePrefix(destinationFolder)}${cleanFileName}`;

    if (isMockMode()) {
        const mockPath = getMockPath(s3Key);
        ensureDirectory(path.dirname(mockPath));
        fs.writeFileSync(mockPath, buffer);
        logger.info(`[MOCK S3] Stored ${cleanFileName} at ${mockPath}`);
        return { success: true, s3Key };
    }

    try {
        const result = await s3.upload({
            Bucket: BUCKET_NAME,
            Key: s3Key,
            Body: buffer,
            ContentType: contentType
        }).promise();
        logger.success(`S3 Upload successful: ${result.Location}`);
        return { success: true, s3Key, url: result.Location };
    } catch (error) {
        logger.error(`S3 Upload failed for ${cleanFileName}`, error);
        throw error;
    }
}

async function listTextFiles(prefix = 'upload-payment-file/') {
    const normalizedPrefix = normalizePrefix(prefix);

    if (isMockMode()) {
        const files = walkMockFiles(MOCK_S3_ROOT)
            .filter(file => isDirectChildOfPrefix(file.key, normalizedPrefix) && file.key.endsWith('.txt'))
            .sort((a, b) => a.lastModified - b.lastModified || a.key.localeCompare(b.key));
        logger.info(`[MOCK S3] Found ${files.length} .txt file(s) under ${normalizedPrefix}`);
        return files;
    }

    const files = [];
    let continuationToken;

    do {
        const response = await s3.listObjectsV2({
            Bucket: BUCKET_NAME,
            Prefix: normalizedPrefix,
            ContinuationToken: continuationToken
        }).promise();

        (response.Contents || []).forEach(item => {
            if (item.Key && isDirectChildOfPrefix(item.Key, normalizedPrefix) && item.Key.endsWith('.txt')) {
                files.push({
                    key: item.Key,
                    fileName: path.basename(item.Key),
                    size: item.Size,
                    lastModified: item.LastModified
                });
            }
        });

        continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);

    files.sort((a, b) => a.lastModified - b.lastModified || a.key.localeCompare(b.key));
    logger.info(`S3: Found ${files.length} .txt file(s) under ${normalizedPrefix}`);
    return files;
}

async function downloadFileFromS3(s3Key, localDestDir) {
    ensureDirectory(localDestDir);
    const localFilePath = path.join(localDestDir, path.basename(s3Key));

    if (isMockMode()) {
        const mockPath = getMockPath(s3Key);
        if (!fs.existsSync(mockPath)) {
            throw new Error(`Mock S3 file not found: ${s3Key}`);
        }
        fs.copyFileSync(mockPath, localFilePath);
        logger.info(`[MOCK S3] Downloaded ${s3Key} to ${localFilePath}`);
        return localFilePath;
    }

    await new Promise((resolve, reject) => {
        const readStream = s3.getObject({ Bucket: BUCKET_NAME, Key: s3Key }).createReadStream();
        const writeStream = fs.createWriteStream(localFilePath);

        readStream.on('error', reject);
        writeStream.on('error', reject);
        writeStream.on('close', resolve);
        readStream.pipe(writeStream);
    });

    logger.success(`S3: Downloaded ${s3Key} to ${localFilePath}`);
    return localFilePath;
}

async function moveFileInS3(sourceKey, destinationKey) {
    if (isMockMode()) {
        const sourcePath = getMockPath(sourceKey);
        const destinationPath = getMockPath(destinationKey);

        if (!fs.existsSync(sourcePath)) {
            throw new Error(`Mock S3 file not found: ${sourceKey}`);
        }

        ensureDirectory(path.dirname(destinationPath));
        if (fs.existsSync(destinationPath)) {
            fs.rmSync(destinationPath, { force: true });
        }
        fs.renameSync(sourcePath, destinationPath);
        logger.info(`[MOCK S3] Moved ${sourceKey} to ${destinationKey}`);
        return { success: true, s3Key: destinationKey };
    }

    const encodedSourceKey = encodeURIComponent(sourceKey).replace(/%2F/g, '/');

    await s3.copyObject({
        Bucket: BUCKET_NAME,
        CopySource: `${BUCKET_NAME}/${encodedSourceKey}`,
        Key: destinationKey
    }).promise();

    await s3.deleteObject({ Bucket: BUCKET_NAME, Key: sourceKey }).promise();
    logger.success(`S3: Moved ${sourceKey} to ${destinationKey}`);
    return { success: true, s3Key: destinationKey };
}

async function moveFileToFolder(sourceKey, destinationFolder) {
    const destinationKey = `${normalizePrefix(destinationFolder)}${path.basename(sourceKey)}`;
    return moveFileInS3(sourceKey, destinationKey);
}

async function deleteFileFromS3(s3Key) {
    if (isMockMode()) {
        const mockPath = getMockPath(s3Key);
        if (!fs.existsSync(mockPath)) {
            logger.warn(`[MOCK S3] File already missing, cannot delete: ${s3Key}`);
            return { success: true, deleted: false, s3Key };
        }

        fs.rmSync(mockPath, { force: true });
        logger.info(`[MOCK S3] Deleted ${s3Key}`);
        return { success: true, deleted: true, s3Key };
    }

    await s3.deleteObject({ Bucket: BUCKET_NAME, Key: s3Key }).promise();
    logger.success(`S3: Deleted ${s3Key}`);
    return { success: true, deleted: true, s3Key };
}

module.exports = {
    uploadFileToS3,
    uploadBufferToS3,
    listTextFiles,
    downloadFileFromS3,
    moveFileInS3,
    moveFileToFolder,
    deleteFileFromS3
};
