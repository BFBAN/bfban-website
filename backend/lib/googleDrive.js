import crypto from 'node:crypto';
import got from 'got';

const filesURL = 'https://www.googleapis.com/drive/v3/files';
const uploadsURL = 'https://www.googleapis.com/upload/drive/v3/files';
const folderMimeType = 'application/vnd.google-apps.folder';
const metadataFields = 'id,name,size,mimeType,trashed';

export class DriveError extends Error {
    constructor(status, operation) {
        super(`Google Drive ${operation} failed (HTTP ${status})`);
        this.status = status;
    }
}

export function createGoogleDrive(request = got) {
    let accessToken;
    let expiresAt = 0;
    let refreshing;

    async function send(url, options, operation) {
        try {
            return await request(url, {
                retry: {limit: 0}, followRedirect: false,
                timeout: {request: 45_000}, throwHttpErrors: false, ...options,
            });
        } catch {
            throw new DriveError(502, operation);
        }
    }

    async function refreshToken() {
        const {GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN} = process.env;
        if (!GOOGLE_DRIVE_CLIENT_ID || !GOOGLE_DRIVE_CLIENT_SECRET || !GOOGLE_DRIVE_REFRESH_TOKEN)
            throw new DriveError(503, 'configuration');

        const response = await send('https://oauth2.googleapis.com/token', {
            method: 'POST',
            form: {
                client_id: GOOGLE_DRIVE_CLIENT_ID,
                client_secret: GOOGLE_DRIVE_CLIENT_SECRET,
                refresh_token: GOOGLE_DRIVE_REFRESH_TOKEN,
                grant_type: 'refresh_token',
            },
        }, 'authorization');
        if (response.statusCode !== 200)
            throw new DriveError(response.statusCode, 'authorization');
        const token = JSON.parse(response.body);
        accessToken = token.access_token;
        expiresAt = Date.now() + Number(token.expires_in) * 1000;
        return accessToken;
    }

    async function authorization() {
        if (accessToken && Date.now() < expiresAt - 60_000)
            return `Bearer ${accessToken}`;

        refreshing ??= refreshToken().finally(() => { refreshing = undefined; });
        return `Bearer ${await refreshing}`;
    }

    async function driveRequest(url, {headers, ...options}, operation, statuses = [200, 201]) {
        const response = await send(url, {
            ...options, headers: {authorization: await authorization(), ...headers},
        }, operation);
        if (!statuses.includes(response.statusCode))
            throw new DriveError(response.statusCode, operation);
        return response;
    }

    function requireFolder(folderId) {
        if (!folderId) throw new DriveError(503, 'folder configuration');
        return folderId;
    }

    function fileURL(id) {
        return `${filesURL}/${encodeURIComponent(id)}`;
    }

    async function getFile(id) {
        const response = await driveRequest(fileURL(id), {
            searchParams: {fields: metadataFields, supportsAllDrives: 'true'},
        }, 'metadata');
        const file = JSON.parse(response.body);
        if (file.trashed) throw new DriveError(404, 'metadata');
        return file;
    }

    async function uploadSmall(folderId, name, mimeType, bytes) {
        const boundary = crypto.randomUUID();
        const metadata = JSON.stringify({name, mimeType, parents: [requireFolder(folderId)]});
        const body = Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
                `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
            bytes,
            Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const response = await driveRequest(uploadsURL, {
            method: 'POST', body,
            searchParams: {uploadType: 'multipart', fields: metadataFields, supportsAllDrives: 'true'},
            headers: {'content-type': `multipart/related; boundary=${boundary}`},
        }, 'multipart upload');
        return JSON.parse(response.body);
    }

    async function startUpload(folderId, name, mimeType, size) {
        requireFolder(folderId);
        const generated = await driveRequest(`${filesURL}/generateIds`, {
            searchParams: {count: '1'},
        }, 'file ID generation');
        const [id] = JSON.parse(generated.body).ids;
        const response = await driveRequest(uploadsURL, {
            method: 'POST',
            json: {id, name, mimeType, parents: [folderId]},
            searchParams: {uploadType: 'resumable', fields: metadataFields, supportsAllDrives: 'true'},
            headers: {'x-upload-content-type': mimeType, 'x-upload-content-length': String(size)},
        }, 'resumable upload setup');
        if (!response.headers.location) throw new DriveError(502, 'resumable upload setup');
        return {id, uploadUrl: response.headers.location};
    }

    async function uploadChunk(upload, range, bytes) {
        const url = new URL(upload.uploadUrl);
        if (url.origin !== new URL(uploadsURL).origin || url.pathname !== new URL(uploadsURL).pathname)
            throw new DriveError(502, 'resumable upload URL');

        const chunkOptions = {
            method: 'PUT', body: bytes,
            headers: {'content-type': upload.mimeType, 'content-range': range},
        };
        const statuses = [200, 201, 308, 404, 410];
        let response;
        try {
            response = await driveRequest(url, chunkOptions, 'resumable upload', statuses);
        } catch (error) {
            if (error.status < 500 && ![400, 409, 416].includes(error.status)) throw error;
            response = await driveRequest(url, {
                ...chunkOptions, body: Buffer.alloc(0),
                headers: {'content-range': `bytes */${upload.size}`},
            }, 'resumable upload status', statuses);
            if (response.statusCode === 308 && !response.headers.range && upload.nextOffset > 0)
                throw error;
        }
        if (response.statusCode === 200 || response.statusCode === 201)
            return {file: JSON.parse(response.body)};
        if (response.statusCode === 308) {
            const acknowledged = /^bytes=0-(\d+)$/.exec(response.headers.range || '');
            return {nextOffset: acknowledged ? Number(acknowledged[1]) + 1 : 0};
        }

        // Drive can close the session after accepting the final chunk before BFBAN commits it.
        try {
            return {file: await getFile(upload.fileId)};
        } catch (error) {
            if (error.status !== 404) throw error;
            throw new DriveError(response.statusCode, 'resumable upload');
        }
    }

    async function readMedia(id, range) {
        const headers = {authorization: await authorization(), 'accept-encoding': 'identity'};
        if (range) headers.range = range;
        const stream = request.stream(fileURL(id), {
            searchParams: {alt: 'media', supportsAllDrives: 'true'},
            headers, retry: {limit: 0}, followRedirect: false, decompress: false,
            throwHttpErrors: false, timeout: {response: 45_000},
        });
        return stream;
    }

    async function trashFile(id) {
        await driveRequest(fileURL(id), {
            method: 'PATCH', json: {trashed: true},
            searchParams: {fields: 'id', supportsAllDrives: 'true'},
        }, 'trash');
    }

    async function createFolder(name) {
        const response = await driveRequest(filesURL, {
            method: 'POST', json: {name, mimeType: folderMimeType}, searchParams: {fields: 'id,name'},
        }, 'folder creation');
        return JSON.parse(response.body);
    }

    async function checkFolder(folderId) {
        const response = await driveRequest(fileURL(requireFolder(folderId)), {
            searchParams: {fields: 'id,name,mimeType,trashed,capabilities(canAddChildren)', supportsAllDrives: 'true'},
        }, 'folder status');
        const folder = JSON.parse(response.body);
        if (folder.trashed || folder.mimeType !== folderMimeType || !folder.capabilities?.canAddChildren)
            throw new DriveError(403, 'folder status');
        return {id: folder.id, name: folder.name};
    }

    return {authorization, getFile, uploadSmall, startUpload, uploadChunk, readMedia, trashFile, createFolder, checkFolder};
}

export default createGoogleDrive();
