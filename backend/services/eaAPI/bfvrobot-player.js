import got from 'got';

export function exactEaName(playerName, requestedName) {
    return typeof playerName === 'string' && playerName.toLowerCase() === requestedName.toLowerCase();
}

function validId(value) {
    return ['string', 'number'].includes(typeof value) &&
        /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}

export async function lookupBfvRobotPlayer(query, getEaProfile, request = got) {
    const response = await request('https://api.bfvrobot.net/api/v2/bfv/player', {
        searchParams: query,
        timeout: {request: 5000},
        retry: {limit: 0},
        throwHttpErrors: false,
        followRedirect: false,
        responseType: 'json',
    });
    if (response.statusCode === 404 && ['player.not_found', 'player.notFound'].includes(response.body?.code))
        return null;

    const result = response.body?.data;
    if (response.statusCode !== 200 || response.body?.success !== 1 ||
        response.body.code !== 'player.success' || !validId(result?.userId) ||
        !validId(result?.personaId) || typeof result.name !== 'string' || !result.name.trim() ||
        (query.name && !exactEaName(result.name, query.name)) ||
        (query.personaId && String(result.personaId) !== String(query.personaId)))
        throw new Error('BFVROBOT player identity unavailable');

    // Confirm the stable account/persona pair and use EA's current public name.
    const profile = await getEaProfile(String(result.userId));
    if (String(profile.userId) !== String(result.userId) ||
        String(profile.personaId) !== String(result.personaId) ||
        typeof profile.username !== 'string' || !profile.username.trim())
        throw new Error('BFVROBOT player identity did not match EA');
    if (query.name && !exactEaName(profile.username, query.name)) return null;
    return profile;
}
