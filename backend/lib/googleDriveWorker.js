import crypto from 'node:crypto';
import config from '../config.js';
import {DriveError} from './googleDrive.js';

export function driveWorker() {
    const origin = config.googleDrive?.workerOrigin || process.env.GOOGLE_DRIVE_WORKER_ORIGIN;
    if (!origin) return undefined;
    const value = process.env.DRIVE_WORKER_KEY || '';
    const key = Buffer.from(value, 'base64url');
    const url = new URL(origin);
    if (key.length !== 32 || key.toString('base64url') !== value || url.protocol !== 'https:' || url.origin !== origin)
        throw new DriveError(503, 'Worker configuration');

    return {origin, key};
}

export function allowsWorkerRequest(worker, authorization = '') {
    if (!worker || !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization)) return false;
    return crypto.timingSafeEqual(worker.key, Buffer.from(authorization.slice(7), 'base64url'));
}

export function workerUploadURL(worker, upload) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', worker.key, iv);
    const bytes = Buffer.concat([cipher.update(JSON.stringify(upload), 'utf8'), cipher.final()]);
    const ticket = Buffer.concat([iv, bytes, cipher.getAuthTag()]).toString('base64url');
    const url = new URL('/upload', worker.origin);
    url.searchParams.set('ticket', ticket);
    return url.href;
}
