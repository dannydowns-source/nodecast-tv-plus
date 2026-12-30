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
    console.log('Timeshift client tests passed.');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
