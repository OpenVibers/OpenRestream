'use strict';
// A stream linked to OpenVibe Live before Live named the user (12-01: the owner's robot; Bot's stream got only its
// live:managed_stream ref) records with no owner, so no channel lists its recordings. ensureUserRef binds again
// (idempotent on Live's side), keeps the user as the live:user ref, and recordings ask it before Media files a VOD.
const assert = require('assert');
const { createLiveLink } = require('../server/live-link');

(async () => {
    const added = [];
    const store = { definitions: { addRef: async (id, ref) => { added.push({ id, ...ref }); }, update: async () => {} } };
    const config = { oauth: { clientId: 'openre', clientSecret: 'x' }, networkInternalUrl: 'http://net.test', drill: false };
    let answer = { managed_stream_id: 265, user_id: 1, channel_url: 'https://openvibe.live/@alex', created: false };
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
        if (String(url).endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 't', token_type: 'Bearer', expires_in: 300 }), { status: 200 });
        calls.push(JSON.parse(opts.body));
        return new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const link = createLiveLink({ store, config, env: {}, fetchImpl, log: { warn() {} } });
    const robot = { id: 'std_ROBOT', owner_subject: 'usr_01ALEX', title: 'Adeept', protocols: ['webrtc'],
        external_refs: [{ service: 'bot', type: 'robot', id: 'rob_1' }, { service: 'live', type: 'managed_stream', id: '265' }] };

    assert.strictEqual(await link.ensureUserRef(robot), 1, 'Live names the user of the slot this stream already has');
    assert.deepStrictEqual(added, [{ id: 'std_ROBOT', service: 'live', type: 'user', id: '1', label: null }]);
    assert.strictEqual(calls[0].openre_stream_id, 'std_ROBOT');

    const named = { ...robot, external_refs: [...robot.external_refs, { service: 'live', type: 'user', id: '1' }] };
    assert.strictEqual(await link.ensureUserRef(named), 1, 'already named: Live is not asked');
    assert.strictEqual(calls.length, 1);

    assert.strictEqual(await link.ensureUserRef({ ...robot, external_refs: [{ service: 'bot', type: 'robot', id: 'rob_1' }] }), null, 'not linked to Live: nobody to name');
    answer = { managed_stream_id: 999, user_id: 1, created: true };
    assert.strictEqual(await link.ensureUserRef(robot), null, 'Live answered with another slot: not this stream owner');
    answer = { managed_stream_id: 265, created: false };
    assert.strictEqual(await link.ensureUserRef(robot), null, 'an older Live that names nobody: nothing kept');
    assert.strictEqual(added.length, 1);

    const off = createLiveLink({ store, config: { ...config, oauth: {} }, env: {}, fetchImpl, log: { warn() {} } });
    assert.strictEqual(await off.ensureUserRef(robot), null, 'linking off: no call');
    console.log('live-link user: a linked stream\'s recordings are filed under its Live user');
})().catch((e) => { console.error(e); process.exit(1); });
