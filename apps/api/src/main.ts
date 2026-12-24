import { runServer } from './server.js';

process.exitCode = await runServer({
  env: process.env,
  signals: process,
  stdout: process.stdout,
  stderr: process.stderr,
});
