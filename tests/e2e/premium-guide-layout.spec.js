const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const publicDir = path.join(__dirname,'../../public');
test('premium guide categories, theme persistence and right-side preview layout', async ({ page }) => {
    await page.setViewportSize({width:1440,height:900});
    const index=fs.readFileSync(path.join(publicDir,'index.html'),'utf8');
    const guideMarkup=index.slice(index.indexOf('<div id="page-guide"'),index.indexOf('<!-- Movies Page -->'));
    await page.route('**/premium-guide-harness',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><body>'+guideMarkup+'</body></html>'}));
    await page.goto('/premium-guide-harness');
    for(const name of ['main.css','guide.css']) await page.addStyleTag({path:path.join(publicDir,'css',name)});
    await page.addScriptTag({path:path.join(publicDir,'js/components/EpgGuide.js')});
    await page.evaluate(()=>{
        localStorage.removeItem('nodecast.guideCategoriesExpanded');
        localStorage.removeItem('nodecast.guideTheme');
        document.querySelector('#page-guide').classList.add('active');
        document.querySelector('#page-guide').style.height='810px';
        window.guide=new window.EpgGuide();
        // Use fixture categories; no provider or playback connection.
        guide.render=()=>{};
        guide.fullEpgLoaded=true;
        guide.syncCategorySidebar(['News','Sports'],true);
    });
    await expect(page.locator('#guide-category-sidebar')).toBeVisible();
    await expect(page.locator('#epg-group-select')).toBeHidden();
    await page.locator('#guide-category-list').selectOption('Sports');
    expect(await page.evaluate(()=>guide.selectedGroup)).toBe('Sports');
    await page.locator('#guide-category-list').press('Escape');
    await expect(page.locator('#guide-category-sidebar')).toBeHidden();
    await expect(page.locator('#epg-group-select')).toBeVisible();
    await expect(page.locator('#guide-categories-toggle')).toHaveAttribute('aria-expanded','false');
    await page.locator('#guide-theme').selectOption('contrast');
    await expect(page.locator('#page-guide')).toHaveAttribute('data-guide-theme','contrast');
    expect(await page.evaluate(()=>localStorage.getItem('nodecast.guideTheme'))).toBe('contrast');
    await page.locator('#guide-categories-toggle').click();
    await expect(page.locator('#guide-category-list')).toBeFocused();
    const layout=await page.evaluate(()=>{
        guide.programmePanel.hidden=false;
        const slot=document.createElement('div');slot.className='epg-preview-slot';guide.programmePanel.append(slot);
        const panel=guide.programmePanel.getBoundingClientRect(), preview=slot.getBoundingClientRect(), body=document.querySelector('.epg-guide-body').getBoundingClientRect(), sidebar=document.querySelector('#guide-category-sidebar').getBoundingClientRect(), grid=document.querySelector('#epg-grid').getBoundingClientRect();
        return {panel:panel.toJSON(),preview:preview.toJSON(),body:body.toJSON(),sidebar:sidebar.toJSON(),grid:grid.toJSON()};
    });
    expect(layout.preview.x+layout.preview.width).toBeLessThanOrEqual(layout.panel.x+layout.panel.width+1);
    expect(layout.preview.x).toBeGreaterThan(layout.panel.x+layout.panel.width/2);
    expect(layout.body.y).toBeGreaterThanOrEqual(layout.panel.y+layout.panel.height-1);
    expect(layout.grid.x).toBeGreaterThanOrEqual(layout.sidebar.x+layout.sidebar.width-1);
});
