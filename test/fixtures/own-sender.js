'use strict';
// A person's own machine for test/own-takeover-e2e.test.js: signs in as OpenVibe.Link does, beats every heartbeat_ms,
// and sends each place it is given from its feed with a real ffmpeg (-c copy). The test kills its whole process group,
// so it goes away without a word, its ffmpeg with it.
const crypto = require('crypto');
const { spawn } = require('child_process');
const { open } = require('../../server/own-seal');

const base = process.env.OWN_BASE;
const token = process.env.OWN_TOKEN;
const pair = crypto.generateKeyPairSync('x25519');
const running = new Map();

async function call(method, p, body) {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
}

(async () => {
    const reg = await call('POST', '/api/v1/own-machine/register', { seal_key: pair.publicKey.export({ format: 'jwk' }).x, name: process.env.OWN_NAME });
    if (reg.status !== 201) { console.log(`refused ${reg.status}`); process.exit(1); }
    const id = reg.body.machine.id;
    console.log(`ready ${id}`);
    for (;;) {
        const hb = await call('POST', `/api/v1/own-machine/${id}/heartbeat`);
        if (hb.status !== 200) { console.log(`let go ${hb.status}`); process.exit(1); }
        for (const o of hb.body.outputs) {
            const r = running.get(o.id);
            if (o.desired !== 'run' || (r && r.epoch !== o.epoch)) { if (r) r.proc.kill('SIGKILL'); running.delete(o.id); }
            if (o.desired !== 'run' || running.has(o.id)) continue;
            const key = open(o.sealed.stream_key, pair.privateKey, `${id}/${o.id}/${o.epoch}/stream_key`);
            const proc = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-headers', `Authorization: Bearer ${token}\r\n`, '-i', base + o.feed,
                '-c', 'copy', '-f', 'flv', `${o.destination.server_url}/${key}`], { stdio: 'ignore' });
            running.set(o.id, { proc, epoch: o.epoch });
            await call('POST', `/api/v1/own-machine/${id}/outputs/${o.id}/report`, { epoch: o.epoch, state: 'live' });
            console.log(`sending ${o.id}`);
        }
        await new Promise((r) => setTimeout(r, reg.body.heartbeat_ms));
    }
})();
