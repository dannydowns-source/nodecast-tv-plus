const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Windows launcher opts in; other deployment security policies remain unchanged.
function provisionWindowsSecrets(env = process.env, io = fs, random = crypto.randomBytes) {
    if (env.NODECAST_WINDOWS_STARTUP !== '1') return;
    if (!env.NODECAST_DATA_DIR) throw new Error('Windows startup requires a data directory.');
    if (process.platform === 'win32' && !env.NODECAST_WINDOWS_SECRET_DIR) throw new Error('Windows authentication secret directory must be provisioned by the launcher.');
    const directory = env.NODECAST_WINDOWS_SECRET_DIR || env.NODECAST_DATA_DIR;
    for (const name of ['JWT_SECRET', 'SESSION_SECRET']) {
        if (env[name]?.trim()) continue;
        const file = path.join(directory, '.' + name.toLowerCase());
        let value;
        try {
            value = io.readFileSync(file, 'utf8').trim();
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            const generated = random(48).toString('hex');
            try {
                io.writeFileSync(file, generated + '\n', { flag: 'wx', mode: 0o600 });
                value = generated;
            } catch (race) {
                if (race.code !== 'EEXIST') throw race;
                value = io.readFileSync(file, 'utf8').trim();
            }
        }
        if (!/^[a-f0-9]{96}$/.test(value)) throw new Error('Invalid persisted Windows secret: ' + name);
        env[name] = value;
    }
}
module.exports = { provisionWindowsSecrets };
