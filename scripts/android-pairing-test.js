const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const src = fs.readFileSync('android-tv/app/src/main/java/tv/nodecast/enhanced/NodeCastClient.java','utf8');
const method = src.slice(src.indexOf('    static String pair('),src.indexOf('    okhttp3.OkHttpClient.Builder mediaTransport'));
assert.ok(method.includes('tls.startHandshake()'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'nodecast-pair-'));
try {
 fs.writeFileSync(path.join(tmp,'PairTest.java'), 'import java.net.*;import java.io.*;import java.nio.charset.StandardCharsets;public class PairTest { private static int port(URI u){return u.getPort()==-1?443:u.getPort();}'+method+' public static void main(String[] args)throws Exception{System.out.println(pair(args[0],args[1]));}}');
 cp.execFileSync('javac',['PairTest.java'],{cwd:tmp});
 const run=(url,code)=>cp.spawnSync('java',['PairTest',url,code],{cwd:tmp,encoding:'utf8',timeout:15000});
 for(const url of ['http://localhost','https://user@localhost','https://localhost/path','https://localhost?x=1','https://localhost#x']){
  const r=run(url,'A'.repeat(20));assert.notEqual(r.status,0);assert.match(r.stderr,/Windows HTTPS server address/);
 }
 for(const code of ['123456','Z'.repeat(20),'A'.repeat(19),'A'.repeat(21)]){
  const r=run('https://localhost',code);assert.notEqual(r.status,0);assert.match(r.stderr,/20-character Windows pairing code/);
 }
 const activity=fs.readFileSync('android-tv/app/src/main/java/tv/nodecast/enhanced/MainActivity.java','utf8');
 assert.match(activity,/NodeCastClient\.pair\(url,normalized\)[\s\S]*?new NodeCastClient\(url,verifiedPin\);next\.login/);
 assert.match(activity,/putString\("fingerprint",verifiedPin\)/);
 console.log('Android pairing input validation and credential ordering checks passed.');
} finally {fs.rmSync(tmp,{recursive:true,force:true});}
