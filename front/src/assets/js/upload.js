import {http, api} from './index';
import store from '@/store';

const smallFileLimit = 2 * 1024 * 1024;
const legacyChunkSize = 10 * 1024 * 1024;

export default class Upload {
    fileURL(filename) {
        const url = new URL(api.service_file, http.location());
        url.searchParams.set('filename', filename);
        return url.href;
    }

    async request(url, options, retry = false) {
        const headers = new Headers(options.headers);
        if (url.origin === http.location().origin) headers.set('x-access-token', store.state.user.token);
        for (let attempt = 0; ; attempt++) {
            let response;
            try {
                response = await fetch(url, {...options, headers, redirect: 'error'});
            } catch (error) {
                if (!retry || attempt >= 2) throw error;
            }
            if (response && (!retry || attempt >= 2 || (response.status < 500 && response.status !== 429))) {
                const result = await response.json().catch(() => ({}));
                if (!response.ok || result.success !== 1) {
                    const message = typeof result.message === 'string' ? result.message : result.code;
                    throw new Error(message || response.statusText || `HTTP ${response.status}`);
                }
                return result.data;
            }
            await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
        }
    }

    async on(file) {
        if (!file) throw new Error('Missing file');
        await http.initConf();
        const baseURL = http.location();
        const mimeType = /\.zip$/i.test(file.name) ? 'application/zip' : file.type || 'application/octet-stream';
        const capabilities = file.size > 0 && file.size <= smallFileLimit &&
            await this.request(new URL('service/driveUploadCapabilities', baseURL), {method: 'GET'}).catch(() => undefined);
        const useSmallUpload = file.size <= smallFileLimit && !capabilities?.worker;
        const result = useSmallUpload
            ? await this.request(new URL(api.service_upload, baseURL), {
                method: 'PUT', headers: {'Content-Type': mimeType}, body: file,
            })
            : await this.uploadLargeFile(file, mimeType, baseURL);

        return {code: 1, filename: result.name, url: this.fileURL(result.name)};
    }

    async uploadLargeFile(file, mimeType, baseURL) {
        const session = await this.request(new URL(api.service_uploadBigFile, baseURL), {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({data: {size: file.size, mimeType, useWorker: true}}),
        });
        const uploadURL = new URL(session.uploadUrl, baseURL);
        const completionURL = session.completeUrl && new URL(session.completeUrl, baseURL);
        const legacyUpload = session.chunkSize === undefined && !completionURL &&
            uploadURL.protocol === 'https:' && uploadURL.pathname === '/msGraph/upload';
        const chunkSize = legacyUpload ? legacyChunkSize : session.chunkSize;
        const validOrigin = completionURL
            ? completionURL.origin === baseURL.origin && uploadURL.protocol === 'https:'
            : legacyUpload || uploadURL.origin === baseURL.origin;
        if (!validOrigin || !Number.isInteger(chunkSize) || chunkSize <= 0)
            throw new Error('Invalid upload session');

        let offset = 0;
        while (offset < file.size) {
            const end = Math.min(offset + chunkSize, file.size);
            const progress = await this.request(uploadURL, {
                method: 'PUT',
                headers: {'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${offset}-${end - 1}/${file.size}`},
                body: file.slice(offset, end),
            }, !legacyUpload);
            if (legacyUpload) {
                offset = end;
                continue;
            }
            if (progress.complete)
                return completionURL ? this.request(completionURL, {method: 'POST'}, true) : progress;
            if (!Number.isInteger(progress.nextOffset) || progress.nextOffset <= offset || progress.nextOffset >= file.size)
                throw new Error('The upload did not advance');
            offset = progress.nextOffset;
        }
        return session;
    }
}
