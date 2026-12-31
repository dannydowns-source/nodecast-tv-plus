'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verify, sha256, inspect } = require('./media-release-gate');
const sample = kind => ({ kind, source:'npm', platform:'win32-x64', sha256: (kind === 'ffmpeg' ? 'a':'b').repeat(64), version:kind+' version test', configuration:'configuration: --enable-gpl' });
const records = [sample('ffmpeg'), sample('ffprobe')];
function fixture(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'media-gate-'));
    try {
        const file = path.join(dir,'notice.txt'); fs.writeFileSync(file,'test-only evidence');
        const approvals = records.map(r => ({...r,license:'GPL-2.0-or-later',origin:'test origin',correspondingSource:'test source',buildInstructions:'test instructions',reviewedBy:'test reviewer',evidence:[{path:'notice.txt',sha256:sha256(file)}]}));
        fn(approvals,dir,file);
    } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
test('matching approved pair and evidence passes',()=>fixture((a,d)=>assert.equal(verify(records,a,d),true)));
test('empty manifest blocks',()=>assert.throws(()=>verify(records,[]),/Unapproved/));
test('missing binary blocks',()=>assert.throws(()=>verify(records.slice(0,1),[]),/Both npm/));
test('unknown hash or system fallback blocks',()=>fixture((a,d)=>{
    assert.throws(()=>verify([{...records[0],sha256:'c'.repeat(64)},records[1]],a,d),/Unapproved/);
    assert.throws(()=>verify([...records,{...records[0],source:'system'}],a,d),/Unapproved/);
}));
test('nonfree configuration blocks even when approved',()=>fixture((a,d)=>{
    const bad={...records[0],configuration:'configuration: --enable-nonfree'}; a[0]={...a[0],...bad};
    assert.throws(()=>verify([bad,records[1]],a,d),/Nonfree/);
}));
test('missing, changed or incomplete compliance evidence blocks',()=>fixture((a,d,f)=>{
    assert.throws(()=>verify(records,[{...a[0],correspondingSource:''},a[1]],d),/Incomplete/);
    fs.writeFileSync(f,'changed'); assert.throws(()=>verify(records,a,d),/mismatched/);
    fs.unlinkSync(f); assert.throws(()=>verify(records,a,d));
}));

test('unknown installed binary is rejected before execution',()=>fixture((a,d,f)=>{
    assert.throws(()=>inspect('ffmpeg','npm',f,'win32-x64',a),/before execution/);
}));


test('managed matched pair requires both approved GPL binaries',()=>fixture((a,d)=>{
    const r=records.map(v=>({...v,source:'managed',pairId:'fixture'}));
    const approved=a.map(v=>({...v,source:'managed',pairId:'fixture'}));
    assert.equal(verify(r,approved,d),true);
    assert.throws(()=>verify([r[0],{...r[1],pairId:'different'}],approved,d),/matching managed/);
    assert.throws(()=>verify([...r,records[0]],approved,d),/matching managed/);
    assert.throws(()=>verify(r,[],d),/Unapproved/);
    assert.throws(()=>verify(r,[{...approved[0],license:'LGPL-2.1-or-later'},approved[1]],d),/Managed GPL/);
}));
