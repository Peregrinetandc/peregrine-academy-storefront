(function () {
  const CONSENT_KEY = 'pa_measurement_consent_v1';
  const ATTRIBUTION_KEY = 'pa_campaign_attribution_v1';
  const PURCHASE_PREFIX = 'pa_purchase_sent_';
  const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content?.trim() || '';
  let consent = '';
  let analyticsId = '';
  let initialized = false;

  try {
    consent = localStorage.getItem(CONSENT_KEY) || '';
  } catch (_) {
    consent = '';
  }

  const CAMPAIGN_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
  // A random enquiry reference (not a person): shown in the WhatsApp message and carried by the payment link we send back.
  const LEAD_REF = /^[A-HJ-NP-Z2-9]{6}$/;
  const CLICK_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid'];

  function cookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  // Campaign parameters (utm_*) and the landing page are first-party, non-identifying and are kept
  // for our own sales/ROAS reporting regardless of consent. Advertising click IDs and Meta browser
  // IDs (fbp/fbc) are only read and stored after the visitor allows measurement.
  function readAttribution() {
    try {
      const current = new URLSearchParams(window.location.search);
      const stored = JSON.parse(sessionStorage.getItem(ATTRIBUTION_KEY) || '{}');
      const attribution = { ...stored };
      const keys = consent === 'granted' ? CAMPAIGN_KEYS.concat(CLICK_ID_KEYS) : CAMPAIGN_KEYS;
      for (const key of keys) {
        const value = current.get(key);
        if (value && !attribution[key]) attribution[key] = value.slice(0, 200);
      }
      const lead = (current.get('lead') || '').toUpperCase();
      if (LEAD_REF.test(lead)) attribution.lead_ref = lead;
      if (!attribution.landing_page) attribution.landing_page = (window.location.origin + window.location.pathname).slice(0, 200);
      if (consent === 'granted') {
        if (attribution.fbclid && !attribution.fbc) attribution.fbc = 'fb.1.' + Date.now() + '.' + attribution.fbclid;
        const fbp = cookie('_fbp');
        if (fbp) attribution.fbp = fbp;
      } else {
        for (const key of CLICK_ID_KEYS.concat(['fbc', 'fbp'])) delete attribution[key];
      }
      sessionStorage.setItem(ATTRIBUTION_KEY, JSON.stringify(attribution));
      return { ...attribution, consent: consent || 'unset' };
    } catch (_) {
      return { consent: consent || 'unset' };
    }
  }

  function campaignOnly(attribution) {
    const out = {};
    for (const key of CAMPAIGN_KEYS) if (attribution && attribution[key]) out[key] = attribution[key];
    return out;
  }

  function loadScript(src) {
    const script = document.createElement('script');
    script.async = true;
    script.src = src;
    document.head.appendChild(script);
  }

  function initMetaPixel() {
    const pixelId = meta('meta-pixel-id');
    if (!pixelId || window.fbq) return;
    (function (f, b, e, v, n, t, s) {
      if (f.fbq) return;
      n = f.fbq = function () {
        n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
      };
      if (!f._fbq) f._fbq = n;
      n.push = n;
      n.loaded = true;
      n.version = '2.0';
      n.queue = [];
      t = b.createElement(e);
      t.async = true;
      t.src = v;
      s = b.getElementsByTagName(e)[0];
      s.parentNode.insertBefore(t, s);
    })(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', pixelId);
  }

  function initGoogleTags() {
    const gaId = meta('google-analytics-id');
    const adsId = meta('google-ads-conversion-id');
    analyticsId = gaId || adsId;
    if (!analyticsId) return;
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    window.gtag('consent', 'default', {
      ad_storage: 'denied',
      analytics_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied'
    });
    window.gtag('consent', 'update', {
      ad_storage: 'granted',
      analytics_storage: 'granted',
      ad_user_data: 'granted',
      ad_personalization: 'granted'
    });
    window.gtag('js', new Date());
    if (gaId) window.gtag('config', gaId, { send_page_view: false });
    if (adsId && adsId !== gaId) window.gtag('config', adsId);
    loadScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(analyticsId)}`);
  }

  function initOpenAiPixel() {
    const pixelId = meta('openai-ads-pixel-id');
    if (!pixelId || window.oaiq) return;
    window.oaiq = function () {
      (window.oaiq.q = window.oaiq.q || []).push(arguments);
    };
    window.oaiq('consent', true);
    window.oaiq('init', { pixelId });
    loadScript('https://bzrcdn.openai.com/sdk/oaiq.min.js');
  }

  function startMeasurement() {
    if (consent !== 'granted') return;
    initMetaPixel();
    initGoogleTags();
    initOpenAiPixel();
    if (initialized) return;
    initialized = true;
    const attribution = readAttribution();
    if (window.fbq) window.fbq('track', 'PageView');
    if (window.gtag && analyticsId) window.gtag('event', 'page_view', { page_location: window.location.href });
    if (window.oaiq) window.oaiq('measure', 'page_viewed', {
      type: 'contents',
      contents: [{ id: window.location.pathname, name: document.title, content_type: 'page' }]
    });
    // ViewContent needs the product the page shows; the page script sets it after this file runs.
    const viewCurrent = () => { if (window.paCurrentProduct) window.paTrack('view_item', window.paCurrentProduct, null, attribution); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', viewCurrent);
    else viewCurrent();
  }

  const viewedSkus = new Set(); // one ViewContent per product per page load
  let activeCheckout = null;
  let purchaseCompleted = false;
  let abandonSent = false;

  function deviceType() {
    try {
      return window.innerWidth && window.innerWidth < 768 ? 'mobile' : 'desktop';
    } catch (_) {
      return 'desktop';
    }
  }

  function productItem(product) {
    if (!product) return [];
    return [{ item_id: product.sku, item_name: product.name, price: Number(product.priceInr) || 0, quantity: 1 }];
  }

  // Owner acceptance tests (code saved by /owner-uat in this tab, or a PRGN-UAT- order) are never measured.
  function isOwnerTest(order) {
    if (/^PRGN-UAT-/i.test(order?.orderNumber || '')) return true;
    try { return Boolean(sessionStorage.getItem('peregrineOwnerUat')); } catch (_) { return false; }
  }

  function track(eventName, product, order, attributionOverride) {
    if (consent !== 'granted') return;
    if (isOwnerTest(order)) return;
    if (eventName === 'view_item') {
      if (!product || !product.sku || viewedSkus.has(product.sku)) return;
      viewedSkus.add(product.sku);
    }
    const attribution = attributionOverride || readAttribution();
    const sku = product?.sku || order?.sku || '';
    const name = product?.name || order?.items?.[0]?.name || '';
    const value = Number(product?.priceInr ?? order?.amountInr) || 0;
    const items = product ? productItem(product) : (order?.items || []).map((item) => ({
      item_id: item.sku,
      item_name: item.name,
      price: Number(item.unitPriceInr) || 0,
      quantity: Number(item.quantity) || 1
    }));
    const transactionId = order?.orderNumber || order?.id || '';
    const device_type = deviceType();
    const payload = { currency: 'INR', value, items, device_type, ...campaignOnly(attribution) };

    if (eventName === 'begin_checkout') {
      activeCheckout = { sku, name, value, device_type };
      abandonSent = false;
    }

    if (eventName === 'purchase') {
      purchaseCompleted = true;
      activeCheckout = null;
      if (!transactionId) return;
      try {
        if (sessionStorage.getItem(PURCHASE_PREFIX + transactionId)) return;
      } catch (_) {}
      try {
        if (localStorage.getItem(PURCHASE_PREFIX + transactionId)) return;
      } catch (_) {}
      try { sessionStorage.setItem(PURCHASE_PREFIX + transactionId, '1'); } catch (_) {}
      try { localStorage.setItem(PURCHASE_PREFIX + transactionId, '1'); } catch (_) {}
    }

    if (window.gtag && analyticsId) {
      const gaEvent = eventName === 'begin_checkout' ? 'begin_checkout' : eventName;
      const gaPayload = { ...payload };
      if (eventName === 'purchase') gaPayload.transaction_id = transactionId;
      window.gtag('event', gaEvent, gaPayload);
      if (eventName === 'purchase') {
        const adsId = meta('google-ads-conversion-id');
        const adsLabel = meta('google-ads-conversion-label');
        if (adsId && adsLabel) {
          window.gtag('event', 'conversion', {
            send_to: `${adsId}/${adsLabel}`,
            value,
            currency: 'INR',
            transaction_id: transactionId
          });
        }
      }
    }

    if (window.fbq) {
      const pixelPayload = {
        content_ids: sku ? [sku] : items.map((item) => item.item_id),
        content_name: name,
        value,
        currency: 'INR',
        order_id: transactionId,
        device_type
      };
      if (eventName === 'view_item') window.fbq('track', 'ViewContent', pixelPayload);
      if (eventName === 'select_item') window.fbq('trackCustom', 'SelectProduct', pixelPayload);
      if (eventName === 'begin_checkout') window.fbq('track', 'InitiateCheckout', pixelPayload);
      if (eventName === 'purchase') {
        window.fbq('track', 'Purchase', pixelPayload, { eventID: transactionId });
      }
    }

    if (window.oaiq) {
      const openAiEvents = {
        view_item: 'contents_viewed',
        select_item: 'contents_viewed',
        begin_checkout: 'checkout_started',
        purchase: 'order_created'
      };
      const openAiData = {
        type: 'contents',
        amount: Math.round(value * 100),
        currency: 'INR',
        contents: items.map((item) => ({
          id: item.item_id,
          name: item.item_name,
          content_type: 'product',
          amount: Math.round(item.price * 100),
          quantity: item.quantity
        }))
      };
      window.oaiq('measure', openAiEvents[eventName], openAiData, transactionId ? { event_id: transactionId } : undefined);
    }
  }

  function trackWhatsApp(segment, label) {
    if (consent !== 'granted') return;
    const attribution = readAttribution();
    const safeSegment = ['arabic', 'internship', 'exam_prep'].includes(String(segment || '').toLowerCase())
      ? String(segment).toLowerCase()
      : 'general';
    const campaign = campaignOnly(attribution);
    const device_type = deviceType();
    if (window.gtag && analyticsId) {
      window.gtag('event', 'generate_lead', {
        lead_source: 'whatsapp',
        segment: safeSegment,
        label: String(label || '').slice(0, 80),
        device_type,
        ...campaign
      });
    }
    if (window.fbq) {
      window.fbq('track', 'Contact', {
        content_category: 'whatsapp_' + safeSegment,
        content_name: String(label || safeSegment).slice(0, 80),
        device_type
      });
    }
  }

  function trackCustom(eventName, details) {
    if (consent !== 'granted' || isOwnerTest(null)) return;
    const attribution = readAttribution();
    const safe = {
      device_type: deviceType(),
      ...(details || {}),
      ...campaignOnly(attribution)
    };
    if (window.gtag && analyticsId) {
      window.gtag('event', String(eventName || 'interaction').slice(0, 40), safe);
    }
    if (window.fbq) {
      window.fbq('trackCustom', String(eventName || 'interaction').slice(0, 40), safe);
    }
  }

  function handleAbandon() {
    if (abandonSent || purchaseCompleted || !activeCheckout) return;
    abandonSent = true;
    trackCustom('checkout_abandoned', activeCheckout);
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', handleAbandon);
  }

  // Adds "(Ref K7Q2MX a4-founder)" to WhatsApp enquiry links, so an enquiry can be matched to its ad and later order.
  function tagWhatsAppLink(link) {
    try {
      const url = new URL(link.href);
      const text = url.searchParams.get('text') || '';
      if (/\(Ref [A-Z0-9]{6}/.test(text)) return;
      const attribution = JSON.parse(sessionStorage.getItem(ATTRIBUTION_KEY) || '{}');
      if (!LEAD_REF.test(attribution.lead_ref || '')) {
        const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        attribution.lead_ref = Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => letters[n % 32]).join('');
        sessionStorage.setItem(ATTRIBUTION_KEY, JSON.stringify(attribution));
      }
      const source = String(attribution.utm_content || attribution.utm_campaign || '').replace(/[^\w-]+/g, '-').slice(0, 24);
      url.searchParams.set('text', `${text} (Ref ${attribution.lead_ref}${source ? ' ' + source : ''})`.trim());
      link.href = url.toString();
    } catch (_) { /* the plain link still works */ }
  }
  if (document.addEventListener) document.addEventListener('click', (e) => {
    const link = e.target && e.target.closest && e.target.closest('a[href^="https://wa.me/"]');
    if (link) tagWhatsAppLink(link);
  }, true);

  window.paTagWhatsAppLink = tagWhatsAppLink;
  window.paTrack = track;
  window.paTrackEvent = trackCustom;
  window.paTrackWhatsApp = trackWhatsApp;
  window.paGetAttribution = readAttribution;
  window.paHasMeasurementConsent = function () { return consent === 'granted'; };
  window.paConsentState = function () { return consent === 'granted' || consent === 'denied' ? consent : 'unset'; };
  window.paSetMeasurementConsent = function (granted) {
    consent = granted ? 'granted' : 'denied';
    try { localStorage.setItem(CONSENT_KEY, consent); } catch (_) {}
    if (granted) startMeasurement();
    else {
      if (window.gtag) window.gtag('consent', 'update', { ad_storage: 'denied', analytics_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
      if (window.oaiq) window.oaiq('consent', false);
      if (window.fbq) window.fbq('consent', 'revoke');
    }
    document.getElementById('pa-measurement-consent')?.remove();
  };

  function showConsentBanner() {
    document.getElementById('pa-measurement-consent')?.remove();
    const banner = document.createElement('aside');
    banner.id = 'pa-measurement-consent';
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', 'Optional advertising measurement');
    banner.style.cssText = 'position:fixed;z-index:10000;left:12px;right:12px;bottom:12px;max-width:720px;margin:auto;padding:14px 16px;background:#fff;color:#0f172a;border:1px solid #cbd5e1;border-radius:14px;box-shadow:0 12px 36px rgba(15,23,42,.22);font:14px/1.45 system-ui,sans-serif';
    const state = consent === 'granted' ? 'enabled' : consent === 'denied' ? 'disabled' : 'not enabled';
    banner.innerHTML = `<div style="display:flex;gap:14px;align-items:flex-start;flex-wrap:wrap"><div style="flex:1;min-width:220px"><strong>Optional ad measurement</strong><div style="margin-top:3px;font-size:12px">Current setting: ${state}. Allow Meta, Google and OpenAI measurement tags to load and record product and verified purchase events. Checkout works if you decline. <a href="/privacy-policy" style="color:#047857;text-decoration:underline">Privacy policy</a></div></div><div style="display:flex;gap:8px;align-items:center"><button type="button" data-pa-consent="denied" style="min-height:40px;padding:7px 12px;border:1px solid #64748b;border-radius:8px;background:#fff;color:#0f172a;font-weight:600">Decline</button><button type="button" data-pa-consent="granted" style="min-height:40px;padding:7px 12px;border:0;border-radius:8px;background:#064e3b;color:#fff;font-weight:700">Allow</button></div></div>`;
    banner.querySelectorAll('[data-pa-consent]').forEach((button) => {
      button.addEventListener('click', () => window.paSetMeasurementConsent(button.getAttribute('data-pa-consent') === 'granted'));
    });
    document.body.appendChild(banner);
  }

  const anyVendorConfigured = ['meta-pixel-id', 'google-analytics-id', 'google-ads-conversion-id', 'openai-ads-pixel-id'].some((n) => meta(n));
  window.paOpenMeasurementPreferences = showConsentBanner;
  readAttribution(); // capture campaign parameters on landing
  if (!anyVendorConfigured) return; // nothing to consent to: no banner, no tags
  if (consent === 'granted') startMeasurement();
  else showConsentBanner();
})();
