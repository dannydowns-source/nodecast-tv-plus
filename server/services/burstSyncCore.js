'use strict';

const { randomUUID } = require('node:crypto');

const MAX_CHANNELS = 2;
const MAX_WINDOW_MS = 120 * 60 * 1000;
const MAX_INTERVALS = 4096;
const MIN_SAMPLE_COUNT = 3;
const MAX_EVIDENCE_AGE_MS = 15 * 60 * 1000;

const finite = n => typeof n === 'number' && Number.isFinite(n);
const time = n => Number.isSafeInteger(n) && n >= 0;
const validKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * Capability evidence must come from an authorized server-side provider adapter,
 * never from a client claim, archive icon, provider name or playlist alone.
 * Unknown/unsupported sources retain ordinary single-channel playback.
 */
function assessCapability(evidence, now = Date.now()) {
    const denied = reason => ({ supported: false, mode: 'single', reason });
    if (!evidence || evidence.authorized !== true || evidence.replayAuthorized !== true)
        return denied('replay_not_authorized');
    if (!validKey(evidence.accountKey) || evidence.accountLimit !== 1 || evidence.externalConnections !== 0 || evidence.globalExclusivityVerified !== true ||
        evidence.existingInputClosed !== true)
        return denied('exclusive_connection_unconfirmed');
    if (evidence.timestamped !== true || evidence.exactRange !== true ||
        evidence.independentRanges !== true)
        return denied('exact_replay_unconfirmed');
    const { observations, retentionMs, availableDelayMs, switchMs } = evidence;
    if (!time(now) || !time(retentionMs) || retentionMs < 60000 ||
        !time(availableDelayMs) || availableDelayMs >= Math.min(retentionMs, MAX_WINDOW_MS) ||
        !time(switchMs) || !Array.isArray(observations) ||
        observations.length < MIN_SAMPLE_COUNT * MAX_CHANNELS || observations.length > 30)
        return denied('evidence_incomplete');
    const channelCounts = new Map();
    const sampleRanges = new Map();
    let conservativeRate = Infinity;
    for (const sample of observations) {
        if (!sample || !validKey(sample.channelKey) || !time(sample.at) ||
            sample.at > now || now - sample.at > MAX_EVIDENCE_AGE_MS ||
            !time(sample.mediaMs) || sample.mediaMs !== 12000 ||
            !time(sample.startMs) || !time(sample.endMs) || sample.endMs-sample.startMs!==sample.mediaMs ||
            sample.startMs<Math.max(0,sample.at-Math.min(retentionMs,MAX_WINDOW_MS)) ||
            sample.endMs>sample.at-availableDelayMs ||
            !time(sample.elapsedMs) || sample.elapsedMs === 0 ||
            sample.exactRangeConfirmed !== true || sample.releaseConfirmed !== true)
            return denied('evidence_invalid_or_stale');
        const prior=sampleRanges.get(sample.channelKey)||[];
        if(prior.some(r=>r.startMs<sample.endMs&&sample.startMs<r.endMs))
            return denied('measurement_ranges_overlap');
        prior.push({startMs:sample.startMs,endMs:sample.endMs});sampleRanges.set(sample.channelKey,prior);
        channelCounts.set(sample.channelKey, (channelCounts.get(sample.channelKey) || 0) + 1);
        conservativeRate = Math.min(conservativeRate, sample.mediaMs / sample.elapsedMs);
    }
    if (channelCounts.size !== MAX_CHANNELS || [...channelCounts.values()].some(n => n < MIN_SAMPLE_COUNT))
        return denied('both_channels_unverified');
    // 20% headroom; include handoff overhead conservatively for a 12s burst.
    const effectiveRate = 12000 / (12000 / conservativeRate + switchMs);
    if (!finite(effectiveRate) || effectiveRate < MAX_CHANNELS * 1.2)
        return denied('insufficient_capture_capacity');
    return { supported: true, mode: 'delayed-dual', reason: 'verified', accountKey: evidence.accountKey,
        rate: conservativeRate, effectiveRate, retentionMs: Math.min(retentionMs, MAX_WINDOW_MS),
        availableDelayMs, switchMs, expiresAt: Math.min(...observations.map(s => s.at + MAX_EVIDENCE_AGE_MS)),
        channelKeys: [...channelCounts.keys()].sort() };
}

/**
 * One active upstream operation per canonical provider-account identity, across
 * all channels handled by this coordinator. A failed or uncertain close NEVER
 * releases the slot. A production adapter must share the same coordinator with
 * all other upstream playback paths or prove them stopped before starting.
 */
class ConnectionGuard {
    #slots = new Map();
    #reservations = new Map();
    #ordinary = new Map();
    #ordinaryLimit = 4096;
    #admission = null;

    /**
     * A global ordinary-media barrier for routes whose provider identity or
     * aliases are not yet fully proven. Normal playback retains its existing
     * concurrency policy when BurstSync is inactive; a BurstSync reservation
     * cannot coexist with any ordinary upstream lease.
     */
    // Read-only snapshot for synchronous delivery of ordinary media URLs.
    // It is NOT a lease and cannot prove that previously issued URLs are idle.
    blocksOrdinaryMedia() {
        return !!(this.#admission || this.#slots.size || this.#reservations.size);
    }

    beginOrdinary() {
        if (this.blocksOrdinaryMedia() || this.#ordinary.size >= this.#ordinaryLimit)
            throw fail('connection_busy', 'Exclusive upstream operation or ownership limit reached.');
        const token = randomUUID();
        this.#ordinary.set(token, 'active');
        return token;
    }

    ordinaryStatus() {
        const states = [...this.#ordinary.values()];
        return { active: states.filter(s => s === 'active').length,
            closing: states.filter(s => s === 'closing').length,
            quarantined: states.filter(s => s === 'quarantined').length };
    }

    // A browser disconnect, HTTP EOF, elapsed timer or attempted kill is not
    // provider closure proof. Keep the lease until the trusted adapter proves
    // release; the exact same lease may be recovered after an uncertain close.
    async finishOrdinary(token, confirmClosed) {
        const state = this.#ordinary.get(token);
        if (!['active', 'quarantined'].includes(state) || typeof confirmClosed !== 'function')
            return false;
        this.#ordinary.set(token, 'closing');
        let closed = false;
        try { closed = await confirmClosed(token) === true; }
        catch { /* fail closed */ }
        if (closed) this.#ordinary.delete(token);
        else this.#ordinary.set(token, 'quarantined');
        return closed;
    }

    // Admission spans capability measurement, the handoff, live playback,
    // and final journal cleanup. Ordinary input cannot slip into the gap
    // between two otherwise independent session reservations.
    beginAdmission(accountKey) {
        if(!validKey(accountKey)||this.#admission||this.#ordinary.size||this.#slots.size||this.#reservations.size)
            throw fail('connection_busy','An upstream operation already owns the admission barrier.');
        const token=randomUUID();
        this.#admission={accountKey,token};
        return token;
    }

    // Reserve the admission barrier before asking a trusted DVR owner to
    // stop. Existing leases may drain, but no new ordinary lease, session
    // reservation or replay operation may start while any remains.
    beginHandoff(accountKey, ordinaryTokens) {
        if(!validKey(accountKey)||this.#admission||!this.#ordinary.size||
            this.#slots.size||this.#reservations.size||
            !Array.isArray(ordinaryTokens)||ordinaryTokens.length!==this.#ordinary.size||
            new Set(ordinaryTokens).size!==ordinaryTokens.length||
            ordinaryTokens.some(token=>this.#ordinary.get(token)!=='active'))
            throw fail('connection_busy','Exclusive handoff cannot begin.');
        const token=randomUUID();
        this.#admission={accountKey,token,handoff:true};
        return token;
    }

    ownsHandoff(accountKey,token) {
        return this.#admission?.handoff===true&&this.#admission.accountKey===accountKey&&this.#admission.token===token;
    }

    handoffDrained(token) {
        return this.#admission?.token===token&&this.#admission.handoff===true&&
            this.#ordinary.size===0&&!this.#slots.size&&!this.#reservations.size;
    }

    endAdmission(token) {
        if(!token||this.#admission?.token!==token||this.#slots.size||this.#reservations.size||
            (this.#admission.handoff&&this.#ordinary.size))return false;
        this.#admission=null;
        return true;
    }

    reserveSession(accountKey,admissionToken) {
        if (!validKey(accountKey) || this.#ordinary.size || this.#slots.size || this.#reservations.size ||
            (this.#admission ? this.#admission.accountKey!==accountKey||this.#admission.token!==admissionToken :
                admissionToken!==undefined))
            throw fail('connection_busy', 'An upstream operation or session already owns this account.');
        const token = randomUUID();
        this.#reservations.set(accountKey, token);
        return token;
    }

    releaseSession(accountKey, token) {
        if (!token || this.#reservations.get(accountKey) !== token || this.#slots.has(accountKey)) return false;
        this.#reservations.delete(accountKey);
        return true;
    }

    status(accountKey) {
        const slot = this.#slots.get(accountKey);
        const reserved = this.#reservations.has(accountKey);
        return slot ? { state: slot.state, operationId: slot.operationId, reserved } : { state: 'idle', reserved };
    }

    async run(accountKey, { capture, confirmClosed, sessionToken }) {
        if (!validKey(accountKey) || typeof capture !== 'function' || typeof confirmClosed !== 'function')
            throw fail('invalid_operation', 'A canonical account and trusted capture/close adapter are required.');
        if (this.#ordinary.size || this.#slots.size || !sessionToken || this.#reservations.get(accountKey) !== sessionToken)
            throw fail('connection_busy', 'The previous upstream operation is still active or unconfirmed.');
        const slot = { state: 'capturing', operationId: randomUUID() };
        this.#slots.set(accountKey, slot);
        let result, captureError, failed = false;
        try {
            result = await capture(slot.operationId);
        } catch (error) {
            failed = true;
            captureError = error;
        }
        slot.state = 'closing';
        let closed = false;
        try { closed = await confirmClosed(slot.operationId) === true; }
        catch { /* uncertainty must retain ownership */ }
        if (!closed) {
            slot.state = 'quarantined';
            throw fail('release_unconfirmed', 'Upstream closure could not be established; further capture is blocked.');
        }
        this.#slots.delete(accountKey);
        if (failed) throw captureError;
        return result;
    }

    // Recovery requires fresh closure proof for the SAME quarantined operation.
    async recover(accountKey, operationId, confirmClosed) {
        const slot = this.#slots.get(accountKey);
        if (!slot || slot.state !== 'quarantined' || slot.operationId !== operationId ||
            typeof confirmClosed !== 'function') return false;
        slot.state = 'recovering';
        let closed = false;
        try { closed = await confirmClosed(operationId) === true; }
        catch { /* remain blocked */ }
        if (closed) this.#slots.delete(accountKey);
        else slot.state = 'quarantined';
        return closed;
    }
}

/** Timeline inventory contains verified, locally playable half-open intervals.
 * Do not credit a timestamp reported by a provider until media is validated.
 * Never bridge a gap with tolerance, interpolation, or wall-clock guesses.
 */
class TimestampInventory {
    #ranges = [];
    constructor(windowMs = MAX_WINDOW_MS) {
        if (!time(windowMs) || windowMs === 0 || windowMs > MAX_WINDOW_MS)
            throw fail('invalid_window', 'Invalid rolling buffer window.');
        this.windowMs = windowMs;
    }
    get ranges() { return this.#ranges.map(r => ({ ...r })); }

    add({ startMs, endMs, verified }) {
        if (!time(startMs) || !time(endMs) || endMs <= startMs ||
            endMs - startMs > this.windowMs || verified !== true)
            throw fail('invalid_interval', 'Only verified media intervals may be indexed.');
        const combined = [...this.#ranges, { startMs, endMs }].sort((a,b) => a.startMs-b.startMs);
        const merged = [];
        for (const range of combined) {
            const previous = merged.at(-1);
            if (previous && previous.endMs >= range.startMs)
                previous.endMs = Math.max(previous.endMs, range.endMs);
            else merged.push({ ...range });
        }
        const cutoff = Math.max(0, merged.at(-1).endMs - this.windowMs);
        const retained = merged.filter(r => r.endMs > cutoff)
            .map(r => ({ startMs: Math.max(cutoff, r.startMs), endMs: r.endMs }));
        if (retained.length > MAX_INTERVALS)
            throw fail('inventory_limit', 'Timestamp inventory fragmentation exceeded safe bounds.');
        this.#ranges = retained;
    }
    // Drop data evicted from the rolling storage, preserving exact holes.
    evict(startMs, endMs) {
        if (!time(startMs) || !time(endMs) || endMs <= startMs)
            throw fail('invalid_interval', 'Invalid eviction interval.');
        const ranges = this.#ranges.flatMap(r => {
            if (r.endMs <= startMs || r.startMs >= endMs) return [{ ...r }];
            const result = [];
            if (r.startMs < startMs) result.push({ startMs: r.startMs, endMs: startMs });
            if (r.endMs > endMs) result.push({ startMs: endMs, endMs: r.endMs });
            return result;
        });
        if (ranges.length > MAX_INTERVALS)
            throw fail('inventory_limit', 'Timestamp inventory fragmentation exceeded safe bounds.');
        this.#ranges = ranges;
    }
    contiguousMs(playheadMs) {
        if (!time(playheadMs)) throw fail('invalid_timestamp', 'Invalid playhead.');
        const containing = this.#ranges.find(r => r.startMs <= playheadMs && playheadMs < r.endMs);
        return containing ? containing.endMs - playheadMs : 0;
    }
    firstGap(startMs, endMs) {
        if (!time(startMs) || !time(endMs) || endMs <= startMs)
            throw fail('invalid_interval', 'Invalid requested time window.');
        let cursor = startMs;
        for (const r of this.#ranges) {
            if (r.endMs <= cursor) continue;
            if (r.startMs > cursor) return { startMs: cursor, endMs: Math.min(endMs, r.startMs) };
            cursor = Math.max(cursor, r.endMs);
            if (cursor >= endMs) return null;
        }
        return { startMs: cursor, endMs };
    }
}

/**
 * StreamPilot/BufferIQ first-pass planner. Exactly two slots, one capture action
 * per tick. Select the least protected playhead and recover its FIRST hole.
 * Do not request media beyond the observed replay edge or retention window.
 * Caller must serialize every planned action through ConnectionGuard and index
 * only locally validated media; a plan is not evidence of delivery.
 */
function planBurst({ capability, channels, now, startBufferMs = 24000,
    burstMs = 12000, minimumBufferMs = 8000, playing = false }) {
    const fallback = reason => ({ action: 'single', reason });
    if (!time(now) || !capability?.supported || capability.mode !== 'delayed-dual' ||
        !time(capability.expiresAt) || now >= capability.expiresAt ||
        !finite(capability.rate) || capability.rate <= 0 ||
        !time(capability.switchMs) || !time(capability.retentionMs) ||
        !time(capability.availableDelayMs) || !Array.isArray(capability.channelKeys) ||
        !Array.isArray(channels) || channels.length !== MAX_CHANNELS)
        return fallback('capability_unconfirmed');
    if (!time(startBufferMs) || !time(burstMs) || !time(minimumBufferMs) ||
        burstMs < 4000 || burstMs > 30000 || minimumBufferMs < 4000 ||
        startBufferMs < minimumBufferMs || startBufferMs > 120000)
        return fallback('invalid_buffer_policy');
    const ids = channels.map(c => c?.key);
    if (new Set(ids).size !== MAX_CHANNELS ||
        ids.some(id => !validKey(id) || !capability.channelKeys.includes(id)) ||
        channels.some(c => !(c.inventory instanceof TimestampInventory) || !time(c.playheadMs) ||
            (c.wholeRangeMs!==undefined&&(c.wholeRangeMs!==12000||c.wholeRangeMs>burstMs||!time(c.captureAnchorMs)))))
        return fallback('channel_unverified');
    const edge = Math.max(0, now - capability.availableDelayMs);
    const oldest = Math.max(0, now - capability.retentionMs);
    const candidates = channels.map(c => ({ ...c, bufferMs: c.inventory.contiguousMs(c.playheadMs) }))
        .sort((a,b) => a.bufferMs-b.bufferMs || a.key.localeCompare(b.key));
    // Media beyond an expired hole cannot restore uninterrupted playback.
    if (candidates.some(c => c.playheadMs + c.bufferMs < oldest))
        return fallback('unrecoverable_gap');
    const target = playing ? startBufferMs + burstMs : startBufferMs;
    const needs = candidates.filter(c => c.bufferMs < target);
    if (!needs.length) return { action: playing ? 'wait' : 'ready', reason: 'buffers_protected' };
    for (const c of needs) {
        const start = c.playheadMs + c.bufferMs;
        const quantum=c.wholeRangeMs;
        // Admission proved only exact whole objects for this channel. Do not
        // turn a moving browser playhead into an arbitrary fractional range.
        // Extend by at most one measured burst, but never past replay edge or
        // across an already stored interval. Flexible HLS keeps prefix repair.
        const horizon = Math.min(edge, quantum?Math.max(c.playheadMs+target,start+quantum):c.playheadMs+target);
        if (horizon - start < (quantum||4000)) continue;
        const gap = c.inventory.firstGap(start, horizon);
        if (!gap) continue;
        if(quantum&&(gap.startMs<c.captureAnchorMs||
            (gap.startMs-c.captureAnchorMs)%quantum!==0||gap.endMs-gap.startMs<quantum))continue;
        const endMs = quantum?gap.startMs+quantum:Math.min(gap.endMs, gap.startMs + burstMs);
        // Require enough non-target buffered media to survive the capture and
        // confirmed connection handoff. Below the threshold, stop dual playback.
        const estimatedMs = Math.ceil((endMs-gap.startMs) / capability.rate + capability.switchMs);
        if (playing && candidates.some(other =>
            other.bufferMs < estimatedMs + minimumBufferMs))
            return fallback('buffer_guard');
        return { action: 'capture', channelKey: c.key, startMs: gap.startMs,
            endMs, estimatedMs, reason: 'first_gap', buffers: candidates.map(({key,bufferMs}) => ({key,bufferMs})) };
    }
    if (playing && candidates.some(c => c.bufferMs < minimumBufferMs))
        return fallback('replay_edge_unavailable');
    return { action: 'wait', reason: 'awaiting_replay_edge' };
}

// Pure policy only. Playback integration must preserve audio pitch and ramp rate.
function driftRate({ driftMs, bufferMs, minimumBufferMs = 8000 }) {
    if (!finite(driftMs) || !finite(bufferMs) || !finite(minimumBufferMs) ||
        minimumBufferMs < 4000 || bufferMs < minimumBufferMs * 2 || driftMs <= 2000) return 1;
    return Math.min(1.20, 1 + (driftMs-2000)/30000);
}

module.exports = { assessCapability, ConnectionGuard, TimestampInventory, planBurst, driftRate };
