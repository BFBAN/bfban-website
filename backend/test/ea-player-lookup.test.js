import assert from 'node:assert/strict';
import test from 'node:test';
import {lookupBfvRobotPlayer} from '../services/eaAPI/bfvrobot-player.js';

const player = {name: 'Sample-Player', userId: 20, personaId: 10};
const profile = {username: player.name, userId: '20', personaId: '10'};
const success = (data = player) => async () => ({
    statusCode: 200,
    body: {success: 1, code: 'player.success', data},
});

test('EA confirms an exact nickname case-insensitively and supplies the canonical name', async () => {
    const result = await lookupBfvRobotPlayer({name: 'sample-player'}, id => {
        assert.equal(id, '20');
        return profile;
    }, success());
    assert.deepEqual(result, profile);
});

test('persona lookup uses the EA profile even after a rename', async () => {
    const renamed = {...profile, username: 'New-Name'};
    assert.deepEqual(await lookupBfvRobotPlayer({personaId: '10'}, () => renamed, success()), renamed);
    assert.equal(await lookupBfvRobotPlayer({name: player.name}, () => renamed, success()), null);
});

test('a mismatching account or persona cannot be returned for reporting', async () => {
    await assert.rejects(lookupBfvRobotPlayer({name: player.name}, () => ({...profile, personaId: '11'}), success()),
        /did not match EA/);
    await assert.rejects(lookupBfvRobotPlayer({personaId: '11'}, () => assert.fail(), success()), /unavailable/);
    await assert.rejects(lookupBfvRobotPlayer({name: 'Similar-Player'}, () => assert.fail(), success()), /unavailable/);
});

test('a verified upstream absence is distinct from a service outage', async () => {
    const request = statusCode => async () => ({statusCode, body: {code: 'player.not_found'}});
    assert.equal(await lookupBfvRobotPlayer({name: player.name}, () => assert.fail(), request(404)), null);
    await assert.rejects(lookupBfvRobotPlayer({name: player.name}, () => assert.fail(), request(503)), /unavailable/);
});
