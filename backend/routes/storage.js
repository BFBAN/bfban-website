import crypto from 'node:crypto';
import {once} from 'node:events';
import {pipeline} from 'node:stream/promises';
import express from 'express';
import got from 'got';
import {body, header, param, query, validationResult} from 'express-validator';
import config from '../config.js';
import db from '../mysql.js';
import drive, {DriveError} from '../lib/googleDrive.js';
import {allowsWorkerRequest, driveWorker, workerUploadURL} from '../lib/googleDriveWorker.js';
import {fileSuffixByMIMEType} from '../lib/misc.js';
import {checkQuota, storeFile, withUploadQuota} from '../lib/storage.js';
import {allowPrivileges, forbidPrivileges, verifyJWT} from '../middleware/auth.js';
import {apiBurstLimiter} from '../middleware/rateLimiter.js';

const router = express.Router();
const smallLimit = 2 * 1024 * 1024;
const chunkSize = 8 * 1024 * 1024;
const largeLimit = 2_000_000_000;
const driveChunkAlignment = 256 * 1024;
const filenameQuery = query('filename').isString().isLength({min: 1, max: 64});
const uploadAuth = [verifyJWT, forbidPrivileges(['blacklisted', 'freezed'])];
const readSmallBody = express.raw({type: () => true, limit: smallLimit, inflate: false});
const readChunkBody = express.raw({type: () => true, limit: chunkSize, inflate: false});

function fail(res, status, code, message) {
    return res.status(status).json({error: 1, code, message});
}

function validate(code) {
    return (req, res, next) => {
        const errors = validationResult(req);
        if (!errors.isEmpty()) return fail(res, 400, code, errors.array());
        next();
    };
}

function handle(code, operation) {
    return async (req, res, next) => {
        try {
            await operation(req, res);
        } catch (error) {
            if (res.headersSent) return res.destroy();
            if (!(error instanceof DriveError)) return next(error);
            const status = [404, 409, 410, 416, 429, 503].includes(error.status) ? error.status : 502;
            return fail(res, status, code, error.message);
        }
    };
}

function generatedFilename(suffix) {
    return `${new Date().toISOString().slice(0, 10)}_${crypto.randomUUID()}${suffix}`;
}

function quotaExceeded(res) {
    return fail(res, 400, 'upload.quotaExcced', 'You have used up your storage or daily upload quota.');
}

function checkUploadedFile(file, filename, size, id = file.id) {
    if (!file.id || file.id !== id || file.name !== filename || Number(file.size) !== size)
        throw new DriveError(502, 'upload verification');
}

function fileStatus(id) {
    return drive.getFile(id).catch(error => {
        if (error.status !== 404) throw error;
        return undefined;
    });
}

function legacyFile(id, method = 'GET') {
    const url = config.services.msGraphAPI?.url;
    if (!url) return {statusCode: 503, body: {message: 'OneDrive is unavailable for historical files.'}};
    return got(`${url}/file`, {method, searchParams: {id}, throwHttpErrors: false, responseType: 'json'});
}

/** @swagger
 * /api/service/myStorageQuota:
 *   get:
 *     tags: [services]
 *     summary: Get my storage quota
 *     responses:
 *       200:
 *         description: quota.ok
 */
router.get('/myStorageQuota', apiBurstLimiter, verifyJWT, handle('quota.error', async (req, res) => {
    const data = await withUploadQuota(req.user, (_trx, quota) => quota);
    res.json({success: 1, code: 'quota.ok', data});
}));

/** @swagger
 * /api/service/myFiles:
 *   get:
 *     tags: [services]
 *     summary: List my files
 *     responses:
 *       200:
 *         description: myFiles.ok
 */
router.get('/myFiles', apiBurstLimiter, verifyJWT, [
    query('limit').optional().isInt({min: 0, max: 200}).toInt(),
    query('skip').optional().isInt({min: 0}).toInt(),
    query('order').optional().isIn(['asc', 'desc']),
], validate('myFiles.bad'), handle('myFiles.error', async (req, res) => {
    const {limit = 50, skip = 0, order = 'desc'} = req.query;
    const files = db('storage_items').where({byUserId: req.user.id});
    const [count, data] = await Promise.all([
        files.clone().count({num: '*'}).first(),
        files.select('id', 'filename', 'size', 'createTime').orderBy('createTime', order)
            .orderBy('id', order).offset(skip).limit(limit),
    ]);
    res.json({success: 1, code: 'myFiles.ok', data, total: Number(count.num)});
}));

/** @swagger
 * /api/service/files:
 *   post:
 *     tags: [services]
 *     summary: List files for storage administrators
 *     responses:
 *       200:
 *         description: files.ok
 */
router.post('/files', apiBurstLimiter, verifyJWT, allowPrivileges(['root', 'dev']), [
    body('data').optional().isObject(),
    body('data.userId').optional().isInt({min: 0}).toInt(),
    body('data.createTimeFrom').optional().isInt({min: 0}).toInt(),
    body('data.createTimeTo').optional().isInt({min: 0}).toInt(),
    body('order').optional().isIn(['desc', 'asc']),
    body('limit').optional().isInt({min: 0, max: 100}).toInt(),
    body('skip').optional().isInt({min: 0}).toInt(),
], validate('files.bad'), handle('files.error', async (req, res) => {
    const {limit = 20, skip = 0, order = 'desc', data: filters = {}} = req.body;
    const {userId, createTimeFrom = 0, createTimeTo = Date.now()} = filters;
    const files = db('storage_items').whereBetween('createTime', [new Date(createTimeFrom), new Date(createTimeTo)]);
    if (userId !== undefined) files.where({byUserId: userId});
    const [count, data] = await Promise.all([
        files.clone().count({num: '*'}).first(),
        files.select('*').orderBy('createTime', order).orderBy('id', order).offset(skip).limit(limit),
    ]);
    res.json({success: 1, code: 'files.ok', data, total: Number(count.num)});
}));

/** @swagger
 * /api/service/file:
 *   get:
 *     tags: [services]
 *     summary: Read a file or its metadata when explain is supplied
 *     responses:
 *       200:
 *         description: File content or metadata
 *       206:
 *         description: Partial file content
 *   delete:
 *     tags: [services]
 *     summary: Delete a file as a storage administrator
 *     responses:
 *       200:
 *         description: deleteFile.ok
 */
router.get('/file', apiBurstLimiter, filenameQuery, validate('file.bad'), handle('file.error', async (req, res) => {
    const fileItem = await db('storage_items').where({filename: req.query.filename}).first();
    if (!fileItem) return fail(res, 404, 'file.notFound');

    if (fileItem.provider === 'onedrive') {
        const legacy = await legacyFile(fileItem.fileId);
        if (legacy.statusCode !== 200)
            return fail(res, legacy.statusCode, legacy.statusCode === 404 ? 'file.notFound' : 'file.error', legacy.body?.message);
        if (req.query.explain === undefined) return res.redirect(legacy.body.data.downloadURL);
        const {downloadURL, size, mimeType} = legacy.body.data;
        return res.json({success: 1, code: 'file.ok', data: {downloadURL, size, mimeType, filename: fileItem.filename}});
    }

    const worker = driveWorker();
    if (worker && req.query.explain === undefined) {
        const url = new URL('/file', worker.origin);
        url.searchParams.set('filename', fileItem.filename);
        res.set({'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'});
        return res.redirect(307, url.href);
    }

    const file = await fileStatus(fileItem.fileId);
    if (!file) return fail(res, 404, 'file.notFound');
    const mimeType = fileSuffixByMIMEType(file.mimeType) ? file.mimeType : 'application/octet-stream';
    if (req.query.explain !== undefined) {
        const downloadURL = `${req.baseUrl}/file?${new URLSearchParams({filename: fileItem.filename})}`;
        return res.json({success: 1, code: 'file.ok', data: {
            downloadURL, size: Number(file.size), mimeType, filename: fileItem.filename,
        }});
    }

    if (req.method === 'HEAD') {
        res.set({'Content-Type': mimeType, 'Accept-Ranges': 'bytes', 'Content-Length': file.size});
        return res.end();
    }

    const range = req.get('Range');
    const stream = await drive.readMedia(fileItem.fileId, range);
    if (res.destroyed) return stream.destroy();
    const stopStream = () => stream.destroy();
    res.once('close', stopStream);
    try {
        const [remote] = await once(stream, 'response');
        if (remote.statusCode === 416) {
            res.set('Content-Range', remote.headers['content-range'] || `bytes */${file.size}`);
            return fail(res, 416, 'file.badRange');
        }
        if (remote.statusCode === 404) return fail(res, 404, 'file.notFound');
        if (![200, 206].includes(remote.statusCode)) throw new DriveError(remote.statusCode, 'download');

        res.status(remote.statusCode).set({'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff'});
        if (!mimeType.startsWith('image/') && !mimeType.startsWith('video/')) res.attachment(fileItem.filename);
        res.set('Content-Type', mimeType);
        for (const name of ['content-length', 'content-range']) {
            if (remote.headers[name] !== undefined) res.set(name, remote.headers[name]);
        }
        await pipeline(stream, res);
    } catch (error) {
        if (error instanceof DriveError) throw error;
        if (!res.destroyed) throw new DriveError(502, 'download');
    } finally {
        res.off('close', stopStream);
        stream.destroy();
    }
}));

router.get('/driveWorkerFile', filenameQuery, validate('file.bad'), handle('file.error', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!allowsWorkerRequest(driveWorker(), req.get('Authorization')))
        return fail(res, 404, 'file.notFound');

    const item = await db('storage_items').where({filename: req.query.filename, provider: 'googleDrive'}).first();
    const file = item && await fileStatus(item.fileId);
    if (!file) return fail(res, 404, 'file.notFound');

    res.json({
        id: file.id, size: Number(file.size), authorization: await drive.authorization(),
        mimeType: fileSuffixByMIMEType(file.mimeType) ? file.mimeType : 'application/octet-stream',
    });
}));

router.get('/driveUploadCapabilities', handle('upload.error', async (_req, res) => {
    res.set('Cache-Control', 'no-store').json({success: 1, code: 'upload.capabilities', data: {worker: !!driveWorker()}});
}));

router.delete('/file', apiBurstLimiter, verifyJWT, allowPrivileges(['root', 'dev', 'super']),
    body('filename').isString().isLength({min: 1, max: 64}), validate('deleteFile.bad'),
    handle('deleteFile.error', async (req, res) => {
        const file = await db('storage_items').where({filename: req.body.filename}).first();
        if (!file) return fail(res, 404, 'deleteFile.notFound');

        const deleted = await db.transaction(async trx => {
            const quota = await trx('storage_quotas').where({userId: file.byUserId}).forUpdate().first();
            const item = await trx('storage_items').where({id: file.id}).forUpdate().first();
            if (!item) return true;

            if (item.provider === 'onedrive') {
                const legacy = await legacyFile(item.fileId, 'DELETE');
                if (![200, 404].includes(legacy.statusCode)) return legacy;
            } else {
                await drive.trashFile(item.fileId).catch(error => {
                    if (error.status !== 404) throw error;
                });
            }

            await trx('storage_items').where({id: item.id}).del();
            if (quota) await trx('storage_quotas').where({userId: file.byUserId})
                .update({usedStorageQuota: Math.max(0, Number(quota.usedStorageQuota) - item.size)});
            return true;
        });
        if (deleted !== true) return fail(res, deleted.statusCode, 'deleteFile.error', deleted.body?.message);
        res.json({success: 1, code: 'deleteFile.ok'});
    }));

/** @swagger
 * /api/service/upload:
 *   put:
 *     tags: [services]
 *     summary: Upload a file up to 2 MiB
 *     responses:
 *       201:
 *         description: upload.success
 */
router.put('/upload', apiBurstLimiter, uploadAuth, [
    header('Content-Length').isInt({min: 0, max: smallLimit}),
    header('Content-Type').isMimeType(),
], validate('upload.bad'), readSmallBody, handle('upload.error', async (req, res) => {
    const mimeType = req.get('Content-Type');
    const contentLength = req.get('Content-Length');
    if (typeof mimeType !== 'string' || typeof contentLength !== 'string') return fail(res, 400, 'upload.bad');
    const suffix = fileSuffixByMIMEType(mimeType);
    if (!suffix) return fail(res, 415, 'upload.unsupport', 'Unsupported media type');
    const size = Number(contentLength);
    if (!Buffer.isBuffer(req.body) || Buffer.byteLength(req.body) !== size) return fail(res, 400, 'upload.bad');

    const name = generatedFilename(suffix);
    let uploadedId;
    let saved;
    try {
        saved = await withUploadQuota(req.user, async (trx, quota) => {
            if (!await checkQuota(trx, quota, size)) return false;
            const file = await drive.uploadSmall(config.googleDrive?.folderId, name, mimeType, req.body);
            uploadedId = file.id;
            checkUploadedFile(file, name, size);
            await storeFile(trx, quota, name, size, file.id);
            return true;
        });
    } catch (error) {
        if (uploadedId) {
            // Check the record before trashing in case the transaction committed despite a lost connection.
            await db('storage_items').where({filename: name, fileId: uploadedId}).first()
                .then(item => item || drive.trashFile(uploadedId)).catch(() => {});
        }
        throw error;
    }
    if (!saved) return quotaExceeded(res);
    res.status(201).json({success: 1, code: 'upload.success', data: {name, size}});
}));

/** @swagger
 * /api/service/uploadBigFile:
 *   post:
 *     tags: [services]
 *     summary: Start a resumable upload
 *     responses:
 *       201:
 *         description: Upload URL and chunk size
 */
router.post('/uploadBigFile', apiBurstLimiter, uploadAuth, [
    body('data.size').isInt({min: 1, max: largeLimit}).toInt(),
    body('data.mimeType').isMimeType(),
    body('data.useWorker').optional().isBoolean({strict: true}),
], validate('upload.bad'), handle('uploadBigFile.error', async (req, res) => {
    const {size, mimeType, useWorker} = req.body.data;
    const suffix = fileSuffixByMIMEType(mimeType);
    if (!suffix) return fail(res, 415, 'upload.unsupport', 'Unsupported media type');

    const name = generatedFilename(suffix);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const worker = useWorker && driveWorker();
    const session = await withUploadQuota(req.user, async (trx, quota) => {
        await trx('storage_uploads').where({byUserId: req.user.id}).where('expiresAt', '<=', new Date()).del();
        if (!await checkQuota(trx, quota, size)) return undefined;
        const {id, uploadUrl} = await drive.startUpload(config.googleDrive?.folderId, name, mimeType, size);
        await trx('storage_uploads').insert({
            filename: name, byUserId: req.user.id, size, mimeType, fileId: id, uploadUrl, expiresAt,
        });
        return uploadUrl;
    });
    if (!session) return quotaExceeded(res);

    const backendPath = `${req.baseUrl}/uploadBigFile/${name}`;
    const data = {name, size, chunkSize, expiredAt: expiresAt, uploadUrl: backendPath};
    if (worker) {
        data.uploadUrl = workerUploadURL(worker, {url: session, size, mimeType, expiresAt: expiresAt.getTime()});
        data.completeUrl = `${backendPath}/complete`;
    }
    res.set('Cache-Control', 'no-store').status(201).json({success: 1, code: 'upload.success', data});
}));

router.post('/uploadBigFile/:filename/complete', apiBurstLimiter, uploadAuth,
    param('filename').isLength({min: 1, max: 64}), validate('upload.bad'),
    handle('uploadBigFile.error', async (req, res) => {
        const key = {filename: req.params.filename, byUserId: req.user.id};
        const result = await withUploadQuota(req.user, async (trx, quota) => {
            const upload = await trx('storage_uploads').where(key).first();
            if (!upload) {
                const file = await trx('storage_items').where({...key, provider: 'googleDrive'}).first();
                return file ? {name: file.filename, size: file.size} : {status: 404};
            }
            if (upload.expiresAt <= new Date()) return {status: 410};

            const file = await fileStatus(upload.fileId);
            if (!file) return {status: 409};
            checkUploadedFile(file, upload.filename, upload.size, upload.fileId);
            await storeFile(trx, quota, upload.filename, upload.size, upload.fileId);
            await trx('storage_uploads').where(key).del();
            return {name: upload.filename, size: upload.size};
        });
        if (result.status) return fail(res, result.status, 'upload.invalidSession');
        res.json({success: 1, code: 'upload.success', data: {...result, complete: true}});
    }));

router.put('/uploadBigFile/:filename', apiBurstLimiter, uploadAuth, [
    param('filename').isLength({min: 1, max: 64}),
    header('Content-Length').isInt({min: 1, max: chunkSize}),
    header('Content-Range').matches(/^bytes \d{1,10}-\d{1,10}\/\d{1,10}$/),
], validate('upload.bad'), readChunkBody, handle('uploadBigFile.error', async (req, res) => {
    const range = req.get('Content-Range');
    if (typeof range !== 'string') return fail(res, 400, 'upload.badRange');
    const [start, end, total] = range.match(/\d+/g).map(Number);
    const length = end - start + 1;
    if (start > end || end >= total || !Buffer.isBuffer(req.body) || Buffer.byteLength(req.body) !== length ||
        (end + 1 !== total && length % driveChunkAlignment !== 0))
        return fail(res, 400, 'upload.badRange');

    const key = {filename: req.params.filename, byUserId: req.user.id};
    const progress = await withUploadQuota(req.user, async (trx, quota) => {
        const upload = await trx('storage_uploads').where(key).first();
        if (!upload) {
            const complete = await trx('storage_items').where({...key, provider: 'googleDrive', size: total}).first();
            return complete ? {name: complete.filename, size: complete.size, complete: true} : {status: 404};
        }
        if (upload.expiresAt <= new Date()) {
            await trx('storage_uploads').where(key).del();
            return {status: 410};
        }
        if (total !== upload.size || start > upload.nextOffset) return {status: 409};
        if (start < upload.nextOffset) return {nextOffset: upload.nextOffset};

        const result = await drive.uploadChunk(upload, range, req.body).catch(error => {
            if (error.status !== 404 && error.status !== 410) throw error;
            return undefined;
        });
        if (!result) {
            await trx('storage_uploads').where(key).del();
            return {status: 410};
        }
        if (result.file) {
            checkUploadedFile(result.file, upload.filename, upload.size, upload.fileId);
            await storeFile(trx, quota, upload.filename, upload.size, upload.fileId);
            await trx('storage_uploads').where(key).del();
            return {name: upload.filename, size: upload.size, complete: true};
        }

        if (result.nextOffset <= upload.nextOffset || result.nextOffset >= total)
            throw new DriveError(502, 'upload progress');
        await trx('storage_uploads').where(key).update({nextOffset: result.nextOffset});
        return {nextOffset: result.nextOffset};
    });
    if (progress.status) return fail(res, progress.status, 'upload.invalidSession');
    res.json({success: 1, code: 'upload.success', data: progress});
}));

router.use((error, req, res, next) => {
    if (error.status === 413 || error.status === 415) return fail(res, error.status, 'upload.bad');
    next(error);
});

export default router;
