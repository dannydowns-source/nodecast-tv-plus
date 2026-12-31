'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const channel = { id: 1, sourceId: 2 };
let selections = 0, plays = 0;
const context = { window: { app: { pages: { guide: { playPreview(c) { assert.equal(c, channel); plays++; } } } } }, console };
vm.createContext(context);
for (const file of ['components/EpgGuide.js', 'pages/Guide.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js', file), 'utf8'), context);
}
const guide = Object.create(context.window.EpgGuide.prototype);
guide.filteredChannels = [{ sourceChannel: channel }];
guide.selectProgramme = () => selections++;
const filterGuide = Object.create(context.window.EpgGuide.prototype);
filterGuide.allMatchedChannels = [
    { sourceChannel: { id: 1, sourceId: 10, name: 'Discovery', groupTitle: 'Entertainment' } },
    { sourceChannel: { id: 2, sourceId: 20, name: 'Discovery', groupTitle: 'Entertainment' } },
    { sourceChannel: { id: 3, sourceId: 10, name: 'News', groupTitle: 'News' } }
];
filterGuide.favorites = new Set(['10:1']);
filterGuide.selectedSource = '10';
filterGuide.selectedGroup = 'Entertainment';
filterGuide.searchInput = { value: 'discovery' };
filterGuide.updateFilteredChannels();
assert.equal(filterGuide.filteredChannels.length, 1);
assert.equal(filterGuide.filteredChannels[0].sourceChannel.id, 1);
filterGuide.selectedGroup = 'News';
filterGuide.updateFilteredChannels();
assert.equal(filterGuide.filteredChannels.length, 0);
filterGuide.selectedGroup = 'Favorites';
filterGuide.updateFilteredChannels();
assert.equal(filterGuide.filteredChannels.length, 1);
filterGuide.selectedSource = '20';
filterGuide.updateFilteredChannels();
assert.equal(filterGuide.filteredChannels.length, 0);
const listeners = {};
const now = Date.now();
const prog = { dataset: { start: new Date(now-60000).toISOString(), stop: new Date(now+60000).toISOString() }, addEventListener(name, fn) { listeners[name] = fn; } };
const row = { dataset: { index: '0' }, querySelectorAll: () => [prog], querySelector: () => null };
guide.attachRowListeners(row);
listeners.focus();
assert.equal(selections, 1);
assert.equal(plays, 0);
listeners.click();
assert.equal(plays, 1);
listeners.keydown({ key: 'Enter', preventDefault() {} });
assert.equal(plays, 2);
prog.dataset.start = new Date(now+120000).toISOString();
prog.dataset.stop = new Date(now+180000).toISOString();
listeners.click();
assert.equal(plays, 2);
prog.dataset.start = new Date(now-180000).toISOString();
prog.dataset.stop = new Date(now-120000).toISOString();
listeners.click();
assert.equal(plays, 2);
(async () => {
    let mounted = 0, routed = 0;
    const page = new context.window.GuidePage({ currentPage: 'guide', channelList: { async playChannelRecord(c) { assert.equal(c, channel); routed++; } } });
    page.mountPreview = force => { assert.equal(force, true); mounted++; };
    await page.playPreview(channel);
    assert.equal(mounted, 1);
    assert.equal(routed, 1);
    page.app.currentPage = 'live';
    await page.playPreview(channel);
    assert.equal(routed, 1);
    console.log('Guide preview tests passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });

vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/components/CategoryPreferences.js'), 'utf8'), context);
const store = new Map();
const storage = { getItem: k => store.get(k), setItem: (k,v) => store.set(k,v) };
const cats = [{sourceId:1,category_id:2,category_name:'Original'}, {sourceId:2,category_id:2,category_name:'Other'}, {sourceId:1,category_id:3,category_name:'Third'}];
storage.setItem('nodecast.categoryPreferences.movies', JSON.stringify({'1:2':{name:'Renamed',order:1},'2:2':{hidden:true},'1:3':{order:0}}));
const hidden = new Set();
const moviePrefs = new context.window.CategoryPreferences('movies',storage);
const visible = moviePrefs.apply(cats,hidden);
assert.equal(visible.length,2);
assert.equal(visible[0].category_id,3);
assert.equal(visible[1].category_name,'Renamed');
assert.ok(hidden.has('2:2'));
assert.equal(cats[0].category_name,'Original');
const seriesPrefs = new context.window.CategoryPreferences('series',storage);
assert.equal(seriesPrefs.apply(cats,new Set()).length,3);
assert.equal(new context.window.CategoryPreferences('movies',storage).apply(cats,new Set())[1].category_name,'Renamed');
assert.equal(moviePrefs.apply(cats,new Set(['1:2'])).length,1);
console.log('Category preference tests passed.');
