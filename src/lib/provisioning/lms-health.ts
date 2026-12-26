import { environmentHeaderValue, isLiveEnvironment, resolveServiceUrl, unavailableSkus } from '../environment.ts';
import { SPOKEN_EMIRATI_COURSE_ID } from './lms-adapter.ts';

const COURSE_SKUS = ['SKU_LMS_SPOKEN_ARABIC', 'SKU_BUNDLE_ALL_IN_ONE'];

/**
 * True only when the LMS can take an enrolment now:
 *  - the course page answers 200 (server, proxy and database are up), and
 *  - the enrolment endpoint accepts our key. An empty request is refused with 400 after the key is checked
 *    and before anything is read or written, so nobody is enrolled. 401 = wrong key, 404 = wrong LMS version.
 */
export async function courseSalesReady(
  lmsUrl: string, lmsApiKey: string | undefined, fetchFn: typeof fetch = fetch, timeoutMs = 4000
): Promise<{ ready: boolean; reason: string }> {
  if (!lmsApiKey) return { ready: false, reason: 'no_key' };
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const [page, enrol] = await Promise.all([
      fetchFn(`${lmsUrl}/courses/${SPOKEN_EMIRATI_COURSE_ID}`, { method: 'GET', redirect: 'manual', signal }),
      fetchFn(`${lmsUrl}/api/bundles/enroll`, {
        method: 'POST', redirect: 'manual', signal, body: '{}',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lmsApiKey}`, 'X-Peregrine-Environment': environmentHeaderValue() }
      })
    ]);
    if (page.status !== 200) return { ready: false, reason: `course_page_${page.status}` };
    const answer = enrol.status === 400 ? await enrol.text() : '';
    if (!answer.includes('order_id')) return { ready: false, reason: `enrol_${enrol.status}` };
    return { ready: true, reason: 'ok' };
  } catch (err: any) {
    return { ready: false, reason: err?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

const CHECK_TIMEOUT_MS = 2500;
/** A brief stall, not a wrong key or a missing endpoint. */
const isTransient = (reason: string) => reason === 'timeout' || reason === 'unreachable' || /_5\d\d$/.test(reason);

/**
 * The one rule for "can the Course be sold now", used by the status page, the offer prices and order creation.
 * One slow or dropped answer is checked again before anything is closed, so a blip cannot hide products
 * on the page while checkout would still accept them. A real outage fails both checks and still closes sales.
 */
export async function confirmCourseSalesReady(lmsUrl: string, lmsApiKey: string | undefined, fetchFn: typeof fetch = fetch): Promise<{ ready: boolean; reason: string }> {
  const first = await courseSalesReady(lmsUrl, lmsApiKey, fetchFn, CHECK_TIMEOUT_MS);
  return first.ready || !isTransient(first.reason) ? first : courseSalesReady(lmsUrl, lmsApiKey, fetchFn, CHECK_TIMEOUT_MS);
}

/** "Open" is remembered for a minute; "closed" only briefly, so sales reopen as soon as the course platform is back. */
const OPEN_FOR_MS = 60_000, CLOSED_FOR_MS = 5_000;
let cached: { at: number; ready: boolean } | null = null;
let checking: Promise<boolean> | null = null;
export function resetCourseCheckForTesting() { cached = null; checking = null; }

async function courseReadyNow(fetchFn: typeof fetch, now: number): Promise<boolean> {
  if (cached && now - cached.at <= (cached.ready ? OPEN_FOR_MS : CLOSED_FOR_MS)) return cached.ready;
  // Requests arriving together share one check.
  checking ??= (async () => {
    const lms = resolveServiceUrl('lms', process.env.LMS_API_URL);
    const check = lms.ok ? await confirmCourseSalesReady(lms.url, process.env.LMS_API_KEY, fetchFn) : { ready: false, reason: 'config' };
    if (!check.ready) console.error(`[lms-check] course sales paused: ${check.reason}`);
    cached = { at: now, ready: check.ready };
    return check.ready;
  })().finally(() => { checking = null; });
  return checking;
}

/** Why a product cannot be bought: closed by the owner's setting, or the course platform is not answering. */
export type UnavailableReason = 'setting' | 'course_platform';

/** Products that cannot be bought now, with the reason: the configured list plus, on the live site, Course and Package while the LMS is not ready. */
export async function liveUnavailability(fetchFn: typeof fetch = fetch, now = Date.now()): Promise<Record<string, UnavailableReason>> {
  const out: Record<string, UnavailableReason> = Object.fromEntries(unavailableSkus().map((sku) => [sku, 'setting' as const]));
  if (!isLiveEnvironment() || COURSE_SKUS.every((s) => s in out)) return out;
  if (!(await courseReadyNow(fetchFn, now))) for (const sku of COURSE_SKUS) out[sku] ??= 'course_platform';
  return out;
}

export async function liveUnavailableSkus(fetchFn: typeof fetch = fetch, now = Date.now()): Promise<string[]> {
  return Object.keys(await liveUnavailability(fetchFn, now));
}
