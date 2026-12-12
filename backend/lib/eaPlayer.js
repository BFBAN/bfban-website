import db from '../mysql.js';
import serviceApi, { ServiceApiError } from './serviceAPI.js';

export async function getEaPlayer(query) {
    return (await serviceApi('eaAPI', '/userInfo').query(query).get()).data;
}

export async function findRecordedEaPlayer({ name, personaId }) {
    const where = name ? { originName: name } : { originPersonaId: String(personaId) };
    const read = table => db(table).distinct('originUserId', 'originPersonaId').where(where).limit(5);
    const [players, history] = await Promise.all([read('players'), read('name_logs')]);
    const matches = new Map();
    for (const { originUserId, originPersonaId } of [...players, ...history]) {
        if (/^[1-9]\d{0,15}$/.test(originUserId) && /^[1-9]\d{0,15}$/.test(originPersonaId))
            matches.set(`${originUserId}/${originPersonaId}`, { originUserId, originPersonaId });
    }
    if (matches.size > 4) return null;

    const profiles = await Promise.all([...matches.values()].map(async ({ originUserId, originPersonaId }) => {
        try {
            const profile = await getEaPlayer({ userId: originUserId });
            if (profile.userId === originUserId && profile.personaId === originPersonaId &&
                (!name || profile.username.toLowerCase() === name.toLowerCase())) {
                return profile;
            }
        } catch (err) {
            if (!(err instanceof ServiceApiError && err.statusCode === 404)) throw err;
        }
        return null;
    }));
    const confirmed = profiles.filter(Boolean);
    return confirmed.length === 1 ? confirmed[0] : null;
}

export async function getEaPlayerByPersonaId(personaId) {
    try {
        return await getEaPlayer({ personaId });
    } catch (err) {
        if (!(err instanceof ServiceApiError && [404, 503].includes(err.statusCode))) throw err;
        const profile = await findRecordedEaPlayer({ personaId });
        if (profile) return profile;
        throw err;
    }
}
