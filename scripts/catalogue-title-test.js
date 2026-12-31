const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ctx=vm.createContext({window:{}});
vm.runInContext(fs.readFileSync('public/js/components/MovieMetadata.js','utf8')+'\nthis.format=MovieMetadata.displayTitle;',ctx);
for(const [input,expected] of [['4K-AMZ - Ministry of Love','Ministry of Love'],['HD-NF - Stranger Things','Stranger Things'],['EN - AMZ - Stargate SG-1','Stargate SG-1'],['HEVC - HD - Movie Title','Movie Title'],['The HD Movie','The HD Movie']])assert.equal(ctx.format(input),expected);
console.log('Catalogue title tests passed');
