/**
 * Timeshift client lifecycle for authenticated browser playback.
 *
 * This controller owns the per-tab viewer lease. The server shares one capture
 * across viewers, while each browser tab gets its own lease and playlist URL.
 */
class TimeshiftClient {
    constructor(options = {}) {
        this.fetch = options.fetch || window.fetch.bind(window);
        this.resolveUrl = options.resolveUrl || (value => NodeCastUrl.resolve(value));
        this.capture = null;
        this.statusTimer = null;
        this.onStatus = options.onStatus || (() => {});
        this.closed = false;
        this.generation = 0;
        this.pollingCapture = null;
    }

    async request(url, options = {}) {
        const response = await this.fetch(this.resolveUrl(url), {
            credentials: 'same-origin',
            cache: 'no-store',
            ...options
        });
        if (!response.ok) {
            let message = 'Timeshift request failed (' + response.status + ')';
            try {
                const body = await response.json();
                if (body && typeof body.error === 'string') message = body.error;
            } catch {
                // Keep the safe status-only fallback.
            }
            const error = new Error(message);
            error.status = response.status;
            throw error;
        }
        return response.status === 204 ? null : response.json();
    }

    async attach(sourceId, itemId) {
        if (this.closed) throw new Error('Timeshift client has been closed');
        const generation = ++this.generation;
        this.stopStatusPolling();
        const previous = this.capture;
        this.capture = null;
        if (previous) await this.release(previous);
        if (this.closed || generation !== this.generation) return null;
        const result = await this.request(
            '/api/timeshift/sources/' + encodeURIComponent(String(sourceId)) + '/attach',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ itemId: String(itemId) })
            }
        );
        if (!result || !result.viewerLeaseId || !result.playlistUrl || !result.statusUrl || !result.detachUrl || !result.captureId) {
            throw new Error('Timeshift server returned an incomplete viewer lease');
        }
        if (this.closed || generation !== this.generation) {
            await this.release(result);
            return null;
        }
        this.capture = result;
        this.onStatus({ ...result, phase: 'attached' });
        this.startStatusPolling();
        return { ...result };
    }

    startStatusPolling() {
        this.stopStatusPolling();
        this.statusTimer = setInterval(async () => {
            if (!this.capture || this.closed) return;
            const capture = this.capture;
            if (this.pollingCapture === capture) return;
            this.pollingCapture = capture;
            try {
                const status = await this.request(capture.statusUrl);
                if (this.capture !== capture) return;
                Object.assign(this.capture, status);
                this.onStatus({ ...this.capture, phase: 'updated' });
            } catch (error) {
                if (this.capture === capture) this.onStatus({ ...capture, phase: 'error', error });
            } finally {
                if (this.pollingCapture === capture) this.pollingCapture = null;
            }
        }, 2000);
    }

    stopStatusPolling() {
        if (this.statusTimer) clearInterval(this.statusTimer);
        this.statusTimer = null;
    }

    getPlaylistUrl() {
        return this.capture?.playlistUrl || null;
    }

    getStatus() {
        return this.capture ? { ...this.capture } : null;
    }

    async detach() {
        ++this.generation;
        this.stopStatusPolling();
        const capture = this.capture;
        this.capture = null;
        if (capture) await this.release(capture);
    }

    async release(capture) {
        try {
            await this.request(capture.detachUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ viewerLeaseId: capture.viewerLeaseId }),
                keepalive: true
            });
        } catch (error) {
            // A stale lease must not overwrite the current channel's status.
            if (this.capture === capture) this.onStatus({ ...capture, phase: 'detach-error', error });
        }
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        await this.detach();
    }
}

window.TimeshiftClient = TimeshiftClient;
