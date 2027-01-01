'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
async function main(){
    const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
    try{
        const page=await browser.newPage();
        const errors=[];page.on('pageerror',e=>errors.push(e.message));
        await page.route('http://nodecast.test/**',async route=>route.fulfill({status:200,contentType:'text/html',body:'<button id="library">Recordings</button>'}));
        await page.goto('http://nodecast.test/');
        await page.addScriptTag({path:path.join(__dirname,'../public/js/components/RecordingLibrary.js')});
        await page.evaluate(()=>{
            window.NodeCastUrl={resolve:p=>p};window.calls=[];window.effects={pause:0,resume:0};
            window.fetch=async (url,options={})=>{
                calls.push([url,options.method]);
                let body={};
                if(url.endsWith('/api/recordings'))body=[{id:'recording-id',title:'Saved channel',state:'completed',protected:false}];
                else if(url.endsWith('/storage'))body={availablePercent:50,availableBytes:1e9};
                else if(url.endsWith('/recording-id/playback'))body={id:'session-id',state:'preparing'};
                else if(url.endsWith('/status'))body={id:'session-id',state:'ready'};
                return {ok:true,json:async()=>body};
            };
            window.player={_playId:1,video:{paused:false,pause(){effects.pause++;},play(){effects.resume++;return Promise.resolve();}}};
            window.library=new RecordingLibrary(player,document.getElementById('library'));
        });
        await page.locator('#library').click();
        await page.getByRole('button',{name:'Play recording',exact:true}).click();
        await page.locator('.recording-playback[open] video').waitFor();
        await page.waitForFunction(()=>document.querySelector('.recording-playback video')?.getAttribute('src')==='/api/recordings/playback/session-id/media');
        assert.equal(await page.locator('.recording-playback video').getAttribute('controls'),'');
        assert.ok(await page.getByRole('button',{name:'Forward 10 seconds'}).isVisible());
        await page.getByRole('button',{name:'Back to recordings'}).click();
        await page.waitForFunction(()=>calls.some(([url,method])=>url.endsWith('/playback/session-id')&&method==='DELETE'));
        assert.deepEqual(await page.evaluate(()=>effects),{pause:1,resume:1});
        assert.equal(await page.locator('.recording-playback').count(),0);
        assert.deepEqual(errors,[]);
        console.log('Recording library playback UI, controls, close and live resume passed');
    }finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
