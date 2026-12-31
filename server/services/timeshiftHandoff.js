'use strict';

// A signal being sent is not proof that the process has closed its input.
// Strict handoff fails closed if neither exit nor close is confirmed.
function confirmChildRelease(child, { schedule = setTimeout, cancel = clearTimeout,
    graceMs = 3000, forceWaitMs = 3000 } = {}) {
    if (!child || child.exitCode != null || child.signalCode != null) return Promise.resolve();
    return new Promise((resolve, reject) => {
        let timer;
        let settled = false;
        const finish = error => {
            if (settled) return;
            settled = true;
            if (timer) cancel(timer);
            child.removeListener('close', onClose);
            child.removeListener('exit', onExit);
            if (error) reject(error);
            else resolve();
        };
        const onClose = () => finish();
        const onExit = () => finish();
        const failure = () => Object.assign(new Error('Previous timeshift recorder release could not be confirmed'), {statusCode:503});
        child.once('close', onClose);
        child.once('exit', onExit);
        try {
            child.kill('SIGTERM');
            if (settled) return;
            timer = schedule(() => {
                try {
                    child.kill('SIGKILL');
                    if (settled) return;
                    timer = schedule(() => finish(failure()), forceWaitMs);
                    timer.unref?.();
                } catch { finish(failure()); }
            }, graceMs);
            timer.unref?.();
        } catch { finish(failure()); }
    });
}

module.exports = { confirmChildRelease };
