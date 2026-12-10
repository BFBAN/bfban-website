import db from '../mysql.js';
import {initUserStorageQuota, resetUserStorageQuota} from './user.js';

async function lockQuota(trx, user) {
    await trx('storage_quotas').insert(initUserStorageQuota(user)).onConflict('userId').merge(['userId']);
    const query = trx('storage_quotas').where({userId: user.id});
    const quota = await query.clone().forUpdate().first();
    if (resetUserStorageQuota(quota)) await query.update(quota);
    return quota;
}

export async function checkQuota(trx, quota, size) {
    const pending = await trx('storage_uploads').where({byUserId: quota.userId})
        .where('expiresAt', '>', new Date())
        .sum({size: 'size'}).count({count: '*'}).first();
    const reservedSize = Number(pending.size);
    return quota.todayTrafficQuota + reservedSize + size <= quota.maxTrafficQuota &&
        Number(quota.usedStorageQuota) + reservedSize + size <= quota.totalStorageQuota &&
        quota.todayFileNumber + Number(pending.count) + 1 <= quota.maxFileNumber;
}

export async function storeFile(trx, quota, filename, size, fileId) {
    await trx('storage_items').insert({filename, size, byUserId: quota.userId, fileId, provider: 'googleDrive'});
    await trx('storage_quotas').where({userId: quota.userId}).update({
        usedStorageQuota: Number(quota.usedStorageQuota) + size,
        todayTrafficQuota: quota.todayTrafficQuota + size,
        todayFileNumber: quota.todayFileNumber + 1,
    });
}

export async function withUploadQuota(user, callback) {
    return db.transaction(async trx => {
        const quota = await lockQuota(trx, user);
        return callback(trx, quota);
    });
}
