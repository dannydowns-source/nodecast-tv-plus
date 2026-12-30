'use strict';

const crypto = require('node:crypto');

const IDENTITY_VERSION = 'nodecast-timeshift-v1';

function requiredPositiveInteger(value, fieldName) {
    const normalized = Number(value);
    if (!Number.isSafeInteger(normalized) || normalized < 1) {
        throw new TypeError(`${fieldName} must be a positive safe integer`);
    }
    return normalized;
}

function requiredRevision(value) {
    const normalized = value === undefined || value === null ? 0 : Number(value);
    if (!Number.isSafeInteger(normalized) || normalized < 0) {
        throw new TypeError('connectionRevision must be a non-negative safe integer');
    }
    return normalized;
}

function requiredText(value, fieldName) {
    if (typeof value !== 'string' || !value.trim() || value.length > 512) {
        throw new TypeError(`${fieldName} must be a non-empty string no longer than 512 characters`);
    }
    return value;
}

function digest(value) {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Create an opaque, versioned identity for one live input.
 *
 * Source ID and connection revision keep separate accounts/credential epochs
 * isolated. Provider item IDs distinguish catalogue entries. M3U stream URL
 * fingerprints distinguish URL changes and quality variants without storing
 * the URL or its embedded credentials in the key.
 */
function createCaptureKey({
    sourceId,
    connectionRevision = 0,
    sourceType,
    itemId,
    streamUrl
} = {}) {
    const normalizedSourceId = requiredPositiveInteger(sourceId, 'sourceId');
    const normalizedRevision = requiredRevision(connectionRevision);
    const normalizedType = requiredText(sourceType, 'sourceType').toLowerCase();
    if (!['xtream', 'm3u'].includes(normalizedType)) {
        throw new TypeError('sourceType must be xtream or m3u');
    }

    const normalizedItemId = requiredText(String(itemId ?? ''), 'itemId');
    let streamFingerprint = null;

    if (normalizedType === 'm3u') {
        const normalizedUrl = requiredText(streamUrl, 'streamUrl');
        let parsed;
        try {
            parsed = new URL(normalizedUrl);
        } catch {
            throw new TypeError('streamUrl must be a valid HTTP or HTTPS URL');
        }
        if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
            throw new TypeError('streamUrl must be a valid HTTP or HTTPS URL');
        }
        streamFingerprint = digest(normalizedUrl);
    }

    const canonicalIdentity = JSON.stringify([
        IDENTITY_VERSION,
        normalizedSourceId,
        normalizedRevision,
        normalizedType,
        normalizedItemId,
        streamFingerprint
    ]);

    return digest(canonicalIdentity);
}

module.exports = {
    IDENTITY_VERSION,
    createCaptureKey
};
