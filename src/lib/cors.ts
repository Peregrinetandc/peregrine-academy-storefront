const DEFAULT_ALLOWED_ORIGINS = new Set([
  'https://peregrineacademy.in',
  'https://www.peregrineacademy.in',
])

export function isAllowedStorefrontOrigin(origin: string | null | undefined): boolean {
  if (!origin) return true
  try {
    const parsed = new URL(origin)
    if (parsed.origin !== origin) return false

    if (DEFAULT_ALLOWED_ORIGINS.has(origin)) return true
    const configured = (process.env.STOREFRONT_ALLOWED_ORIGINS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
    if (configured.includes(origin)) return true

    if (process.env.NODE_ENV !== 'production' && parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) return true
  } catch {
    return false
  }
  return false
}

export function storefrontCorsHeaders(origin: string | null | undefined): Record<string, string> {
  const headers: Record<string, string> = { Vary: 'Origin' }
  if (!origin || !isAllowedStorefrontOrigin(origin)) return headers
  return {
    ...headers,
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Razorpay-Signature',
  }
}
