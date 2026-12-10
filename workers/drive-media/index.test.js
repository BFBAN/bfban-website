import assert from 'node:assert/strict';
import {createCipheriv, randomBytes} from 'node:crypto';
import test from 'node:test';
import worker from './index.js';

const key = randomBytes(32);
const env = {DRIVE_WORKER_KEY: key.toString('base64url'), BFBAN_API_ORIGIN: 'https://api.example.test'};
const workerURL = 'https://media.example.test';
const driveUpload = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fixture';
const mimeType = 'image/png';
const release = {size: 3, mimeType, expiresAt: Date.now() + 60_000, url: driveUpload};

globalThis.FixedLengthStream = class extends TransformStream {
    constructor() {
        super();
    }
};

function ticket(options = release) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    return Buffer.concat([iv, cipher.update(JSON.stringify(options)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function upload(t, {capability = ticket(), contentRange = 'bytes 0-2/3'} = {}) {
    const pipeWork = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, driveUpload);
        assert.equal(options.redirect, 'manual');
        assert.equal(options.headers['Content-Range'], contentRange);
        const input = Buffer.from(await new Response(options.body).arrayBuffer());
        assert.deepEqual([...input], [1, 2, 3]);
        return new Response('{}', {status: 201});
    });
    const request = new Request(`${workerURL}/upload?ticket=${capability}`, {
        method: 'PUT', body: new Uint8Array([1, 2, 3]), headers: {'Content-Range': contentRange},
    });
    return {request, ctx: {waitUntil: task => pipeWork.push(task)}, pipeWork};
}

test('valid encrypted upload capability streams bytes and requires BFBAN finalization', async t => {
    const {request, ctx, pipeWork} = upload(t);
    const response = await worker.fetch(request, env, ctx);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {success: 1, code: 'upload.success', data: {complete: true}});
    await Promise.all(pipeWork);
});

test('rejects a modified, expired, or misdirected upload capability', async t => {
    const capabilities = [
        [ticket().replace(/^../, '!!'), 403],
        [ticket({...release, expiresAt: Date.now() - 1}), 410],
        [ticket({...release, url: 'https://other.example.test/upload?upload_id=fixture'}), 403],
    ];
    const fixtureFetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Invalid capability contacted an upstream'));
    for (const [capability, expected] of capabilities) {
        const req = new Request(`${workerURL}/upload?ticket=${capability}`, {
            method: 'PUT', body: new Uint8Array([1, 2, 3]), headers: {'Content-Range': 'bytes 0-2/3'},
        });
        assert.equal((await worker.fetch(req, env, {})).status, expected);
    }
    assert.equal(fixtureFetch.mock.callCount(), 0);
});

test('recovers the last chunk when Drive completed but the upload session closed', async t => {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        calls += 1;
        assert.equal(url, driveUpload);
        if (calls === 1) {
            await new Response(options.body).arrayBuffer();
            return new Response(null, {status: 503});
        }
        assert.equal(options.headers['Content-Range'], 'bytes */3');
        return new Response(null, {status: 404});
    });
    const req = new Request(`${workerURL}/upload?ticket=${ticket()}`, {
        method: 'PUT', body: new Uint8Array([1, 2, 3]), headers: {'Content-Range': 'bytes 0-2/3'},
    });
    const response = await worker.fetch(req, env, {waitUntil: () => {}});
    assert.equal((await response.json()).data.complete, true);
    assert.equal(calls, 2);
});

test('streams Range downloads with no Google redirect or exposed authorization', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(options.redirect, 'manual');
        if (url.hostname === 'api.example.test') {
            assert.equal(url.pathname, '/api/service/driveWorkerFile');
            assert.equal(options.headers.Authorization, `Bearer ${env.DRIVE_WORKER_KEY}`);
            return Response.json({id: 'google-id', mimeType: 'video/mp4', size: 3, authorization: 'Bearer fixture'});
        }
        assert.equal(url.hostname, 'www.googleapis.com');
        assert.equal(url.searchParams.get('alt'), 'media');
        assert.equal(options.headers.get('Range'), 'bytes=1-2');
        assert.equal(options.headers.get('Authorization'), 'Bearer fixture');
        return new Response(new Uint8Array([2, 3]), {status: 206, headers: {'Content-Range': 'bytes 1-2/3'}});
    });
    const req = new Request(`${workerURL}/file?filename=fixture.mp4`, {headers: {Range: 'bytes=1-2'}});
    const response = await worker.fetch(req, env, {});
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Range'), 'bytes 1-2/3');
    assert.equal(response.headers.get('Location'), null);
    assert.equal(response.headers.get('Authorization'), null);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [2, 3]);
    assert.equal(fetch.mock.callCount(), 2);
});

test('deleted files stop at the BFBAN lookup and preflight exposes only media methods', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async url => {
        assert.equal(url.hostname, 'api.example.test');
        return new Response(null, {status: 404});
    });
    const deleted = await worker.fetch(new Request(`${workerURL}/file?filename=gone.png`), env, {});
    assert.equal(deleted.status, 404);
    const cors = await worker.fetch(new Request(`${workerURL}/upload`, {method: 'OPTIONS'}), env, {});
    assert.equal(cors.status, 204);
    assert.equal(cors.headers.get('Access-Control-Allow-Methods'), 'PUT, OPTIONS');
    assert.equal(cors.headers.get('Access-Control-Allow-Headers'), 'Content-Type, Content-Range, Range');
    assert.equal(fetch.mock.callCount(), 1);
});
