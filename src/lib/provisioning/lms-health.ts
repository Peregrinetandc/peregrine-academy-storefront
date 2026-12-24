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

let cached: { at: number; ready: boolean } | null = null;
export function resetCourseCheckForTesting() { cached = null; }

/** Products that cannot be bought now: the configured list plus, on the live site, Course and Package while the LMS is not ready. */
export async function liveUnavailableSkus(fetchFn: typeof fetch = fetch, now = Date.now()): Promise<string[]> {
  const configured = unavailableSkus();
  if (!isLiveEnvironment() || COURSE_SKUS.every((s) => configured.includes(s))) return configured;
  if (!cached || now - cached.at > 60_000) {
    const lms = resolveServiceUrl('lms', process.env.LMS_API_URL);
    const check = lms.ok ? await courseSalesReady(lms.url, process.env.LMS_API_KEY, fetchFn, 2500) : { ready: false, reason: 'config' };
    if (!check.ready) console.error(`[lms-check] course sales paused: ${check.reason}`);
    cached = { at: now, ready: check.ready };
  }
  return cached.ready ? configured : [...new Set([...configured, ...COURSE_SKUS])];
}
