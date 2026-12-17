// /api/offer must answer on BOTH Netlify entry points: production runs the legacy (runtime v1) `handler` export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import netlifyHandler, { handler as netlifyV1Handler } from '../netlify/functions/api.ts';

test('legacy handler serves /api/offer (inactive offer reveals nothing)', async () => {
  const saved = process.env.WALD_OFFER_ENABLED; delete process.env.WALD_OFFER_ENABLED;
  try {
    for (const path of ['/api/offer', '/.netlify/functions/api/offer']) {
      const res = await netlifyV1Handler({ httpMethod: 'GET', path, rawUrl: `https://peregrineacademy.in${path}?offer=WALD2026`, queryStringParameters: { offer: 'WALD2026' }, headers: {} }, {});
      assert.equal(res.statusCode, 200, path);
      assert.deepEqual(JSON.parse(res.body), { active: false });
    }
  } finally { if (saved !== undefined) process.env.WALD_OFFER_ENABLED = saved; }
});
test('modern handler serves /api/offer too', async () => {
  const res = await netlifyHandler(new Request('https://peregrineacademy.in/api/offer?offer=WALD2026'), {});
  assert.equal(res.status, 200);
  assert.equal((await res.json()).active, false);
});
