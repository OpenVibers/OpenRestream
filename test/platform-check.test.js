'use strict';
// destinations_platform_check after every migration: each migration that adds a platform drops the check and writes the
// whole list again, so one that forgets a platform an earlier one allowed (two built side by side, each from its own
// main) would refuse saving it, and break a database whose rows already have it. Here all migrations run, then a
// destination of every platform the store saves (server/store/outputs.js PLATFORMS) and of every platform any
// migration ever allowed (an older row, robotstreamer among them) is inserted.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { suite, tmpDir, testDb, ROOT } = require('./helpers');
const { PLATFORMS } = require('../server/store/outputs');

const t = suite('platform-check');
const DIR = path.join(ROOT, 'migrations');

/** Every platform a destinations_platform_check of any migration named. */
function everAllowed() {
    const names = new Set();
    for (const f of fs.readdirSync(DIR).filter((n) => n.endsWith('.sql')).sort()) {
        const sql = fs.readFileSync(path.join(DIR, f), 'utf8');
        for (const m of sql.matchAll(/destinations_platform_check\s+CHECK\s*\(\s*platform\s+IN\s*\(([^)]*)\)/gi)) {
            for (const q of m[1].matchAll(/'([^']+)'/g)) names.add(q[1]);
        }
    }
    return names;
}

t('after all migrations a destination of every platform saved now or ever allowed is taken', async () => {
    const older = everAllowed();
    assert.ok(older.has('robotstreamer') && older.has('rumble'), 'the migrations\' lists were read');
    const platforms = [...new Set([...PLATFORMS, ...older])];
    const { db } = await testDb(tmpDir());
    const now = Date.now();
    await db.prepare("INSERT INTO stream_definitions (id, owner_subject, created_at, updated_at) VALUES ('str_check', 'usr_check', ?, ?)").run(now, now);
    const refused = [];
    for (const p of platforms) {
        try {
            await db.prepare("INSERT INTO destinations (id, definition_id, platform, server_url, created_at, updated_at) VALUES (?, 'str_check', ?, 'rtmp://example.com/live', ?, ?)")
                .run(`dst_${p}`, p, now, now);
        } catch (err) {
            refused.push(`${p}: ${err.message}`);
        }
    }
    assert.deepStrictEqual(refused, [], 'the last migration\'s destinations_platform_check names every platform');
    const saved = (await db.prepare("SELECT platform FROM destinations WHERE definition_id = 'str_check'").all()).map((r) => r.platform).sort();
    assert.deepStrictEqual(saved, [...platforms].sort());
    await assert.rejects(db.prepare("INSERT INTO destinations (id, definition_id, platform, server_url, created_at, updated_at) VALUES ('dst_x', 'str_check', 'nowhere', 'rtmp://example.com/live', ?, ?)").run(now, now),
        /destinations_platform_check|check constraint/i, 'a platform nobody allows is still refused');
});

t.run();
