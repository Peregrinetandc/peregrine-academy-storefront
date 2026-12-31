"""Homepage 2027 checks: hero words, product finder, phone bar, layout widths, accessibility. No order is created.
Start the site first: PORT=4100 STOREFRONT_SIMULATE_FULFILLMENT=true npm run dev
Then: npm i --no-save axe-core && python3 scripts/homepage-ui-check.py [screenshot folder]"""
import json, os, sys
from playwright.sync_api import sync_playwright
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/homepage-ui'; os.makedirs(OUT, exist_ok=True)
ok=0;bad=0
def ck(n,c):
    global ok,bad
    if c: ok+=1
    else: bad+=1
    print('PASS' if c else 'FAIL',n)
axe=open(os.environ.get('AXE', 'node_modules/axe-core/axe.min.js')).read()
with sync_playwright() as p:
    b=p.chromium.launch(executable_path='/usr/bin/google-chrome',args=['--no-sandbox','--autoplay-policy=no-user-gesture-required'])
    def page(w=390,h=844,closed=[],js=True,**k):
        c=b.new_context(viewport={'width':w,'height':h},has_touch=w<700,java_script_enabled=js,**k);g=c.new_page();g.errs=[];g.on('pageerror',lambda e:g.errs.append(str(e)))
        g.route('https://**',lambda r:r.abort())
        A=['SKU_BUNDLE_ALL_IN_ONE','SKU_LMS_SPOKEN_ARABIC','SKU_BOOK_KHALIJI_STORIES']
        g.route('**/api/storefront/status',lambda r:r.fulfill(status=200,content_type='application/json',body=json.dumps({'salesEnabled':True,'unavailableSkus':closed,'availableSkus':[s for s in A if s not in closed]})))
        g.goto('http://localhost:4100/');g.wait_for_timeout(900);return g
    vis=lambda g,s:g.locator(s).is_visible()
    g=page(reduced_motion='reduce'); g.screenshot(path=OUT + '/after-first-m.png')
    ck('main button is in the first phone screen',g.evaluate("document.querySelector('#hero-cta a').getBoundingClientRect().bottom")<844)
    ck('sticky bar hidden at top',not vis(g,'#pa-mobile-sticky-cta'))
    for i,w in enumerate(['وينك؟','الزحمة','هالمرة','الحين','فصل']):
        g.locator('.h27-words button').nth(i).click(); src=g.get_attribute('#hero-play','data-src'); r=g.request.get('http://localhost:4100'+src)
        ck(f'hero word {i+1} swaps, clip exists, word is marked in the sentence',g.inner_text('[data-w=g]')==w and r.ok and g.inner_text('#hero-word mark').strip('؟')==w.strip('؟'))
    g.locator('.h27-words button').first.click(); g.click('#hero-play'); g.wait_for_timeout(500); ck('hero audio plays',g.evaluate('paAudio && !paAudio.paused && paAudio.currentTime>0'))
    for path,res,sku in [(('yes','bundle'),'bundle','bundle'),(('yes','reader'),'reader','reader'),(('no','later'),'later','bundle'),(('no','course'),'course','course')]:
        g.click(f'#find-q1 [data-next={path[0]}]'); g.click(f'#find-{path[0]} [data-result={path[1]}]')
        shown=g.evaluate("[...document.querySelectorAll('.h27-res')].filter(e=>e.offsetHeight).map(e=>e.id)")
        ck(f'finder {path} shows only {res}, links to {sku}',shown==['find-'+res] and g.get_attribute(f'#find-{res} a','href')=='/?product='+sku)
    g.locator('#find').screenshot(path=OUT + '/after-find-m.png')
    g.evaluate(axe); v=g.evaluate("axe.run(document,{runOnly:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']})")['violations']; ck('axe clean with a finder answer and bar showing',not v); print([ (x['id'],x['nodes'][0]['html'][:150]) for x in v] or '')
    ck('sticky bar steps aside at the finder',not vis(g,'#pa-mobile-sticky-cta'))
    g.locator('#curriculum-roadmap').scroll_into_view_if_needed(); g.wait_for_timeout(400); ck('sticky bar shows further down',vis(g,'#pa-mobile-sticky-cta')); g.evaluate(axe); ck('axe clean with the bar showing',not g.evaluate("axe.run(document,{runOnly:['wcag2a','wcag2aa','wcag22aa']})")['violations'])
    g.click('#find-course a'); g.wait_for_timeout(900); ck('finder leads to checkout with the Course chosen',vis(g,'#checkout-terminal') and g.is_checked('#card-lms input') and not vis(g,'#pa-mobile-sticky-cta'))
    ck('no script errors',not g.errs)
    g=page(); g.click('#mobile-nav-toggle'); ck('menu shows access help for paid learners',vis(g,'#mobile-nav-menu a[href="#recover-access"]')); g.screenshot(path=OUT + '/after-menu-m.png')
    g=page(closed=['SKU_BUNDLE_ALL_IN_ONE']); ck('closed Package: no price or buy link in its card',g.evaluate("(()=>{const c=document.querySelector('[data-product=SKU_BUNDLE_ALL_IN_ONE]');return !c.querySelector('a')&&!c.querySelector('[data-price]')})()") and g.evaluate("[...document.querySelectorAll('a[href=\"/?product=bundle\"]')].length")==0)
    g=page(js=False); ck('without JavaScript the headline, prices and FAQ still show',vis(g,'#hero-title') and vis(g,'#products') and vis(g,'#faq'))
    for w in (320,360,390,768,900,1024,1280,1600):
        g=page(w,800); g.click('#toggle-fusha-btn'); g.evaluate("document.querySelectorAll('details').forEach(d=>d.open=true)"); o=g.evaluate("document.documentElement.scrollWidth-innerWidth"); inner=g.evaluate("[...document.querySelectorAll('.h27 *')].filter(e=>e.getBoundingClientRect().right>innerWidth+1&&!e.closest('.hidden')).length"); ck(f'no overflow at {w}px, everything open',o<=0 and inner==0)
    g=page(); dead=g.evaluate("[...document.querySelectorAll('a[href^=\"#\"],a[href^=\"/#\"]')].map(a=>a.getAttribute('href').replace(/^\\//,'')).filter(h=>h.length>1&&!document.querySelector(h))"); ck('no dead in-page links',not dead)
    print(ok,'passed',bad,'failed'); sys.exit(bool(bad))
