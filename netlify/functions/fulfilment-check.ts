import { fulfilmentCheckAllowed, runFulfilmentCheck, runRefundCheck } from '../../src/lib/fulfilment-check.ts';
import { resolveProvisioningOptions } from '../../src/api/orders.ts';

/** POST /.netlify/functions/fulfilment-check with the x-fulfilment-check code; add ?step=refund to remove the access again. Answers 404 while switched off. */
export default async function handler(req: Request) {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const code = req.headers.get('x-fulfilment-check');
  const email = req.method === 'POST' ? fulfilmentCheckAllowed(code) : null;
  if (!email) return json(404, { error: 'Not found' });
  try {
    const run = new URL(req.url).searchParams.get('step') === 'refund' ? runRefundCheck : runFulfilmentCheck;
    const result = await run(String(code), email, resolveProvisioningOptions());
    console.log(`[fulfilment-check] order=${result.orderNumber} passed=${result.passed}`);
    return json(200, result);
  } catch (err: any) {
    console.error(`[fulfilment-check] failed: ${err?.message || 'error'}`);
    return json(500, { error: String(err?.message || 'check failed').slice(0, 200) });
  }
}
