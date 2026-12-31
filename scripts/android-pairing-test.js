const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const src = fs.readFileSync('android-tv/app/src/main/java/tv/nodecast/enhanced/NodeCastClient.java','utf8');
const method = src.slice(src.indexOf('    static String pair('),src.indexOf('    okhttp3.OkHttpClient.Builder mediaTransport'));
assert.ok(method.includes('tls.startHandshake()'));
const tls = require('node:tls');
const crypto = require('node:crypto');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'nodecast-pair-'));
(async()=>{try {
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
 const ctor=src.slice(src.indexOf('    NodeCastClient('),src.indexOf('    // Pair using')).replace('NodeCastClient(', 'PinTest(');
 fs.writeFileSync(path.join(tmp,'PinTest.java'),'import java.net.*;import java.io.*;public class PinTest {private final URI base;private final javax.net.ssl.X509TrustManager trust;private final javax.net.ssl.SSLSocketFactory sockets;'+ctor+' public static void main(String[] a)throws Exception{PinTest p=new PinTest(a[0],a[1]);try(javax.net.ssl.SSLSocket s=(javax.net.ssl.SSLSocket)p.sockets.createSocket(p.base.getHost(),p.base.getPort())){s.setSoTimeout(5000);s.startHandshake();}}}');
 cp.execFileSync('javac',['PinTest.java'],{cwd:tmp});
 function certificate(name,expired=false){
  const store=path.join(tmp,name+'.p12');
  cp.execFileSync('keytool',['-genkeypair','-alias','test','-keyalg','RSA','-keysize','2048','-dname','CN=localhost','-validity','1','-startdate',expired?'2020/01/01 00:00:00':'-1H','-storetype','PKCS12','-keystore',store,'-storepass','testpass','-keypass','testpass'],{stdio:'ignore'});
  const pfx=fs.readFileSync(store);
  const der=cp.execFileSync('keytool',['-exportcert','-alias','test','-keystore',store,'-storepass','testpass'],{stdio:['ignore','pipe','ignore']});
  return {pfx,pin:crypto.createHash('sha256').update(der).digest('hex').toUpperCase()};
 }
 const a=certificate('a'),b=certificate('b'),expired=certificate('expired',true);
 async function handshake(cert,klass,pin,success){
  const server=tls.createServer({pfx:cert.pfx,passphrase:'testpass'},socket=>{socket.on('error',()=>{});socket.on('data',()=>{unexpected=true;});});
  let unexpected=false;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  try{
   const result=await new Promise(resolve=>cp.execFile('java',[klass,'https://127.0.0.1:'+server.address().port,pin],{cwd:tmp,timeout:15000},(error,stdout,stderr)=>resolve({error,stdout,stderr})));
   assert.equal(!result.error,success,result.stderr);
   if(success&&klass==='PairTest')assert.equal(result.stdout.trim(),cert.pin);
   assert.equal(unexpected,false);
  }finally{await new Promise(resolve=>server.close(resolve));}
 }
 const prefix=a.pin.slice(0,20),wrong=(prefix[0]==='A'?'B':'A')+prefix.slice(1);
 await handshake(a,'PairTest',prefix,true);
 await handshake(a,'PairTest',wrong,false);
 await handshake(b,'PairTest',prefix,false);
 await handshake(expired,'PairTest',expired.pin.slice(0,20),false);
 await handshake(a,'PairTest',prefix.toLowerCase().match(/.{4}/g).join('-'),true);
 await handshake(a,'PinTest',a.pin,true);
 await handshake(b,'PinTest',a.pin,false);
 await handshake(a,'PinTest',a.pin.slice(0,63)+(a.pin[63]==='A'?'B':'A'),false);
 await handshake(expired,'PinTest',expired.pin,false);
 console.log('Nine real TLS handshake checks passed.');
 console.log('Android pairing input validation and credential ordering checks passed.');
} finally {fs.rmSync(tmp,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
