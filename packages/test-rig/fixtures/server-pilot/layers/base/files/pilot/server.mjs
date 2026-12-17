import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

// The service loads the release only at startup.
const release = readFileSync(new URL('version', import.meta.url), 'utf8').trim();
const info = JSON.stringify({ pid: process.pid, runtime: process.version, uid: process.getuid() });
const service = createServer((request, response) => {
  response.end(request.url === '/info' ? info : release);
});
service.listen(Number(process.argv[2]), '127.0.0.1', () => console.log(service.address().port));
