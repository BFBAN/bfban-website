"use strict";
import crypto from "crypto";
import { pipeline as _pipeline, Readable, Stream } from "stream";
import { promisify } from "util";
import config from "../config.js";
const crypt_algo = 'aes256';

/** @param {Error} err */
function generateErrorHelper(err, time=new Date()) {
switch(config.errorHelperVerbose) {
    case true:
        return JSON.stringify({ time: new Date(time).toString(), message: err.message, stack: err.stack }, undefined, 2);
    default: {
        const msg = Buffer.from(`${time.toUTCString()} ${err.message.slice(0,32)}`);
        for(let i=0; i<msg.length; ++i)
            msg.writeUInt8(msg[i]^((69+i)%0xFF), i);
        return msg.toString('base64');
    }
    }
}

/** @param {Buffer|String} content @param {Buffer|String} key */
function encrypt(content, key) {
    key = Buffer.concat([Buffer.from(key), Buffer.alloc(32, 0)]).slice(0,32); // aes256 requires 32bytes long key
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(crypt_algo, key, iv);
    const crypted = cipher.update(Buffer.from(content));
    return Buffer.concat([iv, crypted, cipher.final()]);
}

/** @param {Buffer|String} content @param {Buffer|String} key */
function decrypt(content, key) {
    try {
        content = Buffer.from(content);
        key = Buffer.concat([Buffer.from(key), Buffer.alloc(32, 0)]).slice(0,32);
        const decipher = crypto.createDecipheriv(crypt_algo, key, content.slice(0,16));
        const decrypted = decipher.update(content.slice(16));
        return Buffer.concat([decrypted, decipher.final()]);
    } catch(err) { // bad content
        return Buffer.alloc(0);
    }
}

function generateRandomString(length=0, fromChars='0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    let str = '';
    for(let i=0; i<length; i++)
        str += fromChars[crypto.randomInt(fromChars.length)];
    return str;
}

function validateFileName(filename='') {
    const illegalRe = /[/?<>\\:*|"]/g;
    // eslint-disable-next-line no-control-regex
    const controlRe = /[\x00-\x1f\x80-\x9f]/g;
    const reservedRe = /^\.+$/;
    const windowsReservedRe = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
    const windowsTrailingRe = /[. ]+$/;
    return !( illegalRe.test(filename) 
    || controlRe.test(filename) || reservedRe.test(filename) 
    || windowsTrailingRe.test(filename) || windowsReservedRe.test(filename) );
}

function validatePath(path='') {
    const santinized = '/'+path.split('/').filter(i=>i&&validateFileName(i)).join('/');
    return santinized == path;
}

function fileSuffixByMIMEType(mimeType) {
    switch(mimeType) {
    case 'image/gif':
        return '.gif';
    case 'image/jpeg':
        return '.jpg';
    case 'image/png':
        return '.png';
    case 'image/webp':
        return '.webp';
    case 'video/webm':
        return '.webm';
    case 'video/ogg':
        return '.ogg';
    case 'video/mp4':
        return '.mp4';
    case 'application/x-zip-compressed':
        return '.zip';
    case 'application/zip':
        return '.zip';
    default:
        return '';
    }
}

function redactAppealAttachment(content) {
    try {
        const appeal = JSON.parse(content);
        if (appeal?.appealType === 'moss' && appeal.extendedLinks?.mossDownloadUrl !== undefined) {
            delete appeal.extendedLinks.mossDownloadUrl;
            return JSON.stringify(appeal);
        }
    } catch {
        // Older appeals can contain plain text.
    }
    return content;
}

/** @param {import("stream").Readable} stream */
function readStreamTillEnd(stream) {
    let content = Buffer.alloc(0);
    return new Promise((res, rej)=> {
        stream.on('data', chunk=>Buffer.concat([content, chunk? chunk:Buffer.alloc(0)]));
        stream.on('end', chunk=>res(Buffer.concat([content, chunk? chunk:Buffer.alloc(0)])) );
        stream.on('error', err=>rej(err));
    });
}

const pipeline = promisify(_pipeline);

export {
    generateErrorHelper,
    encrypt,
    decrypt,
    generateRandomString,
    validateFileName,
    validatePath,
    fileSuffixByMIMEType,
    redactAppealAttachment,
    readStreamTillEnd,
    pipeline,
};
