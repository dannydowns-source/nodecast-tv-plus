const assert=require('node:assert/strict');
const fs=require('node:fs');
const s=fs.readFileSync(require.resolve('../public/js/components/VideoPlayer.js'),'utf8');
const method=s.slice(s.indexOf('    async tryAlternativeStream('),s.indexOf('    async play(',s.indexOf('    async tryAlternativeStream(')));
const channel={id:1},next={id:2};
let finish;
const window={app:{channelList:{guideChannels:[],isHidden:()=>false,playChannelRecord:()=>new Promise(r=>finish=r)}},ChannelVariants:{}};
const ChannelVariants={key:()=> 'x',alternatives:()=>[next]};
const P=new Function('window','ChannelVariants','return class {'+method+'}')(window,ChannelVariants);
(async()=>{
const p=new P();p.canTryAlternativeStream=()=>true;p.recordVariantFallback=()=>{};p.currentChannel=channel;
const pending=p.tryAlternativeStream(channel,1);assert.ok(p.variantFallbackPending);
const second={};p.variantFallbackPending=second;finish();await pending;assert.equal(p.variantFallbackPending,second);
p.variantFallbackPending=null;p.variantAttempted=new Set();const q=p.tryAlternativeStream(channel,2);finish();await q;assert.equal(p.variantFallbackPending,null);
console.log('Fallback lock ownership passed.');
})().catch(e=>{console.error(e);process.exitCode=1;});

const guard=new Function('return class {'+s.slice(s.indexOf('    isCurrentHlsEvent('),s.indexOf('    recordVariantFallback('))+'}')();
const g=new guard(),h={};g._playId=7;g.hls=h;
assert.equal(g.isCurrentHlsEvent(7,h),true);
assert.equal(g.isCurrentHlsEvent(6,h),false);
assert.equal(g.isCurrentHlsEvent(7,{}),false);
