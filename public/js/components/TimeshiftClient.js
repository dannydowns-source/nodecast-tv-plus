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
        this.pendingAttaches = new Set();
        this.handoffRequested = false;
        this.handoffPromise = null;
        this.attachOutcomeUncertain = false;
        this.nonStrictReleaseStarted = false;
    }

    async request(url, options = {}) {
        const response = await this.fetch(this.resolveUrl(url), {
            credentials: 'same-origin',
            cache: 'no-store',
            ...options
        });
        if (!response.ok) {
            let message = 'Timeshift request failed (' + response.status + ')';
            let captureNotStarted = false;
            try {
                const body = await response.json();
                captureNotStarted = body?.dvrCaptureNotStarted === true;
                if (body && typeof body.error === 'string') message = body.error;
            } catch {
                // Keep the safe status-only fallback.
            }
            const error = new Error(message);
            error.status = response.status;
            error.dvrCaptureNotStarted = captureNotStarted;
            throw error;
        }
        return response.status === 204 ? null : response.json();
    }

    attach(sourceId, itemId, options = {}) {
        if (this.closed) return Promise.reject(new Error('Timeshift client has been closed'));
        const operation = this.attachInternal(sourceId, itemId, options);
        this.pendingAttaches.add(operation);
        operation.then(() => this.pendingAttaches.delete(operation), error => {
            this.pendingAttaches.delete(operation);
            if (!error?.dvrCaptureNotStarted) this.attachOutcomeUncertain = true;
        });
        return operation;
    }

    async attachInternal(sourceId, itemId, options = {}) {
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
                body: JSON.stringify({ itemId: String(itemId), ...(options.profile ? {profile: options.profile} : {}) })
            }
        );
        if (!result || !result.viewerLeaseId || !result.playlistUrl || !result.statusUrl || !result.detachUrl || !result.captureId) {
            throw new Error('Timeshift server returned an incomplete viewer lease');
        }
        if (this.closed || generation !== this.generation) {
            await this.release(result, this.handoffRequested);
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

    async release(capture, strict = false) {
        if (!strict) this.nonStrictReleaseStarted = true;
        try {
            const response = await this.request(capture.detachUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    viewerLeaseId: capture.viewerLeaseId,
                    ...(strict ? {releaseImmediately: true} : {})
                }),
                keepalive: true
            });
            if (strict && response?.upstreamReleased !== true) {
                const error = new Error('Previous DVR stream is still in use or its release could not be confirmed');
                error.code = 'DVR_HANDOFF_UNCONFIRMED';
                throw error;
            }
        } catch (error) {
            if (strict) throw error;
            // A stale lease must not overwrite the current channel's status.
            if (this.capture === capture) this.onStatus({ ...capture, phase: 'detach-error', error });
        }
    }

    // Explicit channel handoff is distinct from a best-effort page teardown.
    // Wait for late attach replies and their immediate release before another
    // provider request may begin. Failure is surfaced, never treated as ack.
    closeForHandoff() {
        if (this.handoffPromise) return this.handoffPromise;
        if (this.closed) return Promise.reject(new Error('DVR release was not confirmed'));
        this.closed = true;
        this.handoffRequested = true;
        ++this.generation;
        this.stopStatusPolling();
        const capture = this.capture;
        this.capture = null;
        const operations = [...this.pendingAttaches];
        if (capture) operations.push(this.release(capture, true));
        this.handoffPromise = Promise.allSettled(operations).then(results => {
            const failure = results.find(result => result.status === 'rejected' && !result.reason?.dvrCaptureNotStarted);
            if (failure) throw failure.reason;
            if (this.attachOutcomeUncertain || this.nonStrictReleaseStarted) {
                throw new Error('DVR release was not confirmed');
            }
            return true;
        });
        return this.handoffPromise;
    }

    // Only called after the authenticated BurstSync admission reports that
    // this managed DVR capture was stopped. Do not issue a second detach.
    forgetReleasedCapture() {
        if(this.closed||!this.capture||this.pendingAttaches.size||this.attachOutcomeUncertain||
            this.nonStrictReleaseStarted||this.handoffPromise)return false;
        this.closed=true;this.handoffRequested=true;++this.generation;
        this.stopStatusPolling();this.capture=null;
        this.handoffPromise=Promise.resolve(true);
        return true;
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        await this.detach();
    }
}

window.TimeshiftClient = TimeshiftClient;

