const driveFiles = 'https://www.googleapis.com/drive/v3/files';
const resumableEndpoint = 'https://www.googleapis.com/upload/drive/v3/files';
const maxChunkSize = 8 * 1024 * 1024;
const chunkAlignment = 256 * 1024;
const responseHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, Content-Disposition',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
};

function error(status, code) {
    return Response.json({error: 1, code}, {status, headers: responseHeaders});
}

function uploadProgress(data) {
    return Response.json({success: 1, code: 'upload.success', data}, {headers: responseHeaders});
}

function decode(value) {
    return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

async function readTicket(ticket, secret) {
    if (!/^[A-Za-z0-9_-]{39,4096}$/.test(ticket || '') || !/^[A-Za-z0-9_-]{43}$/.test(secret || '')) return undefined;
    try {
        const bytes = decode(ticket);
        const key = await crypto.subtle.importKey('raw', decode(secret), 'AES-GCM', false, ['decrypt']);
        const text = await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.subarray(0, 12)}, key, bytes.subarray(12));
        const upload = JSON.parse(new TextDecoder().decode(text));
        const url = new URL(upload.url);
        if (`${url.origin}${url.pathname}` !== resumableEndpoint || !url.searchParams.get('upload_id') ||
            !Number.isSafeInteger(upload.size) || !Number.isSafeInteger(upload.expiresAt) ||
            !/^(?:image|video|application)\/[a-z0-9.+-]+$/i.test(upload.mimeType || '')) return undefined;
        return upload;
    } catch {
        return undefined;
    }
}

async function forwardChunk(request, upload, length, ctx) {
    const stream = new FixedLengthStream(length);
    ctx.waitUntil(request.body.pipeTo(stream.writable).catch(() => {}));
    const outgoing = {
        method: 'PUT', redirect: 'manual',
        headers: {'Content-Type': upload.mimeType, 'Content-Range': request.headers.get('Content-Range')},
        body: stream.readable,
    };
    let upstream = await fetch(upload.url, outgoing).catch(() => undefined);
    if (!upstream || [400, 409, 416].includes(upstream.status) || upstream.status >= 500) {
        await upstream?.body?.cancel();
        upstream = await fetch(upload.url, {
            method: 'PUT', redirect: 'manual', headers: {'Content-Range': `bytes */${upload.size}`}, body: '',
        });
    }
    return upstream;
}

async function uploadFile(request, url, env, ctx) {
    const upload = await readTicket(url.searchParams.get('ticket'), env.DRIVE_WORKER_KEY);
    if (!upload) return error(403, 'upload.invalidSession');
    if (upload.expiresAt <= Date.now()) return error(410, 'upload.invalidSession');

    const range = /^bytes (\d{1,10})-(\d{1,10})\/(\d{1,10})$/.exec(request.headers.get('Content-Range') || '');
    if (!range || !request.body) return error(400, 'upload.badRange');
    const [start, end, size] = range.slice(1).map(Number);
    const length = end - start + 1;
    if (size !== upload.size || length <= 0 || length > maxChunkSize || end >= size ||
        (end + 1 !== size && length % chunkAlignment !== 0)) return error(400, 'upload.badRange');

    const upstream = await forwardChunk(request, upload, length, ctx);
    const status = upstream.status;
    const acknowledged = /^bytes=0-(\d+)$/.exec(upstream.headers.get('Range') || '');
    await upstream.body?.cancel();
    // The last PUT can time out after Drive persists it. BFBAN verifies the stored file ID separately.
    if (status === 200 || status === 201 || (end + 1 === size && [404, 410].includes(status)))
        return uploadProgress({complete: true});
    if (status === 308 && acknowledged) {
        const nextOffset = Number(acknowledged[1]) + 1;
        if (nextOffset > start && nextOffset < size) return uploadProgress({nextOffset});
    }
    if (status === 404 || status === 410) return error(410, 'upload.invalidSession');
    if (status === 429) return error(429, 'upload.rateLimited');
    return error(502, 'upload.workerError');
}

async function downloadFile(request, url, env) {
    const filename = url.searchParams.get('filename');
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(filename || '')) return error(404, 'file.notFound');
    const api = new URL('/api/service/driveWorkerFile', env.BFBAN_API_ORIGIN);
    api.searchParams.set('filename', filename);
    const lookup = await fetch(api, {
        redirect: 'manual', headers: {Authorization: `Bearer ${env.DRIVE_WORKER_KEY}`, 'Cache-Control': 'no-store'},
    });
    if (!lookup.ok) {
        await lookup.body?.cancel();
        return error(lookup.status === 404 ? 404 : 502, lookup.status === 404 ? 'file.notFound' : 'file.workerError');
    }
    const {id, mimeType, size, authorization} = await lookup.json();
    const headers = new Headers(responseHeaders);
    headers.set('Content-Type', mimeType);
    headers.set('Accept-Ranges', 'bytes');
    if (!/^(image|video)\//.test(mimeType)) headers.set('Content-Disposition', `attachment; filename="${filename}"`);
    if (request.method === 'HEAD') {
        headers.set('Content-Length', String(size));
        return new Response(null, {headers});
    }

    const upstreamURL = new URL(`${driveFiles}/${encodeURIComponent(id)}`);
    upstreamURL.search = new URLSearchParams({alt: 'media', supportsAllDrives: 'true'});
    const downloadHeaders = new Headers({Authorization: authorization, 'Accept-Encoding': 'identity'});
    const range = request.headers.get('Range');
    if (range) {
        if (!/^bytes=(?:[0-9]+-[0-9]*|-[0-9]+)$/.test(range)) {
            headers.set('Content-Range', `bytes */${size}`);
            return new Response(null, {status: 416, headers});
        }
        downloadHeaders.set('Range', range);
    }
    const upstream = await fetch(upstreamURL, {redirect: 'manual', headers: downloadHeaders});
    if (upstream.status === 416) {
        headers.set('Content-Range', upstream.headers.get('Content-Range') || `bytes */${size}`);
        await upstream.body?.cancel();
        return new Response(null, {status: 416, headers});
    }
    if (!upstream.ok) {
        await upstream.body?.cancel();
        return error(upstream.status === 404 ? 404 : 502, upstream.status === 404 ? 'file.notFound' : 'file.workerError');
    }
    for (const name of ['Content-Length', 'Content-Range', 'Content-Encoding']) {
        const value = upstream.headers.get(name);
        if (value !== null) headers.set(name, value);
    }
    return new Response(upstream.body, {status: upstream.status, headers});
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (request.method === 'GET' && url.pathname === '/health') return new Response('ok', {headers: responseHeaders});
        if (!['/upload', '/file'].includes(url.pathname)) return error(404, 'request.404');
        if (request.method === 'OPTIONS') return new Response(null, {status: 204, headers: {
            ...responseHeaders,
            'Access-Control-Allow-Methods': url.pathname === '/upload' ? 'PUT, OPTIONS' : 'GET, HEAD, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Content-Range, Range',
            'Access-Control-Max-Age': '600',
        }});
        try {
            if (url.pathname === '/upload' && request.method === 'PUT') return await uploadFile(request, url, env, ctx);
            if (url.pathname === '/file' && ['GET', 'HEAD'].includes(request.method)) return await downloadFile(request, url, env);
            return error(405, 'request.405');
        } catch {
            console.error(JSON.stringify({event: 'drive_request_failed', path: url.pathname}));
            return error(502, 'drive.workerError');
        }
    },
};
