const path = require('node:path');
const { test, expect } = require('@playwright/test');

test.beforeEach(async ({ page }) => {
    await page.route('**/guide-playback-harness', route => route.fulfill({
        contentType: 'text/html',
        body: `<div id="guide-row" data-index="1" data-channel-id="shared-id" data-source-id="2">
            <div class="epg-channel-info">
                <button class="epg-channel-logo">Logo</button>
                <button class="epg-channel-name">Same name</button>
            </div>
        </div>`
    }));
    await page.goto('/guide-playback-harness');
    for (const file of ['htmlEscape.js','components/EpgGuide.js','pages/Guide.js']) {
        await page.addScriptTag({ path: path.join(__dirname, '../../public/js', file) });
    }
    await page.evaluate(() => {
        window.guideTest = { plays: [], fullscreen: 0 };
        window.app = {
            currentPage: 'guide',
            player: { currentChannel: null, toggleFullscreen() { guideTest.fullscreen++; } },
            channelList: {
                guideChannels: [
                    { id: 'shared-id', sourceId: 1, name: 'Same name' },
                    { id: 'shared-id', sourceId: 2, name: 'Same name' }
                ],
                playChannelRecord: async channel => {
                    guideTest.plays.push(channel);
                    if (guideTest.rejectPlayback) throw new Error('Controlled playback failure');
                    app.player.currentChannel = channel;
                }
            },
            navigateTo: pageName => { app.currentPage = pageName; }
        };
        const pageController = new window.GuidePage(app);
        pageController.mountPreview = () => { pageController.preview = {}; };
        app.pages = { guide: pageController };
        window.guide = Object.create(window.EpgGuide.prototype);
        guide.filteredChannels = app.channelList.guideChannels.map(sourceChannel => ({sourceChannel}));
        guide.attachRowListeners(document.getElementById('guide-row'));
    });
});

for (const target of ['.epg-channel-name', '.epg-channel-logo']) {
    test(`TV Guide ${target} previews the exact channel then opens fullscreen on second activation`, async ({ page }) => {
        await page.locator(target).click();
        await expect.poll(() => page.evaluate(() => window.guideTest.plays.length)).toBe(1);
        expect(await page.evaluate(() => app.currentPage)).toBe('guide');
        expect(await page.evaluate(() => guideTest.plays[0].sourceId)).toBe(2);
        await expect.poll(() => page.evaluate(() => Boolean(app.pages.guide.previewActivation))).toBe(true);
        await page.locator(target).click();
        await expect.poll(() => page.evaluate(() => app.currentPage)).toBe('live');
        expect(await page.evaluate(() => guideTest.fullscreen)).toBe(1);
        expect(await page.evaluate(() => guideTest.plays.length)).toBe(1);
    });
}

test('failed preview is handled and does not arm fullscreen', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.evaluate(() => { window.guideTest.rejectPlayback = true; });
    await page.locator('.epg-channel-name').click();
    await expect.poll(() => page.evaluate(() => window.guideTest.plays.length)).toBe(1);
    await expect.poll(() => page.evaluate(() => app.pages.guide.pendingActivation)).toBeNull();
    expect(await page.evaluate(() => app.currentPage)).toBe('guide');
    expect(await page.evaluate(() => guideTest.fullscreen)).toBe(0);
    expect(pageErrors).toEqual([]);
});
