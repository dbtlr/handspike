import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';

// Record every write, including duplicates. A read returns all entries for this service.
appendFileSync('registrations', '');
const registry = createServer(async (request, response) => {
  if (request.url !== '/services/pilot') {
    response.writeHead(404).end();
    return;
  }
  if (request.method === 'POST') {
    let value = '';
    for await (const chunk of request) {
      value += chunk;
    }
    appendFileSync('registrations', `${value}\n`);
  }
  response.end(readFileSync('registrations'));
});
registry.listen(Number(process.argv[2]), '127.0.0.1', () => console.log(registry.address().port));
