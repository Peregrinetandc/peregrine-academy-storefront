import { SPOKEN_EMIRATI_COURSE_ID } from './lms-adapter.ts';

/**
 * True only when the public course page answers 200 now. That page is rendered by the LMS app from its
 * database, so it fails when the server, the proxy or the database is down. It does not prove that sign-in,
 * lesson playback or enrolment work: those need the manual checks in docs/YEAR_END_OFFER_CONFIG.md.
 */
export async function courseIsReachable(lmsUrl: string, fetchFn: typeof fetch = fetch, timeoutMs = 4000): Promise<boolean> {
  try {
    const res = await fetchFn(`${lmsUrl}/courses/${SPOKEN_EMIRATI_COURSE_ID}`, {
      method: 'GET', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs)
    });
    return res.status === 200;
  } catch {
    return false;
  }
}
