import express from "express";
import moment from "moment"
import {body as checkbody, query as checkquery, validationResult} from "express-validator";

import db from "../mysql.js";
import config from "../config.js";
import {allowPrivileges, verifyJWT} from "../middleware/auth.js";
import {localeMessage, sendMessage} from "./message.js";
import {generatePassword, privilegeGranter, privilegeRevoker, userHasRoles} from "../lib/auth.js";
import {initUserStorageQuota, userDefaultAttribute, userSetAttributes} from "../lib/user.js";
import {sendUserGeneratePasswordNotification} from "../lib/mail.js";
import got from "got";
import drive, {DriveError} from "../lib/googleDrive.js";
import {ServiceApiError} from "../lib/serviceAPI.js";
import * as misc from "../lib/misc.js";
import logger from "../logger.js";
import {siteEvent} from "../lib/bfban.js";
import {apiBurstLimiter} from "../middleware/rateLimiter.js";

const router = express.Router();

/**
 * @swagger
 * /api/admin/userStats:
 *   get:
 *     tags:
 *       - admin
 *     summary: get user stats
 *     description: get user stats
 *     produces:
 *       - application/json
 *     responses:
 *       200:
 *         description: siteStats.ok
 */
let userStatsCache = {data: undefined, time: new Date(0)};
router.get('/userStats', verifyJWT, allowPrivileges(["admin", "super", "root", "dev"]), [
        checkbody('createTimeFrom').optional().isInt({min: 0}),
        checkbody('createTimeTo').optional().isInt({min: 0}),
    ],
    async (req, res, next) => {
        try {
            if (userStatsCache.data !== undefined && Date.now() - userStatsCache.time.getTime() < 60 * 60 * 1000)   // cache for 1h
                return res.status(200)
                    .setHeader('Cache-Control', 'public, max-age=86400')
                    .json({success: 1, code: 'siteStats.ok', data: userStatsCache.data});

            const tnow = new Date();
            const {
                createTimeFrom = new Date(new Date('2018-10-12T00:00:00.000Z').getTime() - 4 * 365 * 24 * 60 * 60 * 1000),
                createTimeTo = new Date()
            } = req.body;
            const [behaviorAdminDayStats, behaviorAdminStats] = await Promise.all([{
                'type': '0',
                'date_format': '%Y-%m-%d'
            }, {
                'type': '1',
                'date_format': '%Y-%m'
            }].map(i => db('comments')
                .select(db.raw(`DATE_FORMAT(comments.createTime, '${i.date_format}') as month`), 'u.username', 'u.id')
                .count('* as judgement_count')
                .join('users as u', 'comments.byUserId', 'u.id')
                .where('comments.type', 'judgement')
                .orWhere('comments.type', 'reply')
                .where(function () {
                    this.where('u.privilege', 'like', '%"admin"%')
                        .orWhere('u.privilege', 'like', '%"super"%')
                        .orWhere('u.privilege', 'like', '%"root"%');
                })
                .where('comments.createTime', '>=', createTimeFrom)
                .andWhere("comments.createTime", "<", createTimeTo)
                .groupBy('month', 'u.username')
                .orderBy('month')
                .then(res => {
                    let monthlyData = {};
                    res.forEach(async row => {
                        const month = row.month;
                        if (!monthlyData[month]) {
                            monthlyData[month] = {
                                users: [],
                                total_count: 0
                            };
                        }
                        monthlyData[month].users.push({
                            username: row.username,
                            id: row.id,
                            total: row.judgement_count,
                        });
                        monthlyData[month].total_count += parseInt(row.judgement_count);
                    });
                    return Object.keys(monthlyData).map(month => ({
                        month,
                        users: monthlyData[month].users,
                        total_count: monthlyData[month].total_count
                    }));
                })));
            const inactiveAdminStats = await db('users')
                .select('id', 'username', 'updateTime', 'privilege', 'valid')
                .where('valid', 1)
                .andWhere('updateTime', '>=', createTimeFrom)
                .andWhere('updateTime', '<=', new Date(Date.now() - 30 * 24 * 60 * 60 * 1000))
                .andWhere('privilege', 'like', '%"admin"%')
                .limit(155)
                .then(r => r.map(i => {
                    delete i.valid;
                    return i
                }));

            userStatsCache.data = {behaviorAdminStats, behaviorAdminDayStats, inactiveAdminStats};
            userStatsCache.time = tnow;

            return res.status(200).setHeader('Cache-Control', 'public, max-age=86400').setHeader('Cache-Control', 'public, max-age=30').json({
                success: 1,
                code: 'userStats.ok',
                data: {...userStatsCache.data}
            });
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/searchUser:
 *   get:
 *     tags:
 *       - admin
 *     summary: search user
 *     parameters:
 *       - name: name
 *         in: query
 *         schema:
 *           type: string
 *       - name: type
 *         in: query
 *         schema:
 *           type: string
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *       - name: parameter
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: searchUser.ok
 */
router.get('/searchUser', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkquery('name').isString(),
    checkquery('type').optional().isIn(['all', 'admin', 'bot']),
    checkquery('skip').optional().isInt({min: 0}),
    checkquery('limit').optional().isInt({min: 0, max: 100}),
    checkquery('order').optional().isIn(['asc', 'desc']),
    checkquery('parameter').isIn(['id', 'username', 'originName', 'originPersonaId', 'originEmail']),
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty()) {
            return res.status(400).json({error: 1, code: 'searchUser.bad', message: validateErr.array()});
        }

        const type = req.query.type || 'all';
        const skip = Number(req.query.skip) || 0;
        const limit = Number(req.query.limit) || 20;
        const order = req.query.order || 'desc';
        const parameter = req.query.parameter || 'username';
        let total, result;

        switch (type) {
            case 'admin':
                [result, total] = await Promise.all([
                    db('users')
                        .select('*', 'username', 'privilege').where('privilege', 'like', '%"admin"%')
                        .orWhere('privilege', 'like', '%"super"%')
                        .orWhere('privilege', 'like', '%"root"%')
                        .orderBy('createTime', order)
                        .offset(skip).limit(limit),
                    db('users').count({num: 1})
                        .where('privilege', 'like', '%"admin"%')
                        .orWhere('privilege', 'like', '%"super"%')
                        .orWhere('privilege', 'like', '%"root"%')
                        .first().then(r => r.num)
                ]);
                break;
            case 'bot':
                [result, total] = await Promise.all([
                    db('users')
                        .select('*', 'username', 'privilege').where('privilege', 'like', '%"bot"%')
                        .orderBy('createTime', order).offset(skip).limit(limit),
                    db('users')
                        .count({num: 1}).where('privilege', 'like', '%"bot"%').first()
                        .then(r => r.num)
                ]);
                break;
            case 'all':
            default:
                [result, total] = await Promise.all([
                    db('users')
                        .select('*', 'username', 'privilege').where(parameter, 'like', `%${req.query.name}%`)
                        .orderBy('createTime', order).offset(skip).limit(limit),
                    db('users').count({num: 1})
                        .where(parameter, 'like', `%${req.query.name}%`).first()
                        .then(r => r.num)
                ]);
        }
        if (result) {
            const now = new Date();
            result.forEach(i => {
                delete i.password;
                delete i.subscribes;
                if (i.attr.mute && new Date(i.attr.mute) - now > 0) {
                    i.isMute = true;
                }
            });
        }
        return res.status(200).setHeader('Cache-Control', 'public, max-age=30').json({
            success: 1,
            code: 'searchUser.ok',
            data: result,
            total
        });
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/blockedUserAll:
 *   get:
 *     tags:
 *       - admin
 *     summary: blocked user all
 *     parameters:
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.blockedUserAll.ok
 */
router.get('/blockedUserAll', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkquery('skip').optional().isInt({min: 0}),
    checkquery('limit').optional().isInt({min: 0, max: 100}),
    checkquery('order').optional().isIn(['asc', 'desc']),
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'admin.blockedUserAll.bad', message: validateErr.array()});

        const skip = req.query.skip !== undefined ? req.query.skip : 0;
        const limit = req.query.limit !== undefined ? req.query.limit : 20;
        const order = req.query.order ? req.query.order : 'desc';

        let total = await db.count({num: 1}).from('users')
            .where('users.valid', 0)
            .first().then(r => r.num);
        let result = await db.select('*').from('users')
            .where((qb) => {
                const key = 'users.privilege';
                qb.where('users.valid', 0).orWhere(key, 'like', '%"freezed"%').orWhere(key, 'like', '%"blacklisted"%')
            })
            .orderBy('users.id', order)
            .offset(skip).limit(limit);

        return res.status(200).json({success: 1, code: 'admin.blockedUserAll.ok', data: result, total});
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/commentAppeal:
 *   get:
 *     tags:
 *       - admin
 *     summary: get comment appeal
 *     parameters:
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.commentAll.ok
 */
router.get('/commentAppeal', verifyJWT, allowPrivileges(["super", "root", "dev", "bot"]), [
        // checkbody('type').optional().isString().isInt(['banAppeal']),
        checkquery('skip').optional().isInt({min: 0}),
        checkquery('limit').optional().isInt({min: 0, max: 100}),
        checkquery('order').optional().isIn(['asc', 'desc']),
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({error: 1, code: 'admin.commentAll.bad', message: validateErr.array()});

            const skip = req.query.skip !== undefined ? req.query.skip : 0;
            const limit = req.query.limit !== undefined ? req.query.limit : 20;
            const order = req.query.order ? req.query.order : 'desc';
            const type = 'banAppeal';

            const total = await db('comments')
                .count({num: 1})
                .andWhere(function () {
                    this.where({valid: 1});
                    if (type != 'all' || !type)
                        this.where({type: type});
                })
                .first().then(r => r.num);

            const result = await db.from('comments')
                .join('users', 'comments.byUserId', 'users.id')
                .select('comments.*', 'users.username', 'users.privilege')
                .andWhere(function () {
                    if (type != 'all' || !type)
                        this.where({type: type});
                })
                .orderBy('comments.createTime', order)
                .offset(skip).limit(limit)
                .then(r => r.map(i => {
                    delete i.valid;
                    return i
                }));

            return res.status(200).json({success: 1, code: 'admin.commentAll.ok', data: result, total});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/commentAll:
 *   get:
 *     tags:
 *       - admin
 *     summary: get all comments
 *     parameters:
 *       - name: id
 *         in: query
 *         schema:
 *           type: integer
 *       - name: userId
 *         in: query
 *         schema:
 *           type: integer
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.commentAll.ok
 */
router.get('/commentAll', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
        checkbody('type').optional().isIn(['all', 'report', 'reply', 'judgement', 'banAppeal']),
        checkquery('id').optional().isInt({min: 0}),
        checkquery('userId').optional().isInt({min: 0}),
        checkquery('skip').optional().isInt({min: 0}),
        checkquery('limit').optional().isInt({min: 0, max: 100}),
        checkquery('order').optional().isIn(['asc', 'desc']),
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({error: 1, code: 'admin.commentAll.bad', message: validateErr.array()});

            const {type, id, userId} = req.query;
            const skip = req.query.skip !== undefined ? req.query.skip : 0;
            const limit = req.query.limit !== undefined ? req.query.limit : 20;
            const order = req.query.order ? req.query.order : 'desc';

            const total = await db('comments')
                .count({num: 1})
                .andWhere(function () {
                    if (type && type !== 'all')
                        this.where({type: type});
                })
                .first().then(r => r.num);

            const result = await db.from('comments')
                .join('users', 'comments.byUserId', 'users.id')
                .select('comments.*', 'users.username', 'users.privilege')
                .andWhere(function () {
                    if (type && type !== 'all')
                        this.where({type: type});
                    if (id && !userId)
                        this.where('comments.id', id);
                    else if (!id && userId)
                        this.where('comments.byUserId', userId);
                })
                .orderBy('comments.createTime', order)
                .offset(skip).limit(limit)
                .then(r => r.map(i => {
                    delete i.valid;
                    return i
                }));

            return res.status(200).json({success: 1, code: 'admin.commentAll.ok', data: result, total});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/commentTypeList:
 *   get:
 *     tags:
 *       - admin
 *     summary: comment type list
 *     parameters:
 *       - name: type
 *         in: query
 *         schema:
 *           type: string
 *       - name: banAppealStats
 *         in: query
 *         schema:
 *           type: string
 *       - name: judgeAction
 *         in: query
 *         schema:
 *           type: string
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.CommentTypeList.ok
 */
router.get('/commentTypeList', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
        checkquery('type').optional().isString().isIn(['banAppeal', 'judgement']),
        checkquery('banAppealStats').optional().isString(),
        checkquery('judgeAction').optional().isString(),
        checkquery('skip').optional().isInt({min: 0}),
        checkquery('limit').optional().isInt({min: 0, max: 100}),
        checkquery('order').optional().isIn(['asc', 'desc']),
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({
                    error: 1,
                    code: 'admin.CommentTypeList.bad',
                    message: validateErr.array()
                });

            const skip = req.query.skip !== undefined ? req.query.skip : 0;
            const limit = req.query.limit !== undefined ? req.query.limit : 20;
            const order = req.query.order ? req.query.order : 'desc';
            const type = req.query.type;
            const banAppealStats = req.query.banAppealStats;
            const judgeAction = req.query.judgeAction;

            let totalQuery = db('comments')
                .count({num: 1})
                .where({'comments.valid': 1});

            let query = db.from('comments')
                .join('users', 'comments.byUserId', 'users.id')
                .select('comments.*', 'users.username', 'users.privilege')
                .where({'comments.valid': 1});

            if (type && type === 'banAppeal') {
                if (!banAppealStats) {
                    return res.status(400).json({
                        error: 1,
                        code: 'admin.CommentTypeList.bad',
                        message: 'banAppealStats is required'
                    });
                }
                totalQuery = totalQuery.andWhere({
                    'comments.type': 'banAppeal',
                    'comments.appealStatus': banAppealStats
                });
                query = query.andWhere({'comments.type': 'banAppeal', 'comments.appealStatus': banAppealStats});
            } else if (type && type === 'judgement') {
                if (!judgeAction) {
                    return res.status(400).json({
                        error: 1,
                        code: 'admin.CommentTypeList.bad',
                        message: 'judgeAction is required'
                    });
                }
                totalQuery = totalQuery.andWhere({'comments.type': 'judgement', 'comments.judgeAction': judgeAction});
                query = query.andWhere({'comments.type': 'judgement', 'comments.judgeAction': judgeAction});
            } else {
                return res.status(400).json({error: 1, code: 'admin.CommentTypeList.bad', message: 'Invalid type'});
            }

            const {num: total} = await totalQuery.first();

            const result = await query
                .orderBy('comments.createTime', order)
                .offset(skip).limit(limit)
                .then(r => r.map(i => {
                    delete i.valid;
                    return i;
                }));

            return res.status(200).json({success: 1, code: 'admin.CommentTypeList.ok', data: result, total});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/setComment:
 *   post:
 *     tags:
 *       - admin
 *     summary: set comment
 *     responses:
 *       200:
 *         description: admin.setComment.ok
 */
router.post('/setComment', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkbody('data.id').isInt({min: 0}),
    checkbody('data.content').isString().isLength({max: 65535}),
    checkbody('data.videoLink').optional().isURL().isLength({max: 255}),
    checkbody('data.isSpam').optional().isBoolean(),
    checkbody('data.valid').optional().isInt({min: 0, max: 1})
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'admin.setComment.bad', message: validateErr.array()});

        /** @type {import("../typedef.js").Comment} */
        const isSpam = req.body.data.isSpam ? req.query.data.isSpam : false;
        const valid = req.body.data.valid ? req.query.data.valid : null;
        const comment = await db.select('*').from('comments').where({id: req.body.data.id}).first();
        if (!comment)
            return res.status(404).json({error: 1, code: 'admin.setComment.notFound'});

        await sendMessage(req.user.id, null, "command", JSON.stringify({action: 'setComment', target: comment.id}));

        if (req.body.data.content.length === 0 && !req.body.data.videoLink)
            await db('comments').delete().where({id: comment.id});
        else {
            comment.content = req.body.data.content;
            comment.videoLink = comment.type === 'report' ? (req.body.data.videoLink ? req.body.data.videoLink : comment.videoLink) : undefined;
            await db('comments').update({
                content: comment.content,
                videoLink: comment.videoLink
            }).where({id: comment.id});
        }

        if (valid != null) {
            await db('comments').update({
                valid: valid
            }).where({id: comment.id})
        }

        await db('operation_log').insert({
            byUserId: req.user.id,
            toUserId: comment.toPlayerId,
            action: 'edit',
            role: isSpam ? 'spam' : 'comment',
            createTime: new Date()
        });

        return res.status(200).json({success: 1, code: 'admin.setComment.ok'});
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/setAppeal:
 *   post:
 *     tags:
 *       - admin
 *     summary: set appeal
 *     responses:
 *       200:
 *         description: admin.setAppeal.ok
 */
router.post('/setAppeal', verifyJWT, allowPrivileges(["super", "root", "dev", "admin"]), [
    checkbody('data.toPlayerId').isInt({min: 0})
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        /** @type {import("../typedef.js").Comment} */
        // const comment = await db.select('*').from('comments').where({id: req.body.id}).first();
        // if (!comment)
        //     return res.status(404).json({error: 1, code: 'admin.setAppeal.notFound'});
        // const player = await db.select('*').from('players').where({id: req.body.data.toPlayerId}).first();
        // await db('players').where('originPersonaId', commentItemPersonId.toOriginPersonaId).update({ appealStatus });
        // await sendMessage(req.user.id, null, "command", JSON.stringify({action: 'setAppeal', target: comment.id}));

        // const updateData = {
        //     admincontent: req.body.content,
        //     appealStatus: req.body.action
        // };
        // const comments = db('comments');
        // const commentItem = comments.where({id: comment.id});
        // const commentItemPersonId = await commentItem.first();

        // if (commentItemPersonId.appealStatus == 'accept')
        //     return res.status(400).json({error: 1, code: 'admin.setAppeal.repeatedPassage'});

        // let playerStatus = 0;
        // if (updateData.appealStatus === 'fail') playerStatus = 1;
        // if (updateData.appealStatus === 'accept') playerStatus = 3;

        // await commentItem.update(updateData);
        await db('players').where('originPersonaId', commentItemPersonId.toOriginPersonaId).update({appealStatus: '2'});
        await db('operation_log').insert({
            byUserId: req.user.id,
            toUserId: req.body.data.toPlayerId,
            action: 'edit',
            role: 'appeal',
            createTime: new Date()
        });

        return res.status(200).json({success: 1, code: 'admin.setAppeal.ok'});
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/setUserRole:
 *   post:
 *     tags:
 *       - admin
 *     summary: set user role
 *     responses:
 *       200:
 *         description: admin.setUserRole.ok
 */
router.post('/setUserRole', apiBurstLimiter, verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkbody('data.id').isInt({min: 0}),
    checkbody('data.action').isIn(['grant', 'revoke']),
    checkbody('data.role').isIn(['normal', 'admin', 'bot', 'super', 'dev', 'volunteer', 'blacklisted', 'freezed'])
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'admin.setUserRole.bad', message: validateErr.array()});

        const {id, action, role} = req.body.data;
        const rejection = await db.transaction(async trx => {
            /** @type {import("../typedef.js").User} */
            const user = await trx('users').select('id', 'privilege').where({id}).forUpdate().first();
            if (!user)
                return {status: 404, code: 'admin.setUserRole.notFound'};
            if (action === 'grant') {
                const devCan = ['normal', 'bot', 'blacklisted', 'freezed', 'volunteer'],
                    superCan = ['normal', 'admin', 'blacklisted', 'freezed', 'volunteer'],
                    rootCan = ['normal', 'admin', 'bot', 'super', 'dev', 'blacklisted', 'freezed', 'volunteer'];
                let flag = false;
                // check if current user can grant such permission
                flag = (userHasRoles(req.user, ['dev']) && devCan.includes(role)) ? true : flag;
                flag = (userHasRoles(req.user, ['super']) && superCan.includes(role)) ? true : flag;
                flag = (userHasRoles(req.user, ['root']) && rootCan.includes(role)) ? true : flag;
                // check if user trying to grant 'blacklisted' or 'freezed' role to someone who have higher permission
                flag = (['blacklisted', 'freezed'].includes(role) && user.privilege.filter(i => ['admin', 'super', 'dev', 'root'].includes(i)).length === 0) ? true : flag;
                if (flag)
                    user.privilege = privilegeGranter(user.privilege, role);
                else
                    return {status: 403, code: 'admin.setUserRole.permissionDenied'};
            } else {    // revoke permission
                const devCanNot = ['dev', 'admin', 'super', 'root'],
                    superCanNot = ['super', 'root', 'dev'],
                    rootCanNot = ['root'];
                let flag = false;
                // check if current user can revoke such permission
                flag = (userHasRoles(req.user, ['dev']) && !devCanNot.includes(role)) ? true : flag;
                flag = (userHasRoles(req.user, ['super']) && !superCanNot.includes(role)) ? true : flag;
                flag = (userHasRoles(req.user, ['root']) && !rootCanNot.includes(role)) ? true : flag;
                if (flag)
                    user.privilege = privilegeRevoker(user.privilege, role);
                else
                    return {status: 403, code: 'admin.setUserRole.permissionDenied'};
            }

            const quota = initUserStorageQuota(user);
            await trx('users').where({id}).update({privilege: JSON.stringify(user.privilege)});
            await trx('storage_quotas').insert(quota).onConflict('userId')
                .merge(['totalStorageQuota', 'maxFileNumber', 'maxTrafficQuota']);

            await sendMessage(req.user.id, null, 'command', JSON.stringify({
                action: 'setUser',
                target: user.id,
                detail: `${action}:${role}`
            }), trx);
            await trx('operation_log').insert({
                byUserId: req.user.id,
                toUserId: id,
                action,
                role,
                createTime: new Date()
            });
        });
        if (rejection)
            return res.status(rejection.status).json({error: 1, code: rejection.code});
        return res.status(200).json({success: 1, code: 'admin.setUserRole.ok'});
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/judgementLog:
 *   post:
 *     tags:
 *       - admin
 *     summary: judgement log
 *     responses:
 *       200:
 *         description: admin.log.ok
 */
router.post('/judgementLog', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkbody('userId').optional().isInt({min: 0}),
    checkbody('userName').optional().isString(),
    checkbody('dbId').optional().isInt({min: 0}),
    checkbody('createTimeFrom').optional().isInt({min: 0}),
    checkbody('createTimeTo').optional().isInt({min: 0}),
    checkbody('skip').optional().isInt({min: 0}),
    checkbody('limit').optional().isInt({min: 0, max: 100}),
    checkbody('order').optional().isIn(['asc', 'desc']),
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'judgementLog.bad', message: validateErr.array()});

        const createTimeFrom = new Date(req.body.createTimeFrom ? req.body.createTimeFrom - 0 : 0);
        const createTimeTo = new Date(req.body.createTimeTo ? req.body.createTimeTo - 0 : Date.now());
        const skip = req.body.skip !== undefined ? req.body.skip : 0;
        const limit = req.body.limit !== undefined ? req.body.limit : 20;
        const order = req.body.order ? req.query.order : 'desc';

        const total = await db.count({num: 1}).from('comments')
            .join('users', 'comments.byUserId', 'users.id')
            .where((qb) => {
                if (req.body.userId)
                    qb.where('comments.byUserId', '=', req.body.userId)
                if (req.body.dbId)
                    qb.where('comments.id', '=', req.body.dbId)
                if (req.body.userName)
                    qb.where('users.username', 'like', `%${req.body.userName}%`)
            })
            .andWhere('comments.type', `judgement`)
            .andWhere('comments.createTime', '>=', createTimeFrom)
            .andWhere('comments.createTime', '<=', createTimeTo)
            .first()
            .then(r => r.num);

        const result = await db('comments')
            .join('users', 'comments.byUserId', 'users.id')
            .select('comments.*', 'users.username', 'users.privilege')
            .where((qb) => {
                if (req.body.userId)
                    qb.where('comments.byUserId', '=', req.body.userId)
                if (req.body.dbId)
                    qb.where('comments.id', '=', req.body.dbId)
                if (req.body.userName)
                    qb.where('users.username', 'like', `%${req.body.userName}%`)
            })
            .andWhere('type', `judgement`)
            .andWhere('comments.createTime', '>=', createTimeFrom)
            .andWhere('comments.createTime', '<=', createTimeTo)
            .orderBy('comments.createTime', order)
            .limit(limit).offset(skip);

        return res.status(200).json({success: 1, code: 'admin.log.ok', data: result, total});
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/adminLog:
 *   get:
 *     tags:
 *       - admin
 *     summary: admin log
 *     parameters:
 *       - name: createTimeFrom
 *         in: query
 *         schema:
 *           type: string
 *       - name: createTimeto
 *         in: query
 *         schema:
 *           type: string
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.log.ok
 */
router.get('/adminLog', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkquery('createTimeFrom').optional().isISO8601(),
    checkquery('createTimeto').optional().isISO8601(),
    checkquery('skip').optional().isInt({min: 0}),
    checkquery('limit').optional().isInt({min: 0}),
    checkquery('order').optional().isIn(['asc', 'desc']),
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        // parse dates (cover whole days)
        // 1. 处理日期边界
        const rawFrom = req.query.createTimeFrom;
        const rawTo   = req.query.createTimeto || req.query.createTimeTo;
        const game = req.query.game;

        const createTimeFrom = rawFrom
            ? (() => { const d = new Date(rawFrom); d.setHours(0,0,0,0); return d; })()
            : new Date(0);

        const createTimeTo = rawTo
            ? (() => { const d = new Date(rawTo); d.setHours(23,59,59,999); return d; })()
            : (() => { const d = new Date(); d.setHours(23,59,59,999); return d; })();

        const skip  = req.query.skip  ? Number(req.query.skip)  : 0;
        const limit = req.query.limit ? Number(req.query.limit) : 20;
        const order = req.query.order || 'desc';

        // 2. 基础过滤 —— 方便复用
        let base = db('comments')
            .join('players as p', 'comments.toOriginPersonaId', 'p.originPersonaId')
            .join('users as u',   'comments.byUserId',          'u.id')
            .whereNotIn('comments.type', ['report','reply'])
            .andWhere('comments.createTime', '>=', createTimeFrom)
            .andWhere('comments.createTime', '<=', createTimeTo)
            .andWhereRaw(
                'NOT JSON_CONTAINS(u.privilege, ?, "$")',
                [ JSON.stringify('super') ]
            )

        //  apply the game filter if provided
        if (game) {
            base = base.andWhereRaw(
                'JSON_CONTAINS(p.games, ?, "$")',
                [ JSON.stringify(game) ]
            );
        }

        // 3. 总数统计
        const totalResult = await base
            .clone()
            .count({ total: 'comments.id' });
        // MySQL 里可能返回字符串，转成数字
        const total = Number(totalResult[0].total) || 0;

        // 4. 明细列表
        const details = await base
            .clone()
            .select([
                'comments.id',
                'comments.toOriginPersonaId',
                'comments.createTime',
                'comments.byUserId',
                'u.username',
                'p.originName as originName',
                'comments.cheatMethods',
                'comments.judgeAction',
                'p.games as games'
            ])
            .orderBy('comments.createTime', order)
            .offset(skip)
            .limit(limit);

        // 5. 用户维度统计
        const stats = await base
            .clone()
            .join('users', 'comments.byUserId', 'users.id')
            .groupBy('comments.byUserId','users.username')
            .select([
                'comments.byUserId as byUserId',
                'users.username as username'
            ])
            .count({ count: 'comments.id' });

        // 6. 返回
        return res.status(200).json({
            success: 1,
            code:    'admin.log.ok',
            data: {
                total,
                stats,
                details
            }
        });
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/chatLog:
 *   get:
 *     tags:
 *       - admin
 *     summary: chat log
 *     parameters:
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.chatLog.ok
 */
router.get('/chatLog', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkquery('skip').optional().isInt({min: 0}),
    checkquery('limit').optional().isInt({min: 0, max: 100}),
    checkquery('order').optional().isIn(['asc', 'desc']),
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const skip = req.query.skip !== undefined ? req.query.skip : 0;
        const limit = req.query.limit !== undefined ? req.query.limit : 20;
        const order = req.query.order ? req.query.order : 'desc';

        const total = await db.count({num: 1}).from('messages').first().then(r => r.num);

        const result = await db('messages')
            .orderBy('messages.createTime', order)
            .offset(skip).limit(limit);

        return res.status(200).json({success: 1, code: 'admin.chatLog.ok', data: result, total,});
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/userOperationLogs:
 *   get:
 *     tags:
 *       - admin
 *     summary: get user operation logs
 *     parameters:
 *       - name: id
 *         in: query
 *         schema:
 *           type: string
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.userOperationLogs.ok
 */
router.get('/userOperationLogs', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
        checkquery('id').optional().isString(),
        checkquery('skip').optional().isInt({min: 0}),
        checkquery('limit').optional().isInt({min: 0}),
        checkquery('order').optional().isIn(['asc', 'desc']),
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({
                    error: 1,
                    code: 'admin.userOperationLogs.bad',
                    message: validateErr.array()
                });

            const id = req.query.id;
            const skip = req.query.skip !== undefined ? req.query.skip : 0;
            const limit = req.query.limit !== undefined ? req.query.limit : 20;
            const order = req.query.order ? req.query.order : 'desc';

            const result = await db.from('operation_log')
                .join('users', 'operation_log.byUserId', 'users.id')
                .select('operation_log.*', 'users.username', 'users.id')
                .where('users.id', id)
                .orderBy('operation_log.createTime', order)
                .offset(skip).limit(limit);

            // const result = await db.select(
            //     'useTab1.username as adminName',
            //     'useTab2.username as userName',
            //     'operation_log.action',
            //     'operation_log.role',
            //     'operation_log.byUserId',
            //     'operation_log.toUserId',
            //     'operation_log.createTime'
            // )
            //     .from('operation_log')
            //     .leftJoin('users as useTab1', 'operation_log.byUserId', 'useTab1.id')
            //     .leftJoin('users as useTab2', 'operation_log.toUserId', 'useTab2.id')
            //     .where('useTab2.id', id)
            //     .orderBy('operation_log.createTime', order)
            //     .offset(skip).limit(limit);

            return res.status(200).json({success: 1, code: 'admin.userOperationLogs.ok', data: result});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/setUserAttr:
 *   post:
 *     tags:
 *       - admin
 *     summary: set user attr
 *     responses:
 *       200:
 *         description: admin.setUserAttr.ok
 */
router.post('/setUserAttr', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkbody('data.id').isInt({min: 0}),
    checkbody('data.attr').isObject(),
    checkbody('data.username').isString().trim().isAlphanumeric('en-US', {ignore: '-_'}).isLength({min: 1, max: 40})
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'admin.setUserAttr.bad', message: validateErr.array()});

        /** @type {import("../typedef.js").User} */
        const userData = await db.select('*').from('users').where({id: req.body.data.id}).first();
        if (!userData)
            return res.status(404).json({error: 1, code: 'setUserAttr.notUser'});
        let doEditUserData = {};
        doEditUserData.attr = JSON.stringify(userSetAttributes(userData.attr, req.body.data.attr, true));

        // change UserName
        if (req.body.data.username !== undefined)
            doEditUserData.username = req.body.data.username;

        // Set userIntroduction
        if (req.body.data.attr && req.body.data.attr.userIntroduction !== undefined)
            doEditUserData.introduction = req.body.data.attr.userIntroduction;

        await sendMessage(req.user.id, null, "command", JSON.stringify({action: 'setUserAttr', target: userData.id}));
        await db('users').update(doEditUserData).where({id: userData.id});
        await db('operation_log').insert({
            byUserId: req.user.id,
            toUserId: userData.id,
            action: 'edit',
            role: 'user',
            createTime: new Date()
        });

        return res.status(200).json({success: 1, code: 'admin.setUserAttr.ok'});
    } catch (err) {
        next(err);
    }
});

/**
 * @swagger
 * /api/admin/setUserBindData:
 *   post:
 *     tags:
 *       - admin
 *     summary: set user bind data
 *     responses:
 *       200:
 *         description: setUserBindData.success
 */
router.post('/setUserBindData', verifyJWT, allowPrivileges(["root", "dev"]), [
    checkbody('data.id').isInt({min: 0}),
    checkbody('data.originEmail').isString().trim().isEmail(),
    checkbody('data.originName').isString().unescape().trim().notEmpty(),
    checkbody('data.originUserId').isString().trim(),
    checkbody('data.originPersonaId').isString().trim(),
], async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: `setUserBindData.bad`, message: validateErr.array()});

        const {id, originEmail, originName, originUserId, originPersonaId} = req.body.data;
        const checkIdData = db('users').where({id: id})
        if (!checkIdData)
            return req.status(201).json({error: 1, code: 'setUserBindData.notPrimitiveUser'})

        await db('users').update({originName, originEmail, originUserId, originPersonaId}).where({id: id});
        await db('operation_log').insert({
            byUserId: req.user.id,
            toUserId: id,
            action: 'edit',
            role: 'bind',
            createTime: new Date()
        });

        return res.status(200).json({success: 1, code: 'setUserBindData.success', message: 'transfer success!'});
    } catch (e) {
        next(e)
    }
});

/**
 * @swagger
 * /api/admin/transferBindData:
 *   post:
 *     tags:
 *       - admin
 *     summary: transfer bind data
 *     responses:
 *       200:
 *         description: transferBindData.success
 */
router.post('/transferBindData', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
    checkbody('data.id').isInt({min: 0}),
    checkbody('data.targetId').isInt({min: 0}),
    checkbody('data.mode').isIn(['cover', 'interchange'])
], async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: `transferBindData.bad`, message: validateErr.array()});

        // Verify mutual accounts
        const {id, targetId, mode = 'cover'} = req.body.data;
        const primitiveIdData = db('users')
            .select('users.originName as originName', 'users.originEmail as originEmail', 'users.originUserId as originUserId', 'users.originPersonaId as originPersonaId')
            .where({id: id})
        if (!primitiveIdData)
            return req.status(201).json({error: 1, code: 'transferBindData.notPrimitiveUser'})
        const targetIdData = db('users')
            .select('users.valid as valid', 'users.privilege as privilege', 'users.originName as originName', 'users.originEmail as originEmail', 'users.originUserId as originUserId', 'users.originPersonaId as originPersonaId')
            .where({id: targetId})
        if (!targetIdData && !targetIdData.valid && targetIdData.originEmail && targetIdData.privilege.some(i => new Set(['blacklisted', 'freezed']).has(i)))
            return req.status(201).json({
                error: 1,
                code: 'transferBindData.fail',
                message: 'This account could not be found or other factors have led to the rejection'
            })

        // binding information migration
        let primitive, target;
        switch (mode) {
            case 'cover':
                primitive = {
                    originName: "",
                    originEmail: "",
                    originUserId: "",
                    originPersonaId: ""
                };
                target = {
                    originName: primitiveIdData.originName,
                    originEmail: primitiveIdData.originEmail,
                    originUserId: primitiveIdData.originUserId,
                    originPersonaId: primitiveIdData.originPersonaId
                };
                break;
            case 'interchange':
                primitive = {
                    originName: targetIdData.originName,
                    originEmail: targetIdData.originEmail,
                    originUserId: targetIdData.originUserId,
                    originPersonaId: targetIdData.originPersonaId
                };
                target = {
                    originName: primitiveIdData.originName,
                    originEmail: primitiveIdData.originEmail,
                    originUserId: primitiveIdData.originUserId,
                    originPersonaId: primitiveIdData.originPersonaId
                };
                break;
        }

        await db('users').update(primitive).where({id: id});
        await db('users').update(target).where({id: targetId});
        await db('operation_log').insert({
            byUserId: req.user.id,
            toUserId: `${id},${targetId}`,
            action: 'transfer',
            role: `bind_${mode}`,
            createTime: new Date()
        });

        return res.status(200).json({success: 1, code: 'transferBindData.success', message: 'transfer success!'});
    } catch (e) {
        next(e);
    }
});

/**
 * @swagger
 * /api/admin/setUserGeneratePassword:
 *   post:
 *     tags:
 *       - admin
 *     summary: set user generate password
 *     responses:
 *       200:
 *         description: setUserGeneratePassword.success
 */
router.post('/setUserGeneratePassword', verifyJWT, allowPrivileges(["root", "dev"]), [
    checkbody('data.id').isInt({min: 0}),
    checkbody('data.newpassword').isString().trim().isLength({min: 1, max: 40}),
], async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'setUserGeneratePassword.bad', message: validateErr.array()});

        const {newpassword, id} = req.body.data;
        const targetUser = await db('users').where({id: id})

        if (!targetUser)
            return res.status(200).json({
                error: 1,
                code: 'setUserGeneratePassword.notUser',
                message: 'No user found'
            })

        await db('users').update({
            password: await generatePassword(newpassword),
            signoutTime: new Date()
        }).where({id: id});

        if (targetUser.originEmail)
            await sendUserGeneratePasswordNotification(
                targetUser.username,
                targetUser.originEmail,
                ['zh-CN', 'en-US'].findLast(i => i === req.headers["accept-language"]) || 'en-US',
                newpassword
            );

        return res.status(200).json({
            success: 1,
            code: 'setUserGeneratePassword.success',
            message: `${targetUser.username} need a Re-login to finish this process`
        });
    } catch (e) {
        next(e)
    }
})

/**
 * @swagger
 * /api/admin/addUser:
 *   post:
 *     tags:
 *       - admin
 *     summary: add user
 *     responses:
 *       201:
 *         description: admin.addUser.success
 */
router.post('/addUser', verifyJWT, allowPrivileges(["super", "root", "dev"]), [
        checkbody('data.username').isString().trim().isAlphanumeric('en-US', {ignore: '-_'}).isLength({min: 1, max: 40}),
        checkbody('data.password').isString().trim().isLength({min: 1, max: 40}),
        checkbody('data.language').isIn(config.supportLanguages)
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({error: 1, code: 'admin.addUser.bad', message: validateErr.array()});

            // all data well-formed, ready to flight
            /** @type {{username:string, password:string, originName:string, originEmail:string}} */
            const {username, password, originName, originEmail} = req.body.data;

            // does anyone occupied?
            if ((await db.select('username').from('verifications').where({username: username, type: 'register'}).union([
                db.select('username').from('users').where({username: username})
            ])).length !== 0)
                return res.status(400).json({error: 1, code: 'admin.addUser.usernameExist'});

            // no mistakes detected, generate a unique string for register validation
            const randomStr = misc.generateRandomString(127);
            const passwdHash = await generatePassword(password);
            await db('verifications').insert({
                type: 'register',
                username: username,
                uniqCode: randomStr,
                password: passwdHash,
                originName: "",
                originEmail: "",
                originUserId: "",
                originPersonaId: "",
                expiresTime: new Date(Date.now() + 1000 * 60 * 60 * 4), // 4h
                createTime: new Date()
            });

            // on verifications data
            const registrant = await db.select('*')
                .from('verifications')
                .where({uniqCode: randomStr}).first();
            if (!registrant)
                return res.status(404).json({error: 1, code: 'admin.addUser.notFound'});
            if (registrant.expiresTime < new Date())
                return res.status(400).json({error: 1, code: 'admin.addUser.expired'});

            const userData = {
                username: registrant.username,
                password: registrant.password,
                originName: registrant.originName,
                originEmail: registrant.originEmail,
                originUserId: registrant.originUserId,
                originPersonaId: registrant.originPersonaId,
                privilege: JSON.stringify(['normal']),
                attr: JSON.stringify(userDefaultAttribute(req.REAL_IP, req.headers["accept-language"] || req.query.lang)),
                createTime: new Date(),
                updateTime: new Date(),
            };

            await db('users').insert(userData);
            await db('verifications').where({uniqCode: randomStr}).delete();

            logger.info('admin.addUser.signupNoVerify Success:', {name: userData.username});
            siteEvent.emit('action', {method: 'register', params: {user: userData}});
            await db('operation_log').insert({
                byUserId: req.user.id,
                toUserId: userData.id,
                action: 'add',
                role: 'user',
                createTime: new Date()
            });
            return res.status(201).json({success: 1, code: 'admin.addUser.success', message: 'add User Success!'});
        } catch (err) {
            if (err instanceof ServiceApiError) {
                logger.error(`ServiceApiError ${err.statusCode} ${err.message}`, err.body, err.statusCode > 0 ? err.stack : '');
                return res.status(err.statusCode === 501 ? 501 : 500).json({
                    error: 1,
                    code: err.statusCode === 501 ? 'admin.addUser.notImplement' : 'admin.addUser.error',
                    message: err.message
                });
            }
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/muteUserAll:
 *   get:
 *     tags:
 *       - admin
 *     summary: mute user all
 *     parameters:
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: admin.muteUserAll.ok
 */
router.get('/muteUserAll', verifyJWT, allowPrivileges(["root", "dev", "super", "admin"]), [
        checkquery('skip').optional().isInt({min: 0}),
        checkquery('limit').optional().isInt({min: 0, max: 100}),
        checkquery('order').optional().isIn(['asc', 'desc']),
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({error: 1, code: 'admin.muteUserAll.bad', message: validateErr.array()});

            const skip = req.query.skip !== undefined ? req.query.skip : 0;
            const limit = req.query.limit !== undefined ? req.query.limit : 20;
            const order = req.query.order ? req.query.order : 'desc';

            const total = await db.count({num: 1}).from('users')
                .whereJsonPath('users.attr', '$.mute', '!=', '')
                .first().then(r => r.num);
            const result = await db.from('users')
                .whereJsonPath('users.attr', '$.mute', '!=', '')
                .orderBy('users.createTime', order)
                .offset(skip).limit(limit);

            return res.status(200).json({success: 1, code: 'admin.muteUserAll.ok', data: result, total});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/muteUser:
 *   post:
 *     tags:
 *       - admin
 *     summary: mute user
 *     responses:
 *       200:
 *         description: admin.muteUser.ok
 */
router.post('/muteUser', verifyJWT, allowPrivileges(["root", "dev", "super", "admin"]), [
        checkbody('data.id').optional().isInt(),
        checkbody('data.value').optional().isInt(),
        checkbody('isNotice').optional().isBoolean(),
        checkbody('language').isIn(config.supportLanguages)
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({error: 1, code: 'admin.muteUser.ban.bad', message: validateErr.array()});
            if (req.body.data.value === undefined)
                return res.status(401).json({
                    error: 1,
                    code: 'admin.muteUser.ban.bad',
                    message: '"value" cannot be missing'
                });
            if (req.body.data.type === undefined)
                return res.status(401).json({
                    error: 1,
                    code: 'admin.muteUser.ban.bad',
                    message: '"type" cannot be missing'
                });
            if (req.body.isNotice === undefined)
                return res.status(401).json({
                    error: 1,
                    code: 'muteUser.ban.bad',
                    message: '"isNotice" cannot be missing'
                });

            const {id} = req.body.data;
            const userData = await db.select('*').from('users').where({id}).first();
            const disableOperateUser = ['super', 'dev', 'root', 'admin'] // Please be consistent with 'allowPrivileges' above
            const itemUser = disableOperateUser.some(item => userData.privilege.includes(item))

            // Check User authority
            if (itemUser) return res.status(402).json({
                error: 1,
                code: 'muteUser.ban.userUnauthorized',
                message: `this user cannot operate`
            });
            if (req.user.id === id) res.status(402).json({
                error: 1,
                code: 'muteUser.ban.userUnauthorized',
                message: `You can't shut yourself down`
            });

            let doEditUserData = {};
            switch (req.body.data.type) {
                case 'add': {
                    const min = 1000 * 60, hours = min * 60, day = hours * 24, month = day * 30
                    const type = [min * 10, hours * 1, 12 * hours, 1 * day, 7 * day, 1 * month]
                    const time = +(new Date()) + type[req.body.data.value]
                    const banTime = moment(time).format('YYYY-MM-DD HH:mm:ss')
                    userData.attr.mute = banTime

                    // Send notification or not
                    if (req.body.isNotice && req.body.language)
                        await sendMessage(req.user.id, id, 'warn', await localeMessage('notifications.beMuteUser', req.body.language, {}));
                    break
                }
                case 'remove': {
                    userData.attr.mute = ""
                    break
                }
            }

            doEditUserData.attr = JSON.stringify(userSetAttributes(userData.attr, userData.attr, true));

            await db('users').update(doEditUserData).where({id: userData.id});
            await db('operation_log').insert({
                byUserId: req.user.id,
                toUserId: userData.id,
                action: req.body.data.type,
                role: 'mute',
                createTime: new Date()
            });

            return res.status(200).json({success: 1, message: 'Successful operation', code: 'admin.muteUser.ok'});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/delUser:
 *   post:
 *     tags:
 *       - admin
 *     summary: delete user
 *     responses:
 *       201:
 *         description: admin.delUser.success
 */
router.post('/delUser', verifyJWT, allowPrivileges(["root", "dev"]), [
        checkbody('data.id').optional().isInt(),
        checkbody('data.type').isIn(['logic', 'real', 'restore'])
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);

            if (!validateErr.isEmpty())
                return res.status(400).json({error: 1, code: 'admin.delUser.bad', message: validateErr.array()});
            if (req.body.data.type === undefined)
                return res.status(401).json({error: 1, code: 'admin.delUser.bad', message: '"type" cannot be missing'});
            if (req.body.data.id === req.user.id)
                return res.status(400).json({
                    error: 1,
                    code: 'admin.delUser.bad',
                    message: 'unable to operate oneself'
                });

            const {id, type} = req.body.data;
            const userDb = db('users');

            switch (type) {
                case "logic":
                    await userDb.update({
                        valid: 0,
                    }).where({id: id});
                    break;
                case "restore":
                    await userDb.update({
                        valid: 1,
                    }).where({id: id});
                    break;
                case "real":
                    await userDb.where({id: id}).delete();
                    break;
            }

            await db('operation_log').insert({
                byUserId: req.user.id,
                toUserId: id,
                action: `edit_${req.body.data.type}`,
                role: 'user',
                createTime: new Date()
            });

            return res.status(201).json({success: 1, code: 'admin.delUser.success', message: 'success'});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/verifications:
 *   get:
 *     tags:
 *       - admin
 *     summary: get verifications
 *     parameters:
 *       - name: skip
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *       - name: order
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: verifications.ok
 */
router.get('/verifications', verifyJWT, allowPrivileges(['dev', 'root']), [
        checkquery('skip').optional().isInt({min: 0}),
        checkquery('limit').optional().isInt({min: 0, max: 100}),
        checkquery('order').optional().isIn(['asc', 'desc']),
    ],
    async (req, res, next) => {
        try {
            const validateErr = validationResult(req);
            if (!validateErr.isEmpty())
                return res.status(400).json({error: 1, code: 'verifications.bad', message: validateErr.array()});

            const skip = req.query.skip !== undefined ? req.query.skip : 0;
            const limit = req.query.limit !== undefined ? req.query.limit : 20;
            const order = req.query.order ? req.query.order : 'desc';

            const total = await db.count({num: 1}).from('verifications')
                .first().then(r => r.num);
            const result = await db.from('verifications')
                .orderBy('verifications.createTime', order)
                .offset(skip).limit(limit)
                .then(r => r.map(i => {
                    delete i.password;
                    return i
                }));

            return res.status(200).json({success: 1, code: 'verifications.ok', data: result, total});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/googleDriveStatus:
 *   get:
 *     tags: [admin]
 *     summary: Check access to the Google Drive storage folder
 *     responses:
 *       200:
 *         description: googleDriveStatus.ok
 */
router.get('/googleDriveStatus', apiBurstLimiter, verifyJWT, allowPrivileges(['root']), async (req, res, next) => {
    try {
        const data = await drive.checkFolder(config.googleDrive?.folderId);
        res.json({success: 1, code: 'googleDriveStatus.ok', data});
    } catch (error) {
        if (!(error instanceof DriveError)) return next(error);
        res.status(503).json({error: 1, code: 'googleDriveStatus.error', message: error.message});
    }
});

/**
 * @swagger
 * /api/admin/msGraphStatus:
 *   get:
 *     tags:
 *       - admin
 *     summary: get ms graph status
 *     responses:
 *       200:
 *         description: msGraphStatus.ok
 */
router.get('/msGraphStatus', verifyJWT, allowPrivileges(['root']),
    /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
    async (req, res, next) => {
        try {
            const svResponse = await got(`${config.services.msGraphAPI.url}/status`, {
                throwHttpErrors: false,
                resolveBodyOnly: true
            }).json();
            return res.status(200).json(svResponse);
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/msGraphInit:
 *   get:
 *     tags:
 *       - admin
 *     summary: ms graph init
 *     responses:
 *       200:
 *         description: msGraphInit.redirect
 */
router.get('/msGraphInit', verifyJWT, allowPrivileges(['root']),
    /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
    async (req, res, next) => {
        try {
            const redirectUrl = await got(`${config.services.msGraphAPI.url}/msLogin`, {
                followRedirect: false,
            });
            return res.status(200).json({success: 1, code: 'msGraphInit.redirect', data: redirectUrl.headers.location});
        } catch (err) {
            next(err);
        }
    });

/**
 * @swagger
 * /api/admin/msGraphAuthCode:
 *   post:
 *     tags:
 *       - admin
 *     summary: ms graph auth code
 *     responses:
 *       200:
 *         description: msGraphAuthCode.ok
 */
router.post('/msGraphAuthCode', verifyJWT, allowPrivileges(['root']), [
    checkbody('data.code').isString()
], /** @type {(req:express.Request&import("../typedef.js").ReqUser, res:express.Response, next:express.NextFunction) } */
async (req, res, next) => {
    try {
        const validateErr = validationResult(req);
        if (!validateErr.isEmpty())
            return res.status(400).json({error: 1, code: 'setUserAttr.bad', message: validateErr.array()});

        const svResponse = await got(`${config.services.msGraphAPI.url}/msAuthCallBack?code=${req.body.data.code}`, {
            throwHttpErrors: false,
            resolveBodyOnly: true,
        }).json();

        return res.status(svResponse.success ? 200 : 500).json(svResponse);
    } catch (err) {
        next(err);
    }
});

//router.post('/msGraphDeleteFile', verifyJWT, allowPrivileges(['root', 'super']));
//router.post('/msGraphModifyLink', verifyJWT, allowPrivileges(['root', 'super']));
export default router;
