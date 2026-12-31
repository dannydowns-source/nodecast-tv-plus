'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const {probe} = require('./Test-NodeCastHealth');
(async()=>{
 let status=200,build='new-preview';
 const server=http.createServer((req,res)=>{
  if(req.url==='/api/health'){res.statusCode=status;return res.end(JSON.stringify({status:status===200?'ok':'unavailable'}));}
  if(req.url==='/api/version')return res.end(JSON.stringify({version:'2.8.1',build}));
  res.end('<html>Not a health check</html>');
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=server.address().port;
 try {
  await probe(port,null,'new-preview');
  await probe(port,null);
  await assert.rejects(probe(port,null,'old-preview'),/does not match/);
  status=503;
  await assert.rejects(probe(port,null,'new-preview'),/HTTP 503/);
  await assert.rejects(probe(0,null),/Invalid port/);
  console.log('Windows health probe regression passed.');
 } finally { await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1;});
