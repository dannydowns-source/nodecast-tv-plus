'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

async function main() {
    const calls = [];
    const responses = [
        {
            ok: true,
            status: 200,
            json: async () => ({
                captureId: 'capture-1',
                viewerLeaseId: 'lease-1',
                playlistUrl: '/api/timeshift/capture-1/playlist?leaseId=lease-1',
                statusUrl: '/api/timeshift/capture-1/status?leaseId=lease-1',
                detachUrl: '/api/timeshift/capture-1/detach',
                state: 'warming_up'
            })
        },
        {
            ok: true,
            status: 200,
            json: async () => ({ state: 'live', segmentCount: 4 })
        },
        {
            ok: true,
            status: 200,
            json: async () => ({ state: 'stopped' })
        }
    ];
    const sandbox = {
        window: {
            fetch: async (url, options) => {
                calls.push({ url, options });
                return responses.shift() || { ok: true, status: 204, json: async () => null };
            }
        },
        NodeCastUrl: { resolve: value => '/base' + value },
        setInterval: callback => {
            sandbox.poll = callback;
            return 1;
        },
        clearInterval: () => {},
        console
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/components/TimeshiftClient.js'), 'utf8'), sandbox);
    const client = new sandbox.window.TimeshiftClient({ onStatus: status => { sandbox.lastStatus = status; } });

    const attached = await client.attach(7, 'channel-9');
    assert.equal(attached.viewerLeaseId, 'lease-1');
    assert.equal(client.getPlaylistUrl(), '/api/timeshift/capture-1/playlist?leaseId=lease-1');
    assert.equal(calls[0].url, '/base/api/timeshift/sources/7/attach');
    assert.equal(calls[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].options.body), { itemId: 'channel-9' });

    await sandbox.poll();
    assert.equal(client.getStatus().state, 'live');
    assert.equal(sandbox.lastStatus.phase, 'updated');
    assert.equal(calls[1].url, '/base/api/timeshift/capture-1/status?leaseId=lease-1');

    await client.detach();
    assert.equal(client.getStatus(), null);
    assert.equal(calls[2].url, '/base/api/timeshift/capture-1/detach');
    assert.deepEqual(JSON.parse(calls[2].options.body), { viewerLeaseId: 'lease-1' });

    await client.close();
    await assert.rejects(client.attach(7, 'channel-9'), /closed/);
    // A channel switch/close while attach is in flight must release the
    // superseded server lease rather than starting a stale status poll.
    let resolveAttach;
    const staleCalls = [];
    const staleClient = new sandbox.window.TimeshiftClient({
        fetch: (url, options) => {
            staleCalls.push({ url, options });
            if (url.endsWith('/attach')) {
                return new Promise(resolve => { resolveAttach = resolve; });
            }
            return Promise.resolve({ ok: true, status: 204, json: async () => null });
        }
    });
    const inFlight = staleClient.attach(7, 'channel-9');
    await staleClient.close();
    resolveAttach({ ok: true, status: 200, json: async () => ({
        captureId: 'stale', viewerLeaseId: 'stale-lease',
        playlistUrl: '/playlist', statusUrl: '/status', detachUrl: '/detach'
    }) });
    assert.equal(await inFlight, null);
    assert.equal(staleClient.getStatus(), null);
    assert.equal(staleCalls.length, 2);
    assert.deepEqual(JSON.parse(staleCalls[1].options.body), { viewerLeaseId: 'stale-lease' });
    // Explicit handoff must wait for a late attach reply and for its release ack.
    const handoffCalls = [];
    let replyAttach, replyRelease;
    const handoffClient = new sandbox.window.TimeshiftClient({
        fetch: (url, options) => {
            handoffCalls.push({url,options});
            if (url.endsWith('/attach')) return new Promise(resolve => { replyAttach = resolve; });
            return new Promise(resolve => { replyRelease = resolve; });
        }
    });
    const pendingAttach = handoffClient.attach(7,'new-channel');
    let done = false;
    const pendingHandoff = handoffClient.closeForHandoff().then(() => {done=true;});
    assert.equal(done,false);
    replyAttach({ok:true,status:200,json:async()=>({
        captureId:'old',viewerLeaseId:'old-lease',playlistUrl:'/playlist',statusUrl:'/status',detachUrl:'/detach'
    })});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done,false);
    assert.deepEqual(JSON.parse(handoffCalls[1].options.body),{viewerLeaseId:'old-lease',releaseImmediately:true});
    replyRelease({ok:true,status:200,json:async()=>({upstreamReleased:true})});
    await pendingHandoff;
    assert.equal(await pendingAttach,null);
    assert.equal(done,true);
    const noStorage = new sandbox.window.TimeshiftClient({
        fetch: async () => ({ok:false,status:507,json:async()=>({error:'Storage full',dvrCaptureNotStarted:true})})
    });
    const refusedAttach = noStorage.attach(7,'channel');
    const safeRelease = noStorage.closeForHandoff();
    await assert.rejects(refusedAttach,/Storage full/);
    assert.equal(await safeRelease,true,'Confirmed pre-spawn refusal permits ordinary playback');
    const unknown = new sandbox.window.TimeshiftClient({
        fetch: async () => ({ok:false,status:503,json:async()=>({error:'Unavailable'})})
    });
    await assert.rejects(unknown.attach(7,'channel'),/Unavailable/);
    await assert.rejects(unknown.closeForHandoff(),/not confirmed/);
    const sharedClient = new sandbox.window.TimeshiftClient({
        fetch: async url => ({ok:true,status:200,json:async()=>url.endsWith('/attach')
            ? {captureId:'shared',viewerLeaseId:'shared-lease',playlistUrl:'/playlist',statusUrl:'/status',detachUrl:'/detach'}
            : {upstreamReleased:false,viewerCount:1}})
    });
    await sharedClient.attach(7,'shared');
    await assert.rejects(sharedClient.closeForHandoff(),/still in use/);
    const uncertainClient = new sandbox.window.TimeshiftClient({fetch:async()=>{throw Error('network failure');}});
    await assert.rejects(uncertainClient.attach(7,'unknown'),/network failure/);
    await assert.rejects(uncertainClient.closeForHandoff(),/not confirmed/);
    console.log('Timeshift client tests passed.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});

