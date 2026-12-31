'use strict';
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
async function probe(port, certPath, expectedBuild) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
    const cert = certPath ? fs.readFileSync(certPath) : null;
    const transport = cert ? https : http;
    const requestJSON = path => new Promise((resolve,reject) => {
        const options = {hostname:'127.0.0.1',port,path,timeout:3000,headers:{'Cache-Control':'no-cache'}};
        if (cert) {
            options.ca = cert;
            options.checkServerIdentity = (host, peer) => {
                const error = require('node:tls').checkServerIdentity(host,peer);
                if (error) return error;
                if (new crypto.X509Certificate(cert).fingerprint256 !== peer.fingerprint256) return new Error('Certificate mismatch');
            };
        }
        const req = transport.get(options,res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => {
                body += chunk;
                if (body.length > 16384) req.destroy(new Error('Unexpected response size'));
            });
            res.on('end',()=>{
                if (res.statusCode !== 200) return reject(new Error(path+' HTTP '+res.statusCode));
                try { resolve(JSON.parse(body)); } catch { reject(new Error(path+' invalid JSON')); }
            });
            res.on('error',reject);
        });
        req.on('timeout',()=>req.destroy(new Error('Timeout')));
        req.on('error',reject);
    });
    const health = await requestJSON('/api/health');
    if (health.status !== 'ok') throw new Error('Server is not healthy');
    if (expectedBuild) {
        const version = await requestJSON('/api/version');
        if (version.build !== expectedBuild) throw new Error('Running server build does not match the upgrade');
    }
}
module.exports = {probe};
if(require.main===module)probe(Number(process.argv[2]),process.argv[3] === '-' ? null : process.argv[3],process.argv[4]).catch(error=>{console.error('Health check:',error.code || error.message);process.exitCode=1;});
