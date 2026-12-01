'use strict';
// A WHIP publisher gets live thumbnails like a browser broadcaster (11-30: a robot's camera on its owner's Live channel
// had no picture and no AI description; the grabber only started from the /b/ signaling socket's admission).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'workers', 'webrtc.js'), 'utf8');
const whipStart = src.indexOf('watchMedia(sess, resourceId, transport);');
assert.ok(whipStart > 0, 'the WHIP answer path sets up its session');
const after = src.slice(whipStart, whipStart + 400);
assert.ok(after.includes('startThumbnails(sess);'), 'and starts the thumbnail grabber for it');
assert.ok(/admit: async \(key\) => \{[\s\S]{0,300}startThumbnails\(sess\);/.test(src), 'a browser broadcaster still gets them');
console.log('whip-thumbnails: WHIP and browser sessions both get live thumbnails');
