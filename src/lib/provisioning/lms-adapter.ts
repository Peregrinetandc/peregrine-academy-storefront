import { canSimulateProvisioning } from './runtime.ts';
import { environmentHeaderValue, resolveServiceUrl } from '../environment.ts';

/**
 * LMS Provisioning Adapter
 * 
 * Enrolls a customer into the Spoken Emirati Arabic Masterclass course
 * on https://learn.peregrineacademy.in
 * 
 * Course ID: 23c9297a-a4c2-4237-baa7-244646de1662
 * 
 * ARCHITECTURE NOTE:
 * LMS-Peregrine currently manages enrollments via public.enrollments in its Supabase database
 * and internal Razorpay verify routes. It currently lacks a public external server-to-server
 * enrollment endpoint. Before production launch, an authorized enrollment handler or
 * webhook receiver must be formally deployed on LMS-Peregrine.
 */

export interface LmsProvisioningParams {
  orderId: string;
  customerEmail: string;
  customerName?: string;
  courseId?: string;
  /** One year from the verified payment: the same date the Reader receives for a Package. */
  accessExpiresAt?: string;
  /** The order also contains the Reader (Package). The LMS uses it only to show "Continue Reading". */
  includesReader?: boolean;
}

export interface LmsProvisioningResult {
  success: boolean;
  enrollmentId?: string;
  /** The end date the LMS recorded. */
  accessExpiresAt?: string;
  courseUrl: string;
  message: string;
  error?: string;
}

export const SPOKEN_EMIRATI_COURSE_ID = '23c9297a-a4c2-4237-baa7-244646de1662';

export async function provisionLmsCourse(
  params: LmsProvisioningParams,
  options?: {
    lmsApiUrl?: string;
    lmsApiKey?: string;
    simulate?: boolean;
  }
): Promise<LmsProvisioningResult> {
  const courseId = params.courseId || SPOKEN_EMIRATI_COURSE_ID;
  // Environment-checked base URL: production -> production LMS only; staging -> configured
  // non-production LMS only (fails closed). Customer course links use the same base.
  const resolvedLms = resolveServiceUrl('lms', options?.lmsApiUrl || process.env.LMS_API_URL);
  const lmsApiUrl = resolvedLms.ok ? resolvedLms.url : '';
  const courseUrl = `${lmsApiUrl || 'https://learn.peregrineacademy.in'}/courses/${courseId}`;
  // Dedicated shared secret only. A Supabase service-role key is never forwarded to another service.
  const lmsApiKey = options?.lmsApiKey || process.env.LMS_API_KEY;

  // Simulation must be explicit and is never allowed in a hosted deployment.
  if (canSimulateProvisioning(options?.simulate)) {
    const mockEnrollmentId = `enr_${params.orderId.slice(0, 8)}_${Date.now().toString(36)}`;
    return {
      success: true,
      enrollmentId: mockEnrollmentId,
      courseUrl,
      message: `Enrolled ${params.customerEmail} in LMS Course (${courseId}) [Simulated]`
    };
  }

  if (!resolvedLms.ok) {
    return {
      success: false,
      courseUrl,
      message: 'LMS enrollment is not configured for this environment.',
      error: `${resolvedLms.error} Enrollment was not attempted.`
    };
  }

  if (!lmsApiKey) {
    return {
      success: false,
      courseUrl,
      message: 'LMS enrollment is not configured.',
      error: 'LMS_API_KEY is not configured; enrollment was not attempted.'
    };
  }

  try {
    const response = await fetch(`${lmsApiUrl}/api/bundles/enroll`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${lmsApiKey}`,
        'X-Peregrine-Environment': environmentHeaderValue()
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        order_id: params.orderId,
        email: params.customerEmail,
        name: params.customerName,
        course_id: courseId,
        ...(params.accessExpiresAt ? { access_expires_at: params.accessExpiresAt } : {}),
        ...(params.includesReader === undefined ? {} : { includes_reader: params.includesReader })
      })
    });

    if (!response.ok) {
      const errText = await response.text();
      return {
        success: false,
        courseUrl,
        message: 'LMS enrollment failed',
        error: `HTTP ${response.status}: ${errText}`
      };
    }

    const data = await response.json();
    if (data?.success !== true || typeof data.enrollment_id !== 'string' || !data.enrollment_id) {
      throw new Error('LMS did not confirm enrollment');
    }
    return {
      success: true,
      enrollmentId: data.enrollment_id,
      ...(typeof data.access_expires_at === 'string' ? { accessExpiresAt: new Date(data.access_expires_at).toISOString() } : {}),
      courseUrl,
      message: 'Successfully enrolled in LMS course'
    };
  } catch (err: any) {
    return {
      success: false,
      courseUrl,
      message: 'Network error communicating with LMS',
      error: err.message || String(err)
    };
  }
}
