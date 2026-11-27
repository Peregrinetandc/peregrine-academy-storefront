import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleResendAccess, setOrderRepositoryForTesting, RECOVERY_UNAVAILABLE_MESSAGE } from '../src/api/orders.ts';
import api, { handler as lambda } from '../netlify/functions/api.ts';

const original = { ...process.env };
afterEach(() => { process.env = { ...original }; setOrderRepositoryForTesting(null); });
const noEmail = () => { for (const k of ['EMAIL_PROVIDER', 'RESEND_API_KEY', 'EMAIL_FROM']) delete process.env[k]; };
const withEmail = () => Object.assign(process.env, { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'test', EMAIL_FROM: 'a@example.test' });

test('without an email provider nothing is looked up and no send is claimed', async () => {
  noEmail();
  let lookups = 0;
  setOrderRepositoryForTesting({ findPaidOrdersByEmail: async () => { lookups++; return []; } });
  for (const email of ['buyer@example.test', 'nobody@example.test', 'bad']) {
    const r = await handleResendAccess({ email });
    assert.deepEqual([r.success, r.code, r.message], [false, 'RECOVERY_UNAVAILABLE', RECOVERY_UNAVAILABLE_MESSAGE]);
  }
  assert.equal(lookups, 0);
});

test('both Netlify handler forms answer 503 when email is missing or the database fails', async () => {
  const event = { httpMethod: 'POST', path: '/api/order/resend-access', headers: {}, body: '{"email":"buyer@example.test"}' };
  const request = () => new Request('https://peregrineacademy.in/api/order/resend-access', { method: 'POST', body: event.body });
  noEmail();
  assert.equal((await lambda(event, {})).statusCode, 503);
  assert.equal((await api(request(), {})).status, 503);
  withEmail();
  setOrderRepositoryForTesting({ findPaidOrdersByEmail: async () => { throw new Error('down'); } });
  const r = await lambda(event, {});
  assert.equal(r.statusCode, 503);
  assert.doesNotMatch(r.body, /have sent the access/);
  assert.equal((await api(request(), {})).status, 503);
});

test('with a provider the answer promises only to send', async () => {
  withEmail();
  setOrderRepositoryForTesting({ findPaidOrdersByEmail: async () => [] });
  const r = await handleResendAccess({ email: 'nobody@example.test' });
  assert.equal(r.success, true);
  assert.doesNotMatch(r.message, /have sent/);
});

test('the production (event) handler exposes the protected support routes', async () => {
  for (const path of ['/api/admin/reconcile-pending', '/api/admin/retry']) {
    const r = await lambda({ httpMethod: 'POST', path, headers: {}, body: '{}' }, {});
    assert.equal(r.statusCode, 401, path);
  }
});
