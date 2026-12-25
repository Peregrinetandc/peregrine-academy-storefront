import json,sys,functools,threading,http.server
from playwright.sync_api import sync_playwright
ROOT,OUT=sys.argv[1],sys.argv[2]
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*a): pass
srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(H,directory=ROOT)); threading.Thread(target=srv.serve_forever,daemon=True).start()
B=f'http://127.0.0.1:{srv.server_port}/'
L,R,P='SKU_LMS_SPOKEN_ARABIC','SKU_BOOK_KHALIJI_STORIES','SKU_BUNDLE_ALL_IN_ONE'
SALE={'active':True,'code':'WALD2026','endsAt':'2026-12-31T18:29:59.999Z','prices':{R:{'originalPriceInr':499,'payableInr':249.5}}}
ok=True
def check(n,c):
    global ok; ok&=bool(c); print(('PASS ' if c else 'FAIL ')+n)
with sync_playwright() as pw:
    b=pw.chromium.launch(executable_path='/usr/bin/google-chrome')
    def page(q,closed,offer=None,w=390,h=844,order=None,status=None,wait=900):
        pg=b.new_page(viewport={'width':w,'height':h}); pg.errs=[]; pg.posts=[]; pg.checks=0; pg.held=[]
        pg.on('pageerror',lambda e:pg.errs.append(str(e)))
        def api(r):
            u=r.request.url
            if 'storefront/status' in u:
                pg.checks+=1; act=status(pg.checks) if status else None
                if act=='hang': pg.held.append(r); return
                if act=='abort': return r.abort()
                if act is not None: return r.fulfill(**act)
                body={'salesEnabled':True,'unavailableSkus':closed,'availableSkus':[s for s in (R,L,P) if s not in closed]}
            elif '/api/offer' in u: body=offer or {'active':False}
            elif 'order/create' in u: pg.posts.append(json.loads(r.request.post_data)); body=order or {'success':False,'error':'stopped by test'}
            else: body={}
            r.fulfill(status=200,content_type='application/json',body=json.dumps(body))
        pg.add_init_script('window.Razorpay=function(){}'); pg.route('**/api/**',api); pg.route('https://**',lambda r:r.fulfill(status=200,content_type='text/javascript',body='window.Razorpay=function(){}'))
        pg.goto(B+q); pg.wait_for_timeout(wait); return pg
    sel=lambda pg:pg.evaluate("[...document.querySelectorAll('[name=product-sku]:checked')].map(i=>i.value).join()")
    dis=lambda pg:pg.evaluate("document.getElementById('submit-pay-btn').disabled")
    top=lambda pg:pg.evaluate("document.querySelector('#checkout-heading').getBoundingClientRect().top")
    seen=lambda pg:pg.evaluate("[...document.querySelectorAll('main>section')].filter(e=>e.offsetHeight).length")
    first=lambda pg:pg.evaluate("document.querySelector('#product-cards label input').value")
    HOLD=[L,P]
    pg=page('?product=course#checkout-terminal',HOLD,SALE)
    check('Course link while the Course is closed: nothing is ticked',sel(pg)==''); check('  pay button is off',dis(pg)); check('  says the Course is not open','Spoken Arabic Course is not open' in pg.inner_text('#sales-paused-notice'))
    check('  opens on the buying part, with only the Course details below it',seen(pg)==2 and 0<top(pg)<400 and pg.evaluate('scrollY')<250); check('  the product on sale is listed first',first(pg)==R)
    pg.screenshot(path=OUT+'/course-closed-phone.png')
    pg.click('#card-book'); check('  choosing the Reader works, and says so',sel(pg)==R and not dis(pg) and '249.50' in pg.inner_text('#package-total-display') and '249.50' in pg.inner_text('#btn-price-badge'))
    pg.fill('#cust-name','Test Buyer'); pg.fill('#cust-email','t@example.com'); pg.click('#submit-pay-btn'); pg.wait_for_timeout(1200); check('  the order is for the product the buyer clicked',pg.posts and pg.posts[0]['sku']==R); check('  no script errors',not pg.errs); print(pg.errs or '')
    for q,s in (('?product=course',L),('?product=reader',R),('?product=bundle',P),('?sku='+L,L)):
        pg=page(q,[]); check(f'{q} with everything open ticks that product',sel(pg)==s and not dis(pg) and not pg.errs)
        if q=='?product=course': pg.screenshot(path=OUT+'/course-open-phone.png')
    cards="[...document.querySelectorAll('[data-product]')].map(c=>[c.dataset.product,!!c.querySelector('a'),(c.querySelector('[data-price]')||{}).innerText||''])"
    pg=page('',[]); c=pg.evaluate(cards); check('Home: three products, each with a button and price',len(c)==3 and all(x[1] and x[2] for x in c)); check('  no checkout form on the home page',not pg.locator('#checkout-terminal').is_visible())
    pg.screenshot(path=OUT+'/home-open-phone.png',full_page=True); print('home height on a phone',pg.evaluate('document.body.scrollHeight'))
    for sku in (R,L,P):
        pg=page('',[]); pg.click(f'[data-product={sku}] a'); pg.wait_for_timeout(900); check(f'  home button opens its own product: {sku}',sel(pg)==sku and not dis(pg) and pg.locator('#checkout-terminal').is_visible() and pg.evaluate('scrollY')<250)
        pg.go_back(); pg.wait_for_timeout(500); check('    back returns to the home page',pg.locator('#products').is_visible())
    pg=page('',HOLD,SALE); c=pg.evaluate(cards); check('Home while two are closed: only the Reader has a button and price, shown first',c[0][0]==R and [x[1] for x in c]==[True,False,False] and '249.50' in c[0][2]); pg.screenshot(path=OUT+'/home-phone.png',full_page=True)
    pg.click('#pa-public-offer-banner a.s-card'); pg.wait_for_timeout(900); check('  the sale panel opens the Reader',sel(pg)==R)
    pg=page('#checkout-terminal',HOLD,SALE); check('Old link /#checkout-terminal: checkout shows, nothing ticked',pg.locator('#checkout-terminal').is_visible() and sel(pg)=='')
    pg=page('',HOLD,SALE); pg.click('#mobile-nav-toggle'); check('Phone menu opens',pg.locator('#mobile-nav-menu').is_visible()); pg.click('#mobile-nav-menu a:has-text("Spoken Arabic Course")'); pg.wait_for_timeout(900); check('  and leads to the Course page','not open' in pg.inner_text('#sales-paused-notice'))
    check('No sideways scrolling on a phone',pg.evaluate('document.documentElement.scrollWidth<=innerWidth'))
    bad=pg.evaluate("[...document.querySelectorAll('a[href^=\"#\"]')].map(a=>a.getAttribute('href')).filter(h=>h.length>1&&!document.querySelector(h))"); check('No dead links inside the page',not bad); print(bad or '')
    for name,q,cl,of in (('home-desktop','',HOLD,SALE),('home-open-desktop','',[],None),('course-closed-desktop','?product=course',HOLD,SALE),('bundle-open-desktop','?product=bundle',[],None)):
        pg=page(q,cl,of,1280,900); pg.screenshot(path=OUT+f'/{name}.png',full_page='home' in name)
    pg=page('?product=course',[],None,order={'success':False,'code':'PRODUCT_UNAVAILABLE','error':'Not open'}); pg.fill('#cust-name','Test Buyer'); pg.fill('#cust-email','t@example.com'); pg.click('#submit-pay-btn'); pg.wait_for_timeout(1200)
    check('Closed while the buyer was on the page: nothing else is ticked, button off',sel(pg)=='' and dis(pg) and not pg.errs); print(pg.errs or '', pg.inner_text('#submit-pay-btn'))
    pg=page('?product=course',[L,R,P]); check('Everything closed: button off',sel(pg)=='' and dis(pg) and not pg.errs)
    # --- Payment stays off until the server confirms the exact product ---
    js=lambda o:{'status':200,'content_type':'application/json','body':json.dumps(o)}
    good=js({'salesEnabled':True,'unavailableSkus':HOLD,'availableSkus':[R]})
    label=lambda pg:pg.inner_text('#btn-text')
    raw=open(ROOT+'/index.html',encoding='utf8').read(); btn=raw[raw.index('id="submit-pay-btn"'):][:60]
    check('Initial HTML: the payment button is already disabled','disabled' in btn)
    for w,h in ((390,844),(1280,900)):
        for q in ('?product=reader','?product=course','?product=package','?product=bundle','?sku='+L):
            pg=page(q,HOLD,SALE,w,h,status=lambda n:'hang'); a=sel(pg)=='' and dis(pg) and 'Checking' in label(pg)
            pg.evaluate("document.querySelector('#card-book').click()"); tick=dis(pg)
            pg.evaluate("handleCheckoutSubmit()"); pg.wait_for_timeout(150)
            check(f'Slow network {w}px {q}: nothing ticked, payment off, even after a click or a forced submit',a and tick and not pg.posts)
            pg.held[0].fulfill(**good); pg.wait_for_timeout(300); check('  the answer then turns on the open product only',sel(pg)==R and not dis(pg)); pg.close()
    pg=page('?product=course',HOLD,SALE,status=lambda n:'hang'); pg.held[0].fulfill(**good); pg.wait_for_timeout(300); check('Slow network, closed Course: ends with nothing ticked and the notice',sel(pg)=='' and dis(pg) and 'not open' in pg.inner_text('#sales-paused-notice'))
    bad={'HTTP 500':{'status':500,'body':'{}'},'no connection':'abort','not JSON':{'status':200,'content_type':'text/html','body':'<html>'},'empty object':js({}),'null':js(None),'no list of open products':js({'salesEnabled':True,'unavailableSkus':[]}),'wrong types':js({'salesEnabled':'yes','unavailableSkus':'','availableSkus':R}),'list of non-text':js({'salesEnabled':True,'unavailableSkus':[],'availableSkus':[1]})}
    for name,act in bad.items():
        for q in ('?product=reader','?product=course'):
            pg=page(q,HOLD,SALE,status=lambda n:act); a=sel(pg)=='' and dis(pg); pg.evaluate("document.querySelector('#card-book').click()"); pg.evaluate("handleCheckoutSubmit()"); pg.wait_for_timeout(100)
            check(f'Availability check fails ({name}) {q}: payment stays off',a and dis(pg) and not pg.posts and not pg.errs and 'could not check' in pg.inner_text('#sales-paused-notice')); pg.close()
    pg=page('?product=reader',HOLD,SALE,status=lambda n:'hang',wait=9000); check('No answer for 8 seconds: payment stays off, with a Try again button',dis(pg) and pg.locator('#retry-availability').is_visible()); pg.close()
    pg=page('?product=reader',HOLD,SALE,status=lambda n:'abort' if n==1 else good); pg.click('#retry-availability'); pg.wait_for_timeout(400); check('Try again works, notice goes away',sel(pg)==R and not dis(pg) and not pg.locator('#sales-paused-notice').is_visible()); pg.close()
    pg=page('?product=reader',[],None,status=lambda n:js({'salesEnabled':True,'unavailableSkus':[],'availableSkus':[L]})); check('A product the server does not name as open is treated as closed',sel(pg)=='' and dis(pg)); pg.close()
    pg=page('?product=reader',HOLD,SALE,status=lambda n:js({'salesEnabled':False,'message':'Paused','unavailableSkus':[],'availableSkus':[R,L,P]})); check('Sales paused: payment off',dis(pg)); pg.close()
    pg=page('?product=course',HOLD,SALE); pg.click('#card-book'); pg.reload(); pg.wait_for_timeout(900); check('Refresh clears an earlier choice on a closed link',sel(pg)=='' and dis(pg))
    pg.goto(B+'?product=reader'); pg.wait_for_timeout(900); a=sel(pg)==R; pg.go_back(); pg.wait_for_timeout(900); check('Back from the Reader to the closed Course: nothing ticked, payment off',a and sel(pg)=='' and dis(pg)); pg.close()
    pg=page('?product=reader',HOLD,SALE,status=lambda n:good if n==1 else 'hang'); a=not dis(pg); pg.evaluate("window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))"); pg.wait_for_timeout(100); check('A page restored by Back asks again before payment is possible',a and dis(pg) and pg.checks==2); pg.close()
    pg=page('?product=reader',HOLD,SALE,order={'success':False,'error':'stopped'}); pg.fill('#cust-name','T'); pg.fill('#cust-email','t@example.com'); pg.click('#submit-pay-btn'); pg.wait_for_timeout(900); check('After a failed attempt the open product can be tried again',not dis(pg) and '249.50' in pg.inner_text('#btn-price-badge') and 'Proceed' in label(pg)); pg.close()
    # --- Student page ---
    ST='student-offer/index.html'; stu={'active':True,'code':'MESREADER130','endsAt':'2026-12-31T23:59:59.999+05:30','prices':{R:{'originalPriceInr':499,'payableInr':130}}}
    pay=lambda pg:(pg.evaluate("document.getElementById('pay').disabled"),pg.inner_text('#pay'))
    pg=page(ST,HOLD,stu,status=lambda n:'hang'); check('Student page while checking: payment off',pay(pg)[0]); pg.held[0].fulfill(**good); pg.wait_for_timeout(300); check('  offer open: ₹130 button on',pay(pg)==(False,'Buy Now — ₹130') and not pg.errs); pg.close()
    pg=page(ST,HOLD,{'active':False}); check('Student page after the deadline: closed',pay(pg)==(True,'Offer closed') and 'has ended' in pg.inner_text('#deadline')); pg.close()
    pg=page(ST,HOLD,stu,status=lambda n:'abort' if n==1 else good); a=pay(pg)[0]; pg.click('#again'); pg.wait_for_timeout(400); check('Student page when the check fails: payment off, Try again works',a and not pay(pg)[0]); pg.close()
    pg=page(ST,[R],stu); check('Student page while the Reader is closed: payment off',pay(pg)[0]); pg.close()
    from datetime import datetime,timedelta,timezone
    pg=page(ST,HOLD,{**stu,'endsAt':(datetime.now(timezone.utc)+timedelta(seconds=2)).isoformat()}); a=not pay(pg)[0]; pg.wait_for_timeout(2200); check('Student page left open past the deadline closes by itself',a and pay(pg)==(True,'Offer closed')); pg.close()
    b.close()
print('ALL PASS' if ok else 'FAILED'); sys.exit(not ok)
