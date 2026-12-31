const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { provisionWindowsSecrets } = require('../server/config/windowsSecrets');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-windows-'));
try {
    const base = { NODECAST_WINDOWS_STARTUP: '1', NODECAST_DATA_DIR: dir, NODECAST_WINDOWS_SECRET_DIR: dir };
    const first = {...base}; provisionWindowsSecrets(first);
    assert.match(first.JWT_SECRET, /^[a-f0-9]{96}$/);
    assert.notEqual(first.JWT_SECRET, first.SESSION_SECRET);
    const second = {...base}; provisionWindowsSecrets(second);
    assert.deepEqual(second, first);
    const explicit = {...base, JWT_SECRET: 'existing-configured-secret'};
    provisionWindowsSecrets(explicit);
    assert.equal(explicit.JWT_SECRET, 'existing-configured-secret');
    assert.equal(fs.readFileSync(path.join(dir,'.jwt_secret'),'utf8').trim(), first.JWT_SECRET);
    const other = {}; provisionWindowsSecrets(other); assert.deepEqual(other,{});
    fs.writeFileSync(path.join(dir,'.jwt_secret'),'invalid');
    assert.throws(()=>provisionWindowsSecrets({...base}), /Invalid persisted/);
    console.log('Windows secret generation, restart persistence, configured precedence and corrupt-file protection passed.');
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
