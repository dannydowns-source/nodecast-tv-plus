'use strict';
const {titleParts}=require('./tmdbMetadata');
function identity(item){
 if(!item||!['movie','series'].includes(item.type)||item.sourceId==null)return null;
 const raw=String(item.title||'').trim();
 const stripped=raw.replace(/\s+(?:\[(?:4K|UHD|FHD|HD|SD|HEVC|RAW)\]|\((?:4K|UHD|FHD|HD|SD|HEVC|RAW)\))$/i,'');
 const p=titleParts(stripped),year=String(item.year||p.year||'');
 if(!/^(19|20)\d{2}$/.test(year)||!p.title)return null;
 const title=p.title.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
 return JSON.stringify([item.sourceId,item.type,title,year,item.language||'',item.edition||'']);
}
function group(items){
 const buckets=new Map(),result=[];
 for(const item of items){const key=identity(item);if(!key){result.push({primary:item,variants:[item]});continue;}
 let bucket=buckets.get(key);if(!bucket){bucket={primary:item,variants:[item]};buckets.set(key,bucket);result.push(bucket);continue;}
 const ids=new Set([...bucket.variants,item].map(x=>x.tmdbId).filter(Boolean));
 if(ids.size>1){result.push({primary:item,variants:[item]});continue;}
 bucket.variants.push(item);
 }
 return result;
}
module.exports={identity,group};
