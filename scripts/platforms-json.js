#!/usr/bin/env node
'use strict';
/**
 * Writes the one list of platforms (GET /api/v1/platforms, with every setting off) as JSON, for the copy that
 * openvibe-sdk/platforms carries so a site never waits for OpenRestream:
 *
 *   node scripts/platforms-json.js                   # to stdout
 *   node scripts/platforms-json.js platforms.json    # to a file
 *
 * The same document the API answers without ?can=, plus a final newline.
 */
const fs = require('fs');
const { platformsDocument } = require('../server/platforms');

const text = `${JSON.stringify(platformsDocument({}))}\n`;
const out = process.argv[2];
if (out) fs.writeFileSync(out, text);
else process.stdout.write(text);
