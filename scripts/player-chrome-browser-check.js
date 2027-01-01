'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const publicDir = path.join(__dirname, '../public');
const read = name => fs.readFileSync(path.join(publicDir, name), 'utf8');
async function run() {
    const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
    try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        const index = read('index.html');
        const body = index.slice(index.indexOf('<body>') + 6, index.indexOf('<!-- JavaScript -->'));
        await page.setContent('<!doctype html><html><head><style>' + read('css/main.css') + '\n' + read('css/player-chrome.css') + '\n' + read('css/live-refinement.css') + '</style></head><body>' + body + '</body></html>');
        for (const file of ['js/components/VideoPlayer.js','js/pages/WatchPage.js','js/pages/LivePage.js','js/components/PlayerChrome.js','js/components/RemoteNavigation.js']) {
            await page.addScriptTag({ path: path.join(publicDir, file) });
        }
        await page.evaluate(() => {
            const activate = mode => {
                document.querySelectorAll('.page').forEach(el => el.classList.toggle('active', el.id === 'page-' + mode));
                window.app.currentPage = mode;
            };
            window.app = { currentPage: 'live' };
            window.activate = activate;
            activate('live');
            document.getElementById('player-overlay').classList.add('hidden');
            document.getElementById('player-controls-overlay').classList.remove('hidden');
            document.getElementById('player-channel-name').textContent = 'Local news channel – long title';
            document.getElementById('player-dvr-row').classList.remove('hidden');
            document.getElementById('player-dvr-seek').disabled = false;
            document.getElementById('player-dvr-seek').style.background = '#34d399';
            document.getElementById('player-dvr-status').textContent = 'LIVE · 120:00 available';
            document.getElementById('player-dvr-live').disabled = false;
            document.getElementById('player-dvr-toggle').disabled = false;
            const player = Object.create(window.VideoPlayer.prototype);
            player.nowPlaying = document.getElementById('now-playing');
            player.updateNowPlaying({name: 'Local news channel'}, {current: {
                title:'Morning programme', start:Date.now()-30000, stop:Date.now()+60000, description:'Long programme description for the current channel.'
            }, upcoming: [{title:'Next programme', start:Date.now()+60000}]});
            clearInterval(player.programmeProgressTimer);
            window.programmePlayer = player;
            window.sideEffects = {livePlay:0, channelSwitch:0, volume:0.5, recordingClick:0};
            const video = {paused:true, play:()=>sideEffects.livePlay++, pause:()=>sideEffects.livePlay++, volume:.5};
            const liveKeyboard = Object.create(window.VideoPlayer.prototype);
            liveKeyboard.app=window.app;liveKeyboard.video=video;liveKeyboard.settings={arrowKeysChangeChannel:false};
            document.addEventListener('keydown',e=>{liveKeyboard.handleKeyboard(e);sideEffects.volume=video.volume;});
            const livePage=Object.create(window.LivePage.prototype);
            livePage.app={player:{settings:{arrowKeysChangeChannel:true}},channelList:{selectPrevChannel:()=>sideEffects.channelSwitch++,selectNextChannel:()=>sideEffects.channelSwitch++}};
            document.addEventListener('keydown',e=>{if(app.currentPage==='live')livePage.handleKeydown(e);});
            document.getElementById('player-recordings').addEventListener('click',()=>sideEffects.recordingClick++);
        });
        const visible = id => page.locator('#'+id).isVisible();
        assert.equal(await visible('player-programme-summary'),true);
        assert.equal(await page.locator('#player-programme-summary').textContent(),'Morning programme');
        assert.equal(await visible('player-dvr-seek'),true);
        assert.equal(await page.locator('#player-dvr-seek').evaluate(el=>el.style.background),'rgb(52, 211, 153)');
        assert.equal(await visible('player-tools-panel'),false);
        assert.equal(await visible('player-recordings'),false);
        await page.locator('#player-tools-toggle').click();
        assert.equal(await visible('player-tools-panel'),true);
        assert.equal(await page.locator('#player-tools-toggle').getAttribute('aria-expanded'),'true');
        await page.locator('#player-recordings').focus();
        await page.keyboard.press('Space');
        assert.deepEqual(await page.evaluate(()=>sideEffects),{livePlay:0,channelSwitch:0,volume:.5,recordingClick:1});
        await page.keyboard.press('Escape');
        assert.equal(await visible('player-tools-panel'),false);
        assert.equal(await page.evaluate(()=>document.activeElement.id),'player-tools-toggle');
        await page.locator('#btn-play').focus();
        await page.keyboard.press('ArrowRight');
        assert.notEqual(await page.evaluate(()=>document.activeElement.id),'btn-play');
        assert.equal(await page.evaluate(()=>sideEffects.volume),.5);
        assert.equal(await page.evaluate(()=>sideEffects.channelSwitch),0);
        await page.locator('#player-dvr-seek').focus();
        await page.locator('#player-dvr-seek').evaluate(el=>el.value='500');
        await page.keyboard.press('ArrowRight');
        assert.ok(Number(await page.locator('#player-dvr-seek').inputValue())>500);
        await page.locator('#player-dvr-seek').focus();
        await page.keyboard.press('ArrowDown');
        assert.notEqual(await page.evaluate(()=>document.activeElement.id),'player-dvr-seek');
        // Compact and expanded controls fit the actual player, not just the viewport.
        async function checkLayout(mode, width, height) {
            await page.setViewportSize({width,height});
            await page.evaluate(mode=>activate(mode),mode);
            const toggle=mode==='live'?'player-tools-toggle':'watch-tools-toggle';
            if((await page.locator('#'+toggle).getAttribute('aria-expanded'))==='false') await page.locator('#'+toggle).click();
            await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
            const overflow=await page.evaluate(mode=>{
                const overlay=document.querySelector('[data-player-chrome="'+(mode==='live'?'live':'vod')+'"]');
                const bounds=overlay.getBoundingClientRect();
                return Array.from(overlay.querySelectorAll('.watch-controls > *, .player-tools-panel > *, .watch-progress-container > *'))
                    .filter(el=>el.getClientRects().length&&getComputedStyle(el).visibility==='visible'&&!el.classList.contains('watch-spacer'))
                    .map(el=>({id:el.id||el.className,r:el.getBoundingClientRect()}))
                    .filter(({r})=>r.left<bounds.left-1||r.right>bounds.right+1||r.top<bounds.top-1||r.bottom>bounds.bottom+1)
                    .map(({id})=>id);
            },mode);
            assert.deepEqual(overflow,[],mode+' controls overflow '+width+'x'+height);
            const menu=mode==='live'?'player-quality-menu':'watch-quality-menu';
            await page.locator('#'+menu).evaluate(el=>el.classList.remove('hidden'));
            await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
            const fit=await page.locator('#'+menu).evaluate(el=>{
                const r=el.getBoundingClientRect(), b=el.closest('[data-player-chrome]').getBoundingClientRect();
                return r.left>=b.left-1&&r.right<=b.right+1&&r.top>=b.top-1&&r.bottom<=b.bottom+1;
            });
            assert.equal(fit,true,mode+' quality menu clipped '+width+'x'+height);
            await page.locator('#'+menu).evaluate(el=>el.classList.add('hidden'));
        }
        for(const [width,height] of [[1440,900],[390,844],[768,480],[640,360]]) await checkLayout('live',width,height);
        await page.evaluate(()=>{document.getElementById('now-playing').classList.remove('hidden')});
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        const separated=await page.evaluate(()=>{
            const info=document.getElementById('now-playing').getBoundingClientRect();
            const footer=document.querySelector('#player-controls-overlay .watch-bottom-bar').getBoundingClientRect();
            return {fits: info.height===0 || info.bottom<=footer.top+1, info:info.toJSON(), footer:footer.toJSON(), space:getComputedStyle(document.getElementById('video-container')).getPropertyValue('--player-info-height')};
        });
        assert.equal(separated.fits,true,'Programme card obscures playback controls: '+JSON.stringify(separated));
        await page.locator('#player-tools-toggle').click();
        await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
        const collapsedInfo=await page.locator('#now-playing').evaluate(el=>({height:el.getBoundingClientRect().height,bottom:el.getBoundingClientRect().bottom,footer:document.querySelector('#player-controls-overlay .watch-bottom-bar').getBoundingClientRect().top}));
        assert.ok(collapsedInfo.height>0&&collapsedInfo.bottom<=collapsedInfo.footer+1,'Programme details must fit after tools collapse: '+JSON.stringify(collapsedInfo));
        await page.evaluate(()=>{document.getElementById('now-playing').classList.add('hidden');activate('watch')});
        assert.equal(await visible('watch-os-search'),false);
        await page.locator('#watch-tools-toggle').click();
        assert.equal(await visible('watch-os-search'),true);
        assert.equal(await visible('watch-os-delay'),true);
        await page.locator('#watch-os-delay').focus();
        await page.evaluate(()=>{
            const watch=Object.create(window.WatchPage.prototype);
            watch.video={paused:false};watch.overlay=document.getElementById('watch-overlay');watch.overlayVisible=true;
            watch.hideOverlay();
        });
        assert.equal(await visible('watch-overlay'),true,'Focused VOD controls auto-hid');
        await page.keyboard.press('Escape');
        assert.equal(await visible('watch-tools-panel'),false);
        assert.equal(await page.evaluate(()=>document.activeElement.id),'watch-tools-toggle');
        for(const [width,height] of [[1440,900],[390,844],[768,480],[640,360]]) await checkLayout('watch',width,height);
        assert.deepEqual(errors,[]);
        console.log('Player chrome: live/VOD expandable tools, original DVR timeline, programme information, focus/remote isolation, native seek input and four viewport sizes passed.');
    } finally { await browser.close(); }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
