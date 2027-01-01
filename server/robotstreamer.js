'use strict';
/**
 * RobotStreamer as a destination (01-01, the owner: "restream support within openre.stream … no chat relay"). A robot
 * is reached by its id and the account's RobotStreamer token, as OpenVibe.Live asked for them. This file makes the one
 * check of the pair when a destination is saved, as Live's validateConfiguration did (00cd997f):
 *
 *   1. POST /v1/robot_page_load { token, robot_id }: RobotStreamer accepts the pair and names the robot's owner.
 *   2. POST /v1/get_user_settings { user_name, token }: the token really is that owner's (the page alone does not
 *      prove it), and the robot is on its list.
 *
 * Only the answer's yes or no is used: the page's chat and control addresses, viewers, names and the account's
 * settings are read for nothing and kept nowhere. No chat socket is ever opened. Both calls share one bucket of 30 a
 * minute for every person (Live's rs-outbound-cap), so a busy hour cannot pound robotstreamer.com, and one owner (the
 * stream's owner_subject) has at most 10 of them, so one account cannot use the minute up for everyone. The token goes
 * in the request body only (RobotStreamer's own way), never in a log line or an error; errors are plain words of ours,
 * never RobotStreamer's text. A test names a fake RobotStreamer on 127.0.0.1 (config.outputs.robotstreamerApi); under
 * NODE_ENV=test any other address is refused before anything is sent.
 */
const PAGE = 'https://robotstreamer.com';
const WINDOW_MS = 60 * 1000;
const MAX_CALLS = 30;
// One owner's share of the minute's calls, so one account's saves cannot leave every other account "busy".
const MAX_CALLS_EACH = 10;
const ROBOT_ID_RE = /^[1-9]\d{0,11}$/;

const SAID = {
    refused: 'RobotStreamer did not accept this robot id and token. Copy both again from your robot page.',
    notYours: 'This robot is not on the RobotStreamer account of this token.',
    busy: 'RobotStreamer is asked too often right now. Try again in a minute.',
    down: 'RobotStreamer did not answer. Try again in a minute.',
};

class RobotStreamerRefusal extends Error {
    constructor(said, status) { super(SAID[said]); this.said = said; this.status = status; }
}

const accepted = (a) => a != null && typeof a === 'object' && !Array.isArray(a)
    && (!Object.hasOwn(a, 'status') || a.status === true || a.status === 'ok')
    && (!a.error || (Array.isArray(a.error) && !a.error.length));

function createRobotStreamer({ config, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
    const origin = new URL(config.outputs.robotstreamerApi);
    const calls = [];
    const callsOf = new Map();

    async function post(path, body, owner) {
        if (config.nodeEnv === 'test' && origin.hostname !== '127.0.0.1') throw new Error('tests reach only a fake RobotStreamer on 127.0.0.1');
        const t = now();
        while (calls.length && t - calls[0] >= WINDOW_MS) calls.shift();
        for (const [who, list] of callsOf) {
            while (list.length && t - list[0] >= WINDOW_MS) list.shift();
            if (!list.length) callsOf.delete(who);
        }
        const mine = callsOf.get(owner) || [];
        if (calls.length >= MAX_CALLS || mine.length >= MAX_CALLS_EACH) throw new RobotStreamerRefusal('busy', 503);
        calls.push(t);
        mine.push(t);
        callsOf.set(owner, mine);
        let res;
        try {
            res = await fetchImpl(new URL(path, origin), {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), body: JSON.stringify(body),
                headers: { 'Content-Type': 'application/json', Origin: PAGE, Referer: `${PAGE}/`, 'User-Agent': 'OpenRe.Stream' },
            });
        } catch { throw new RobotStreamerRefusal('down', 503); }
        if (res.status === 401 || res.status === 403) throw new RobotStreamerRefusal('refused', 400);
        if (!res.ok) throw new RobotStreamerRefusal('down', 503);
        try { return await res.json(); } catch { throw new RobotStreamerRefusal('down', 503); }
    }

    /** Resolves when RobotStreamer accepts the robot id and token as one account's; throws a RobotStreamerRefusal. */
    async function check({ robotId, token, owner = '' }) {
        const id = String(robotId || '');
        if (!ROBOT_ID_RE.test(id) || !token) throw new RobotStreamerRefusal('refused', 400);
        const page = await post('/v1/robot_page_load', { token, robot_id: id, referrer: `${PAGE}/robot/${id}` }, owner);
        const name = accepted(page) && page.title_data && typeof page.title_data.owner_name === 'string' ? page.title_data.owner_name.trim() : '';
        if (!name) throw new RobotStreamerRefusal('refused', 400);
        const settings = await post('/v1/get_user_settings', { user_name: name, token }, owner);
        if (!accepted(settings) || !Array.isArray(settings.robots)) throw new RobotStreamerRefusal('refused', 400);
        const listed = settings.robots.some((r) => {
            let robot = r;
            if (typeof r === 'string') { try { robot = JSON.parse(r); } catch { return false; } }
            return robot != null && String(robot.robot_id ?? '') === id;
        });
        if (!listed) throw new RobotStreamerRefusal('notYours', 400);
    }

    return { check };
}

/** The robot's own page, which the destination shows as its address (never a media target). */
const robotPage = (robotId) => `${PAGE}/robot/${robotId}`;

module.exports = { createRobotStreamer, RobotStreamerRefusal, robotPage, ROBOT_ID_RE, SAID, MAX_CALLS, MAX_CALLS_EACH };
