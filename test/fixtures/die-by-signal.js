'use strict';
// Preloaded with NODE_OPTIONS=--require by test/api-restart.test.js: the process is killed by a signal before it
// listens, so it ends with no exit code at all (exitCode null, signalCode SIGKILL).
process.kill(process.pid, 'SIGKILL');
