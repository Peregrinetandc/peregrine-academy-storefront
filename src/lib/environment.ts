/**
 * Deployment-environment guards for the storefront (no secrets in this file).
 *
 * Tiers:
 *  - production: the live deployment (Netlify CONTEXT=production, Vercel VERCEL_ENV=production).
 *  - staging:    any other hosted deployment (Netlify deploy previews / branch deploys, Vercel previews).
 *  - local:      a developer machine or the test suite.
 *
 * Hosted tiers fail closed on unsafe cross-environment configuration: production may only talk to
 * production services, and staging may never talk to production services or charge real money.
 */

import { BUILD_CONTEXT } from './build-context.ts';

export type DeploymentTier = 'production' | 'staging' | 'local';

type Env = Record<string, string | undefined>;

export const PRODUCTION_HOSTS = {
  storefront: ['peregrineacademy.in', 'www.peregrineacademy.in'],
  lms: ['learn.peregrineacademy.in'],
  reader: ['arabic.peregrineacademy.in'],
} as const;

const ALL_PRODUCTION_HOSTS = new Set<string>([
  ...PRODUCTION_HOSTS.storefront,
  ...PRODUCTION_HOSTS.lms,
  ...PRODUCTION_HOSTS.reader,
]);

const DEFAULT_PRODUCTION_URLS = {
  lms: 'https://learn.peregrineacademy.in',
  reader: 'https://arabic.peregrineacademy.in',
} as const;

/** Any hosted/serverless deployment (live or preview). Same signals the order API always used. */
export function isHostedEnvironment(env: Env = process.env): boolean {
  return Boolean(
    env.NODE_ENV === 'production' ||
    env.CONTEXT === 'production' ||
    env.CONTEXT === 'deploy-preview' ||
    env.CONTEXT === 'branch-deploy' ||
    env.NETLIFY === 'true' ||
    env.LAMBDA_TASK_ROOT ||
    env.AWS_LAMBDA_FUNCTION_NAME ||
    env.AWS_EXECUTION_ENV ||
    env.VERCEL === '1' ||
    env.STOREFRONT_REQUIRE_PERSISTENT_STORAGE === 'true' ||
    env.STOREFRONT_STORAGE_BACKEND === 'supabase'
  );
}

/** True only for the live deployment context, not Netlify/Vercel previews. */
export function isLiveEnvironment(env: Env = process.env): boolean {
  // The recorded build context applies only to the real runtime environment, not to injected test objects.
  const netlifyContext = (env.CONTEXT || (env === process.env ? BUILD_CONTEXT : '')).toLowerCase();
  if (netlifyContext) return netlifyContext === 'production';
  const vercelEnvironment = (env.VERCEL_ENV || '').toLowerCase();
  if (vercelEnvironment) return vercelEnvironment === 'production';
  return env.NODE_ENV === 'production';
}

export function deploymentTier(env: Env = process.env): DeploymentTier {
  if (isLiveEnvironment(env)) return 'production';
  if (isHostedEnvironment(env)) return 'staging';
  return 'local';
}

/** Value sent to the LMS and Reader so they can refuse cross-environment calls. */
export function environmentHeaderValue(env: Env = process.env): 'production' | 'staging' {
  return deploymentTier(env) === 'production' ? 'production' : 'staging';
}

export function hostOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function isProductionHost(url: string | undefined | null): boolean {
  const host = hostOf(url);
  return !!host && ALL_PRODUCTION_HOSTS.has(host);
}

export type ServiceUrlResult = { ok: true; url: string } | { ok: false; error: string };

/**
 * Resolves the base URL of the LMS or Reader for server-to-server calls and customer links.
 *  - production: configured value or the production default; must be the production host.
 *  - staging:    must be configured explicitly, https, and never a production host.
 *  - local:      configured value or the production default (tests and simulation use this).
 */
export function resolveServiceUrl(kind: 'lms' | 'reader', configured: string | undefined, env: Env = process.env): ServiceUrlResult {
  const tier = deploymentTier(env);
  const value = (configured || '').trim().replace(/\/+$/, '');
  if (tier === 'local') return { ok: true, url: value || DEFAULT_PRODUCTION_URLS[kind] };

  const candidate = value || (tier === 'production' ? DEFAULT_PRODUCTION_URLS[kind] : '');
  const label = kind === 'lms' ? 'LMS_API_URL' : 'READER_API_URL';
  if (!candidate) return { ok: false, error: `${label} must be set explicitly for a non-production deployment.` };
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: `${label} is not a valid URL.` };
  }
  if (url.protocol !== 'https:') return { ok: false, error: `${label} must use https.` };
  const host = url.hostname.toLowerCase();
  if (tier === 'production' && !(PRODUCTION_HOSTS[kind] as readonly string[]).includes(host)) {
    return { ok: false, error: `Production refuses a non-production ${label} (${host}).` };
  }
  if (tier === 'staging' && ALL_PRODUCTION_HOSTS.has(host)) {
    return { ok: false, error: `A non-production deployment refuses to call a production service via ${label} (${host}).` };
  }
  return { ok: true, url: candidate };
}

/**
 * Kill switch for new sales. Unset means enabled. Explicit true-like values enable; anything else
 * (false, 0, off, typos) pauses new checkouts. Verification, webhooks, reconciliation, recovery
 * and admin retry never consult this flag.
 */
export function salesEnabled(env: Env = process.env): boolean {
  const raw = env.STOREFRONT_SALES_ENABLED;
  if (raw === undefined || raw.trim() === '') return true;
  return ['true', '1', 'on', 'yes', 'enabled'].includes(raw.trim().toLowerCase());
}

/**
 * Per-product availability switch for NEW checkouts (e.g. while the LMS is down):
 * STOREFRONT_UNAVAILABLE_SKUS=SKU_LMS_SPOKEN_ARABIC,SKU_BUNDLE_ALL_IN_ONE. Unset = all available.
 * Existing orders, verification, webhooks, reconciliation, recovery and entitlements are never affected.
 */
export function unavailableSkus(env: Env = process.env): string[] {
  return (env.STOREFRONT_UNAVAILABLE_SKUS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export const PRODUCT_UNAVAILABLE_MESSAGE =
  'This course is temporarily unavailable for new purchases while we complete maintenance. You have not been charged. Existing learners keep full access. The Digital Arabic Reader is available now.';

export const SALES_PAUSED_MESSAGE =
  'New purchases are paused for a short while. Existing learners keep full access. For help with an earlier order, write to hello@peregrinehub.com. Please check back soon.';

/**
 * Server-side advertising conversions run only in production. Meta does NOT drop events sent with a test
 * code: they count like real ones. So a non-production deployment may send only with a test code AND only
 * to a separate test dataset, never to the live one.
 */
const LIVE_META_PIXEL_ID = '1155217400305990'; // public identifier
export function serverConversionsAllowed(env: Env = process.env): boolean {
  const tier = deploymentTier(env);
  if (tier === 'production') return true;
  if ((env.META_PIXEL_ID || env.NEXT_PUBLIC_META_PIXEL_ID) === LIVE_META_PIXEL_ID) return false;
  return Boolean(env.META_CAPI_TEST_EVENT_CODE && env.META_CAPI_TEST_EVENT_CODE.trim());
}

/**
 * Database hosts known to belong to production (public identifiers, not secrets). A non-production
 * deployment pointed at any of these is production-connected and must not process payments or
 * access changes. Extend with PEREGRINE_PRODUCTION_DB_HOSTS (comma-separated) in every context.
 */
export const KNOWN_PRODUCTION_DB_HOSTS = [
  'supabase.peregrinehub.com',          // LMS production (custom domain)
  'vcbtotnoanetsmiugvsg.supabase.co',   // Reader production
] as const;

export function productionDbHosts(env: Env = process.env): Set<string> {
  const extra = (env.PEREGRINE_PRODUCTION_DB_HOSTS || '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)
    .map((v) => hostOf(v.includes('://') ? v : `https://${v}`) || v);
  return new Set<string>([...KNOWN_PRODUCTION_DB_HOSTS, ...extra]);
}

export type IsolationCheck = { ok: true } | { ok: false; error: string };

/**
 * Previews/branch deploys are treated as production-connected unless they are explicitly declared
 * as staging (PEREGRINE_ENVIRONMENT=staging, set only in staging contexts) and their database is
 * not a known production database. Production rejects a mis-scoped non-production declaration.
 */
export function checkEnvironmentIsolation(env: Env = process.env, databaseUrl?: string): IsolationCheck {
  const tier = deploymentTier(env);
  const declared = (env.PEREGRINE_ENVIRONMENT || '').trim().toLowerCase();
  if (tier === 'production') {
    if (declared && declared !== 'production') {
      return { ok: false, error: `PEREGRINE_ENVIRONMENT=${declared} is set in the production deployment (variable scoped to the wrong context).` };
    }
    return { ok: true };
  }
  if (tier === 'staging') {
    if (declared !== 'staging') {
      return { ok: false, error: 'This preview/branch deployment is not declared as staging (PEREGRINE_ENVIRONMENT=staging). It is treated as production-connected: checkout and access changes are disabled.' };
    }
    const host = hostOf(databaseUrl);
    if (host && productionDbHosts(env).has(host)) {
      return { ok: false, error: `Staging is configured with a production database (${host}).` };
    }
    return { ok: true };
  }
  return { ok: true };
}

/** Public storefront URL used in customer emails. Staging never links to the production storefront. */
export function storefrontPublicUrl(env: Env = process.env): string {
  const tier = deploymentTier(env);
  const configured = (env.NEXT_PUBLIC_STOREFRONT_URL || '').trim().replace(/\/+$/, '');
  if (tier !== 'staging') return configured || 'https://www.peregrineacademy.in';
  if (configured && !isProductionHost(configured)) return configured;
  const deployUrl = (env.DEPLOY_PRIME_URL || env.DEPLOY_URL || (env.VERCEL_URL ? `https://${env.VERCEL_URL}` : '')).trim().replace(/\/+$/, '');
  return deployUrl && !isProductionHost(deployUrl) ? deployUrl : '';
}
