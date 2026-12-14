import { Hono } from 'hono';
import { expect, test } from 'vite-plus/test';

import { buildPath, buildsRoute } from './paths.js';

test('the build download path encodes each part, and its route reads them back', async () => {
  const app = new Hono();
  app.get(buildsRoute, (context) => context.json(context.req.param()));
  const path = buildPath('linux x/64', 'agent?');
  expect(path).toBe('/api/v1/builds/linux%20x%2F64/agent%3F');
  const response = await app.request(path);
  expect(await response.json()).toEqual({ program: 'agent?', target: 'linux x/64' });
});
