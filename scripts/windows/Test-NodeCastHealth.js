'use strict';
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
function probe(port, certPath) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.reject(new Error('Invalid port'));
    const cert = certPath ? fs.readFileSync(certPath) : null;
    const transport = cert ? https : http;
    return new Promise((resolve,reject) => {
        const options = {hostname:'127.0.0.1',port,path:'/',timeout:2000};
        if (cert) {
            options.ca = cert;
            options.checkServerIdentity = (host, peer) => {
                const error = require('node:tls').checkServerIdentity(host,peer);
                if (error) return error;
                if (new crypto.X509Certificate(cert).fingerprint256 !== peer.fingerprint256) return new Error('Certificate mismatch');
            };
        }
        const req = transport.get(options,res => {
            res.resume();
            res.on('end',()=>res.statusCode===200 ? resolve() : reject(new Error('Unexpected HTTP status')));
            res.on('error',reject);
        });
        req.on('timeout',()=>req.destroy(new Error('Timeout')));
        req.on('error',reject);
    });
}
module.exports = {probe};
if(require.main===module)probe(Number(process.argv[2]),process.argv[3]).catch(()=>{process.exitCode=1;});
