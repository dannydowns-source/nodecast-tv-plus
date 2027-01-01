'use strict';

const { createHmac } = require('node:crypto');

/**
 * Derive an opaque conservative Xtream account group from a trusted stored
 * source, not from query/body input, display name, item ID or source ID.
 *
 * The same hostname + exact username is grouped even if the transport,
 * port, path, source row or credential revision differs. This intentionally
 * over-groups some installations rather than risk an extra connection.
 * Password changes do not split ownership. Different DNS aliases, M3U
 * providers, and externally active clients cannot be proven independent by
 * this key. The global ordinary-media barrier remains mandatory.
 */
function createProviderAccountKey(source, secret) {
    if (!source || source.type !== 'xtream' || source.enabled !== true && source.enabled !== 1 ||
        typeof source.username !== 'string' || !source.username.trim() ||
        source.username.length > 512 || typeof source.password !== 'string' ||
        !source.password.length || typeof source.url !== 'string' ||
        (typeof secret !== 'string' && !Buffer.isBuffer(secret)) ||
        Buffer.byteLength(secret) < 32) return null;
    let url;
    try { url = new URL(source.url); } catch { return null; }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname ||
        url.username || url.password || url.search || url.hash) return null;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!hostname) return null;
    return createHmac('sha256', secret)
        .update(JSON.stringify(['nodecast-provider-account-v1', hostname, source.username]))
        .digest('hex');
}

/**
 * Verify a pair using authoritative server-side channel resolution.
 * A key is merely a candidate identity, never proof of account entitlements,
 * source alias equivalence, external connection counts or replay timing.
 */
function identifyResolvedPair(resolved, secret) {
    const denied = {supported:false,mode:'single',reason:'account_identity_unconfirmed'};
    if (!Array.isArray(resolved) || resolved.length !== 2 ||
        resolved.some(r => !r || !Number.isSafeInteger(r.sourceId) || r.sourceId < 1 ||
            !r.source || Number(r.source.id) !== r.sourceId ||
            typeof r.key !== 'string' || !/^[a-f0-9]{64}$/.test(r.key) ||
            r.source.contentVisibility?.live === false ||
            !/^\d+$/.test(String(r.channel?.item_id??''))) ||
        resolved[0].key === resolved[1].key ||
        String(resolved[0].channel.item_id).replace(/^0+(?=\d)/,'')===String(resolved[1].channel.item_id).replace(/^0+(?=\d)/,'')) return denied;
    const accountKeys = resolved.map(r => createProviderAccountKey(r.source, secret));
    if (!accountKeys[0] || accountKeys[0] !== accountKeys[1]) return denied;
    return {supported:true,accountKey:accountKeys[0],channelKeys:resolved.map(r=>r.key)};
}

module.exports = { createProviderAccountKey, identifyResolvedPair };
