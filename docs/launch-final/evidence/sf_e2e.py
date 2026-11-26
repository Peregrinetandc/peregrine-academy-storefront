import json, asyncio
from playwright.async_api import async_playwright
BASE='http://localhost:4173'
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
        ctx = await b.new_context(viewport={'width':390,'height':844}, is_mobile=True, has_touch=True, user_agent='Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile Safari')
        external=[]
        async def route(r):
            u=r.request.url
            if u.startswith(BASE): await r.continue_()
            else: external.append(u.split('?')[0]); await r.abort()
        await ctx.route('**/*', route)
        page = await ctx.new_page()
        errors=[]; page.on('pageerror', lambda e: errors.append(str(e)))
        res={}
        await page.goto(BASE+'/?product=reader&utm_source=facebook&utm_campaign=launch_reader&fbclid=FBX', wait_until='domcontentloaded')
        await page.wait_for_timeout(800)
        res['preselected_reader_radio']=await page.is_checked('input[name="product-sku"][value="SKU_BOOK_KHALIJI_STORIES"]')
        res['total_display']=(await page.text_content('#package-total-display') or '').strip()
        res['consent_banner_shown']=await page.locator('#pa-measurement-consent').count()
        res['fbevents_requested_before_consent']=any('fbevents' in u for u in external)
        attr=await page.evaluate('window.paGetAttribution && window.paGetAttribution()')
        res['attribution_before_consent']=attr
        # decline consent -> no vendor
        await page.evaluate("document.querySelector('[data-pa-consent=\"denied\"]').click()")
        await page.wait_for_timeout(300)
        res['fbevents_after_decline']=any('fbevents' in u for u in external)
        # checkout form fields + CTA visible at 390px
        for sel in ['#cust-name','#cust-email']:
            res['visible '+sel]=await page.locator(sel).count()
        cta=page.locator('button:has-text("Proceed to Secure Payment")').first
        res['cta_count']=await page.locator('button:has-text("Proceed to Secure Payment")').count()
        box=await cta.bounding_box(); res['cta_height_px']=box and round(box['height'])
        # create order (server in dev: test order; Razorpay script blocked)
        await page.fill('#cust-name','Synthetic Buyer'); await page.fill('#cust-email','synthetic.buyer@example.com')
        reqs=[]
        page.on('request', lambda r: reqs.append((r.url, r.post_data)) if '/api/order/create' in r.url else None)
        await cta.evaluate('b => b.click()'); await page.wait_for_timeout(1500)
        body=json.loads(reqs[0][1]) if reqs else {}
        res['create_sent_sku']=body.get('sku'); res['create_sent_attribution']=body.get('attribution')
        res['notice_after_create']=(await page.evaluate("(document.body.innerText.match(/Checkout Notice[^\\n]*/)||[''])[0]"))[:170]
        # recovery form
        await page.fill('#recover-email','synthetic.buyer@example.com'); await page.evaluate("document.querySelector('#recover-form button[type=submit]').click()")
        await page.wait_for_timeout(800); res['recover_status']=(await page.text_content('#recover-status')).strip()
        res['horizontal_overflow_px']=await page.evaluate('document.documentElement.scrollWidth - window.innerWidth')
        res['js_errors']=errors[:3]
        res['external_blocked_sample']=sorted(set(external))[:6]
        print(json.dumps(res, indent=1, ensure_ascii=False))
        await b.close()
asyncio.run(main())
