// Enhanced preview discovery only. Never installs or executes downloaded code.
const REPO='dannydowns-source/nodecast-tv-plus';
function selectPreview(releases,currentBuild){
 if(!Array.isArray(releases))return null;
 const candidates=releases.filter(r=>r&&!r.draft&&r.prerelease===true&&/^enhanced-preview-[a-f0-9]{12}$/.test(r.tag_name)&&r.html_url==='https://github.com/'+REPO+'/releases/tag/'+r.tag_name&&Number.isFinite(Date.parse(r.published_at))).sort((a,b)=>Date.parse(b.published_at)-Date.parse(a.published_at));
 const latest=candidates[0];if(!latest)return null;
 const build=latest.tag_name.slice(-12);
 const current=typeof currentBuild==='string'&&/^[a-f0-9]{12}$/.test(currentBuild)?currentBuild:null;
 return {build,currentBuild:current,releaseUrl:latest.html_url,publishedAt:latest.published_at,updateAvailable:current===null?null:current!==build};
}
module.exports={selectPreview,REPO};
