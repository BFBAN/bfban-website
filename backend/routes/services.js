"use strict";
import got from "got";
import express from "express";
import {body as checkbody, query as checkquery, query, validationResult} from "express-validator";
import db from "../mysql.js";
import config from "../config.js";

import AgentKeepAlive from "agentkeepalive"
import {allowPrivileges, forbidPrivileges, verifyJWT} from "../middleware/auth.js";
import {userHasRoles, verifyJWTToken} from "../lib/auth.js";
import jwt from "jsonwebtoken";
import {sendUserAuthVerify} from "../lib/mail.js";

import storageRouter from "./storage.js";

const router = express.Router();
router.use(storageRouter);
const proxy = {
        https: new AgentKeepAlive.HttpsAgent({host: 'proxy.bfban.com'})
    },
    agentConfiguration = {
        throwHttpErrors: false,
        agent: proxy,
        decompress: false,
        headers: {
            'accept-encoding': 'gzip, deflate',
            'User-Agent': `${config.mail.domain.origin}}`,
        }
    }

/*
router.get('/feedbacks', [
    checkquery('skip').optional().isInt({min:0}),
    checkquery('limit').optional().isInt({min:0, max:100}),
],  /** @type {(req:express.Request, res:express.Response, next:express.NextFunction)} */ /*
async (req, res, next)=> {
    try {
        const validateErr = validationResult(req);
        if(!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'feedback.bad', message: validateErr.array()});

        const skip = req.query.skip? req.query.skip-0 : 0;
        const limit = req.query.limit? req.query.limit-0 : 20;
        const result = await db('messages').join('users', 'messages.byUserId', 'users.id')
        .select('messages.id', 'messages.byUserId', 'content', 'createTime', 'users.username')
        .where('messages.type', 'feedback').orderBy('messages.createTime', 'desc')
        .offset(skip).limit(limit);
        const total = await db('messages').count({num: 'id'}).where('type', 'feedback').first().then(r=>r.num);
        return res.status(200).json({success: 1, code: 'feedback.ok', data: { result, total }});
    } catch(err) {
        next(err);
    }
});

router.post('/feedback', verifyJWT, forbidPrivileges(['blacklisted']),
    commentRateLimiter.limiter([{roles: ['admin','super','root','dev','bot'], value: 0}]), [
    checkbody('data.content').isString().trim().isLength({min: 1, max:5000}),
],  /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction)} */ /*
async (req, res, next)=> {
    try {
        const validateErr = validationResult(req);
        if(!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'feedback.bad', message: validateErr.array()});

        await sendMessage(req.user.id, null, "feedback", handleRichTextInput(req.body.data.content));
        return res.status(201).json({success: 1, code: 'feedback.posted', message: 'feedback posted.'});
    } catch(err) {
        next(err);
    }
}); */

/**
 * External Auth S
 */
/**
 * @swagger
 * /api/services/externalAuth:
 *   post:
 *     tags:
 *       - services
 *     summary: external auth
 *     responses:
 *       200:
 *         description: externalAuth.success
 */
router.post('/externalAuth', verifyJWT, allowPrivileges(['root', 'admin', 'bot', 'dev', 'super']), [
    checkbody('id').isLength({min: 0}),
    checkbody('appId').optional().isString().trim(),
    checkbody('appName').optional().isString().trim().isLength({min: 1, max: 40}),
    checkbody('EXPIRES_IN').optional({nullable: true}).isInt({min: 0}),
    checkbody('CALLBACK_PATH').isString().isLength({min: 1})
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction)} */
async (req, res, next) => {
    try {
        const {id, appName, appId, EXPIRES_IN = 1000 * 60 * 60 * 24, CALLBACK_PATH} = req.body;

        const targetUser = await db('users').where({id}).first()
        if (!targetUser)
            return res.status(401).json({
                error: 1,
                code: 'externalAuth.noSuchUser',
                message: 'there is no such user'
            })

        if (userHasRoles(req.user, ['bot']) && EXPIRES_IN <= 0 && EXPIRES_IN >= config.userTokenExpiresIn)
            return res.status(401).json({
                error: 1,
                code: 'externalAuth.fail',
                message: `bot account the maximum time is: ${config.userTokenExpiresIn}`
            })

        let jwtpayload = {
                userId: targetUser.id,
                signWhen: Date.now(),
                visitType: 'external-auth',
                expiresIn: EXPIRES_IN, // 身份有效期
            },
            targetUserJwttoken = jwt.sign(jwtpayload, config.secret, {
                expiresIn: EXPIRES_IN / 1000,  // user token, default 24 hours second
            }),
            authData = jwt.sign({
                host: {address: req.REAL_IP},
                callbackPath: CALLBACK_PATH,
                userId: targetUser.id,
                licensorId: req.user.id,
                licensorUsername: req.user.username,
                token: targetUserJwttoken,
                signWhen: Date.now(),
            }, config.secret, {
                expiresIn: 1000 * 60 * 60 * 24,  // auth token,24 hours authorization period
            })

        let language = req.headers["accept-language"]
        language = language === 'zh-CN' ? language : 'en-US'
        await sendUserAuthVerify(
            targetUser.username,
            targetUser.originEmail,
            appName || req.user.username,
            appId || req.user.id,
            language,
            encodeURIComponent(authData)
        );

        return res.status(200).json({
            success: 1,
            code: 'externalAuth.success',
            message: 'send email'
        })
    } catch (e) {
        next(req)
    }
})

/**
 * @swagger
 * /api/services/confirmAuth:
 *   post:
 *     tags:
 *       - services
 *     summary: confirm auth
 *     responses:
 *       200:
 *         description: confirmAuth.success
 */
router.post('/confirmAuth', verifyJWT, forbidPrivileges(['blacklisted', 'freezed']), [
    checkbody('code').isString({min: 0}).notEmpty()
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction)} */
async (req, res, next) => {
    try {
        const {code} = req.body;

        let decodedToken, data = {};
        try {
            decodedToken = await verifyJWTToken(code)
        } catch (err) {
            return res.status(401).json({err: 1, code: 'user.tokenExpired'});
        }

        if (!decodedToken.licensorId && !decodedToken.licensorUsername)
            return res.status(401).json({
                error: 1,
                code: 'confirmAuth.fail',
                message: 'invalid authorization'
            })
        if (!decodedToken.callbackPath && new URL(decodedToken.callbackPath).protocol !== 'https:' && config.__DEBUG__)
            return res.status(403).json({
                error: 1,
                code: 'confirmAuth.fail',
                message: 'You may have the following reasons:\n' +
                    '- If CALLBACK_PATH is null\n' +
                    '- The return address protocol must be https'
            })

        if (req.user.id !== decodedToken.userId)
            return res.status(403).json({
                error: 1,
                code: 'confirmAuth.fail',
                message: 'the authorization code is inconsistent with the current account，This is not your confirmation authorization'
            })

        // Verify that bfbanAuth under the callback domain holds the token to ensure that the callback domain is owned by a bot (or a third party),
        // preventing calls to untrusted domains
        let callPathURL = new URL(decodedToken.callbackPath);

        // https Only Way
        if (!callPathURL.href.startsWith('https://'))
            callPathURL.protocol = 'https:'

        const verifyAuthResult = await verifyAuths(req, res, next, callPathURL);
        if (verifyAuthResult.error === 1)
            return res.status(403).json(verifyAuthResult)

        // The callback domain is not allowed to call locally, it must be network accessible to the address
        if (['localhost', '0.0.0.0', '127.0.0.1'].includes(callPathURL.hostname) || decodedToken.callbackPath.indexOf('../') >= 0 && !config.__DEBUG__)
            return res.status(403).json({
                error: 1,
                code: 'confirmAuth.fail',
            })

        // The user has confirmed that the information is passed through the callback address
        await got.post(callPathURL.href, {
            ...agentConfiguration,
            json: {userId: decodedToken.userId, token: decodedToken.token},
            responseType: 'json'
        }).catch()

        return res.status(200).json({
            success: 1,
            code: 'confirmAuth.success'
        })
    } catch (err) {
        return res.status(500).json({
            error: 1,
            code: 'externalAuth.success',
            message: err.toString()
        })
    }
})

/**
 * @swagger
 * /api/services/getAuthText:
 *   get:
 *     tags:
 *       - services
 *     summary: get auth text
 *     parameters:
 *       - name: appId
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: getAuth.success
 */
router.get('/getAuthText', verifyJWT, allowPrivileges(['root', 'admin', 'bot', 'dev', 'super']), [query("appId")], getAuth)

/**
 * @param {Request<P, ResBody, ReqBody, ReqQuery, Locals>} req
 * @param {Response<ResBody, Locals>} res
 * @param {NextFunction} next
 * @param {URL} callPathURL
 */
async function verifyAuths(req, res, next, callPathURL) {
    try {
        const token = req.get('x-access-token');
        const maximumFileSize = 1024 * 1024; // 1 MB in bytes
        const streamResponse = await got.stream(
            `${callPathURL.hostname}/auths.txt`,
            {
                ...agentConfiguration,
                isStream: true,
            }
        );
        let fileContent = '';

        streamResponse.on('data', (chunk) => {
            fileContent += chunk.toString();
        });
        streamResponse.on('end', () => {
            if (fileContent >= maximumFileSize || fileContent <= 5)
                return {
                    error: 1,
                    code: 'checkAuths.fail'
                }
            for (const i of fileContent.split(/\n/)) {
                let isSameDomain = i.split(',')[0] === new URL(config.mail.host).hostname,
                    isSameCode = i.split(',')[1] && i.split(',')[1] === token.slice(token.length - 250, token.length - 5);
                if (isSameDomain && isSameCode)
                    return {success: 1, code: 'checkAuths.success'}
            }
        });
        streamResponse.on('error', (error) => {
            return {
                error: 1,
                code: 'checkAuths.fail',
                message: `Error fetching auths.txt with stream:${error}`
            }
        });
    } catch (err) {
        next(err)
    }
}

/**
 * @param {*} res
 * @param {*} req
 * @param {NextFunction|Response<ResBody, Locals>} next
 */
function getAuth(res, req, next) {
    try {
        const token = req.get('x-access-token'), type = 'DIRECT', {appId} = req.query,
            content = `${new URL(config.mail.domain.origin).hostname},${token.slice(token.length - 250, token.length - 5)},${type},${appId}`;
        if (!token && !appId)
            res.status(403).json({code: "getAuth.fail"})
        res.status(200).json(content)
    } catch (e) {
        next(req)
    }
}

export default router;
