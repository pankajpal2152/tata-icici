const Client = require('ssh2-sftp-client');
const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
require('dotenv').config();

const MOCK_BANK_ROOT = path.join(__dirname, '../temp/mock-bank');

function normalizeRemoteDir(dirPath) {
    const value = dirPath || '/';
    return value.endsWith('/') ? value : `${value}/`;
}

function ensureDirectory(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
}

function safeRemoteParts(remotePath) {
    return remotePath.replace(/\\/g, '/').split('/').filter(part => part && part !== '..');
}

function getMockBankPath(remotePath) {
    return path.join(MOCK_BANK_ROOT, ...safeRemoteParts(remotePath));
}

function getSftpConfig() {
    const config = {
        host: process.env.SFTP_HOST,
        port: Number(process.env.SFTP_PORT || 22),
        username: process.env.SFTP_USER
    };

    if (process.env.SFTP_PRIVATE_KEY_PATH) {
        config.privateKey = fs.readFileSync(process.env.SFTP_PRIVATE_KEY_PATH);
    } else {
        config.password = process.env.SFTP_PASSWORD;
    }

    return config;
}

function isMockMode() {
    return process.env.USE_REAL_SERVICES !== 'true';
}

async function uploadToBankServer(localFilePath, remoteFileName) {
    if (isMockMode()) {
        const remotePath = `${normalizeRemoteDir(process.env.SFTP_INPUT_DIR || '/Input')}${remoteFileName}`;
        const mockPath = getMockBankPath(remotePath);
        ensureDirectory(path.dirname(mockPath));
        fs.copyFileSync(localFilePath, mockPath);
        logger.info(`[MOCK SFTP] Copied ${remoteFileName} to mock bank input: ${mockPath}`);
        return true;
    }

    const sftp = new Client();
    const remotePath = `${normalizeRemoteDir(process.env.SFTP_INPUT_DIR || '/Input')}${remoteFileName}`;

    try {
        await sftp.connect(getSftpConfig());
        await sftp.put(localFilePath, remotePath);
        logger.success(`SFTP: Uploaded file to Bank Server at ${remotePath}`);
        return true;
    } catch (error) {
        logger.error("SFTP Upload Failed", error);
        throw error;
    } finally {
        await sftp.end();
    }
}

async function downloadFromBankServer(localDestPath) {
    if (isMockMode()) {
        const remoteOutputDir = normalizeRemoteDir(process.env.SFTP_OUTPUT_DIR || '/Output');
        const mockOutputDir = getMockBankPath(remoteOutputDir);
        ensureDirectory(localDestPath);

        if (!fs.existsSync(mockOutputDir)) {
            logger.info(`[MOCK SFTP] No mock bank output folder found at ${mockOutputDir}`);
            return [];
        }

        const files = fs.readdirSync(mockOutputDir)
            .filter(fileName => fileName.endsWith('.txt'))
            .map(fileName => {
                const sourcePath = path.join(mockOutputDir, fileName);
                const stats = fs.statSync(sourcePath);
                return { fileName, sourcePath, modifiedAt: stats.mtime };
            })
            .sort((a, b) => a.modifiedAt - b.modifiedAt || a.fileName.localeCompare(b.fileName));

        logger.info(`[MOCK SFTP] Found ${files.length} response file(s) in mock bank output.`);

        return files.map(file => {
            const localPath = path.join(localDestPath, file.fileName);
            fs.copyFileSync(file.sourcePath, localPath);

            return {
                filePath: localPath,
                fileName: file.fileName,
                remotePath: `${remoteOutputDir}${file.fileName}`,
                modifiedAt: file.modifiedAt
            };
        });
    }

    const sftp = new Client();
    const remoteDir = normalizeRemoteDir(process.env.SFTP_OUTPUT_DIR || '/Output');
    const downloadedFiles = [];

    try {
        await sftp.connect(getSftpConfig());
        const fileList = (await sftp.list(remoteDir))
            .filter(file => file.name.endsWith('.txt'))
            .sort((a, b) => {
                const left = Number(a.modifyTime || a.accessTime || 0);
                const right = Number(b.modifyTime || b.accessTime || 0);
                return left - right || a.name.localeCompare(b.name);
            });

        for (const file of fileList) {
            const remoteFilePath = `${remoteDir}${file.name}`;
            const localFilePath = path.join(localDestPath, file.name);

            await sftp.fastGet(remoteFilePath, localFilePath);
            logger.success(`SFTP: Downloaded ${file.name}`);
            downloadedFiles.push({
                filePath: localFilePath,
                fileName: file.name,
                remotePath: remoteFilePath,
                modifiedAt: file.modifyTime ? new Date(file.modifyTime) : null
            });
        }
        return downloadedFiles;
    } catch (error) {
        logger.error("SFTP Download Failed", error);
        throw error;
    } finally {
        await sftp.end();
    }
}

async function archiveRemoteFile(remoteFilePath) {
    if (!remoteFilePath) return;

    if (isMockMode()) {
        const sourcePath = getMockBankPath(remoteFilePath);
        const archiveDir = normalizeRemoteDir(process.env.SFTP_ARCHIVE_DIR || '/Processed');
        const targetPath = getMockBankPath(`${archiveDir}${path.posix.basename(remoteFilePath)}`);

        if (!fs.existsSync(sourcePath)) {
            logger.warn(`[MOCK SFTP] Remote file already missing, cannot archive: ${remoteFilePath}`);
            return;
        }

        ensureDirectory(path.dirname(targetPath));
        if (fs.existsSync(targetPath)) {
            fs.rmSync(targetPath, { force: true });
        }
        fs.renameSync(sourcePath, targetPath);
        logger.info(`[MOCK SFTP] Archived ${remoteFilePath} to ${targetPath}`);
        return;
    }

    const sftp = new Client();
    const archiveDir = normalizeRemoteDir(process.env.SFTP_ARCHIVE_DIR || '/Processed');
    const targetPath = `${archiveDir}${path.posix.basename(remoteFilePath)}`;

    try {
        await sftp.connect(getSftpConfig());
        const exists = await sftp.exists(archiveDir);
        if (!exists) {
            await sftp.mkdir(archiveDir, true);
        }
        await sftp.rename(remoteFilePath, targetPath);
        logger.success(`SFTP: Archived response file to ${targetPath}`);
    } catch (error) {
        logger.error(`SFTP: Failed to archive ${remoteFilePath}`, error);
        throw error;
    } finally {
        await sftp.end();
    }
}

module.exports = {
    uploadToBankServer,
    downloadFromBankServer,
    archiveRemoteFile
};
