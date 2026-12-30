/* Authenticated, disposable archive conversion session. */
class ArchiveClient {
    constructor({ onFailure = () => {}, fetcher = (...args) => fetch(...args), pollMs = 1000 } = {}) {
        this.fetcher = fetcher;
        this.onFailure = onFailure;
        this.pollMs = pollMs;
        this.controller = new AbortController();
        this.session = null;
        this.pending = null;
        this.closed = false;
        this.timer = null;
        this.checking = false;
    }

    async request(url, options = {}) {
        const response = await this.fetcher(url, { credentials: 'same-origin', cache: 'no-store', ...options });
        if (!response.ok) throw new Error('Replay request failed (' + response.status + ')');
        return response.status === 204 ? null : response.json();
    }

    async start(sourceId, itemId, programme) {
        if (this.closed || this.pending || this.session) throw new Error('Replay session already used');
        // Do not cancel the start POST on a channel switch: we need its
        // returned session ID to release a server job that has already begun.
        const startController = new AbortController();
        const timeout = setTimeout(() => startController.abort(), 60000);
        this.pending = this.request(NodeCastUrl.resolve('/api/archive/sources/' + encodeURIComponent(sourceId) + '/start'), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            signal: startController.signal,
            body: JSON.stringify({ ...programme, itemId: String(itemId) })
        }).then(session => { this.session = session; return session; }).finally(() => clearTimeout(timeout));
        const session = await this.pending;
        if (this.closed) return null;
        const deadline = Date.now() + 65000;
        while (!this.closed && Date.now() < deadline) {
            const status = await this.request(session.statusUrl, { signal: this.controller.signal });
            if (this.closed) return null;
            if (status.state === 'failed') throw new Error('Replay conversion failed');
            if (status.ready) {
                this.startHeartbeat();
                return session.playlistUrl;
            }
            await new Promise(resolve => setTimeout(resolve, this.pollMs));
        }
        if (this.closed) return null;
        throw new Error('Replay conversion timed out');
    }

    startHeartbeat() {
        this.timer = setInterval(async () => {
            if (this.closed || this.checking) return;
            this.checking = true;
            try {
                const status = await this.request(this.session.statusUrl, { signal: this.controller.signal });
                if (!this.closed && status.state === 'failed') this.onFailure();
            } catch {
                if (!this.closed) this.onFailure();
            } finally { this.checking = false; }
        }, 30000);
    }

    close() {
        if (this.closePromise) return this.closePromise;
        this.closed = true;
        this.controller.abort();
        clearInterval(this.timer);
        this.closePromise = (async () => {
            await this.pending?.catch(() => {});
            const session = this.session;
            this.session = null;
            if (session?.stopUrl) {
                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), 5000);
                try {
                    await this.request(session.stopUrl, { method: 'POST', keepalive: true, signal: controller.signal });
                } catch { /* Server idle expiry remains the final cleanup guard. */ }
                finally { clearTimeout(timeout); }
            }
        })();
        return this.closePromise;
    }
}

window.ArchiveClient = ArchiveClient;
