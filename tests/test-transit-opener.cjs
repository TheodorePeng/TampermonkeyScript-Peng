const assert = require('assert');

// Test suite for ShortLink & LinkOpen External Scheme Opener logic

const TRANSIT_HOSTS = new Set([
    'www.shortlink.studio',
    'shortlink.studio',
    'linkopen.app',
    'www.linkopen.app'
]);
const TRANSIT_AUTO_PATH_PREFIX = '/1/';
const BLOCKED_SCHEMES = new Set(['javascript', 'data', 'file', 'chrome', 'chrome-extension', 'about', 'http', 'https']);
const SCHEME_DISPLAY_NAMES = {
    obsidian: 'Obsidian',
    marginnote4app: 'MarginNote 4',
    'mnoperator-peng': 'MarginNote Operator',
    notion: 'Notion',
    slack: 'Slack',
    zoom: 'Zoom',
    figma: 'Figma',
    zotero: 'Zotero',
    kmtrigger: 'Keyboard Maestro',
    hook: 'Hookmark',
    things: 'Things',
    craft: 'Craft'
};

function isTransitHost(hostname) {
    return TRANSIT_HOSTS.has(String(hostname || '').toLowerCase());
}

function getUrlScheme(url) {
    const match = String(url || '').match(/^([a-z][a-z0-9+.-]*):/i);
    return match ? match[1].toLowerCase() : null;
}

function isBlockedScheme(scheme) {
    return BLOCKED_SCHEMES.has(String(scheme || '').toLowerCase());
}

function getAllowedScheme(url) {
    const scheme = getUrlScheme(url);
    if (!scheme) return null;
    if (isBlockedScheme(scheme)) return null;
    return scheme;
}

function getSchemeDisplayName(scheme) {
    if (!scheme) return 'App';
    if (SCHEME_DISPLAY_NAMES[scheme]) return SCHEME_DISPLAY_NAMES[scheme];
    return scheme.charAt(0).toUpperCase() + scheme.slice(1);
}

function extractTransitTarget(href) {
    if (!href) return null;

    let url;
    try {
        url = new URL(href);
    } catch {
        return null;
    }

    if (!isTransitHost(url.hostname)) return null;
    if (!url.pathname.startsWith(TRANSIT_AUTO_PATH_PREFIX)) return null;

    const transitPrefix = url.origin + TRANSIT_AUTO_PATH_PREFIX;
    const fullHref = url.href;
    const prefixIndex = fullHref.indexOf(transitPrefix);
    if (prefixIndex < 0) return null;

    const rawPayload = fullHref.slice(prefixIndex + transitPrefix.length);
    if (!rawPayload) return null;

    try {
        const decodedTarget = decodeURIComponent(rawPayload);
        return decodedTarget;
    } catch {
        // fallback
    }

    const fallbackScheme = getAllowedScheme(rawPayload);
    if (fallbackScheme) return rawPayload;

    return null;
}

function resolveAllowedTransitTarget(href) {
    const targetUrl = extractTransitTarget(href);
    if (!targetUrl) return null;

    const scheme = getAllowedScheme(targetUrl);
    if (!scheme) return null;

    return { targetUrl, scheme };
}

// ----------------------
// Tests
// ----------------------

console.log('Running automated unit tests for ShortLink & LinkOpen Opener...');

// 1. LinkOpen with mnoperator-peng
{
    const input = 'https://linkopen.app/1/mnoperator-peng%3A%2F%2Fshow%2F536e7f81-d39e-497d-abd9-44a44585fe1c%2Fr-41316223f1e46c996bf645df';
    const res = resolveAllowedTransitTarget(input);
    assert(res !== null, 'Should resolve LinkOpen mnoperator-peng URL');
    assert.strictEqual(res.scheme, 'mnoperator-peng');
    assert.strictEqual(res.targetUrl, 'mnoperator-peng://show/536e7f81-d39e-497d-abd9-44a44585fe1c/r-41316223f1e46c996bf645df');
    assert.strictEqual(getSchemeDisplayName(res.scheme), 'MarginNote Operator');
    console.log('✔ Passed: LinkOpen mnoperator-peng resolution');
}

// 2. ShortLink with kmtrigger
{
    const input = 'https://www.shortlink.studio/1/kmtrigger%3A%2F%2Fmacro%3D4B951394-9AF9-4F85-9953-C6782A217337%26value%3Dtest';
    const res = resolveAllowedTransitTarget(input);
    assert(res !== null, 'Should resolve ShortLink kmtrigger URL');
    assert.strictEqual(res.scheme, 'kmtrigger');
    assert.strictEqual(res.targetUrl, 'kmtrigger://macro=4B951394-9AF9-4F85-9953-C6782A217337&value=test');
    assert.strictEqual(getSchemeDisplayName(res.scheme), 'Keyboard Maestro');
    console.log('✔ Passed: ShortLink kmtrigger resolution');
}

// 3. Generic Custom App Scheme (e.g., raycast://, devonthink://, omnifocus://)
{
    const input = 'https://linkopen.app/1/raycast%3A%2F%2Fextensions%2Fmaxnyby%2Fraycast-notification';
    const res = resolveAllowedTransitTarget(input);
    assert(res !== null, 'Should allow generic safe scheme raycast');
    assert.strictEqual(res.scheme, 'raycast');
    assert.strictEqual(res.targetUrl, 'raycast://extensions/maxnyby/raycast-notification');
    assert.strictEqual(getSchemeDisplayName(res.scheme), 'Raycast');
    console.log('✔ Passed: Generic safe custom scheme resolution');
}

// 4. Blocked and Dangerous Schemes
{
    const blockedInputs = [
        'https://linkopen.app/1/javascript%3Aalert(1)',
        'https://linkopen.app/1/data%3Atext%2Fhtml%2C%3Cscript%3Ealert(1)%3C%2Fscript%3E',
        'https://linkopen.app/1/file%3A%2F%2F%2Fetc%2Fpasswd',
        'https://linkopen.app/1/chrome%3A%2F%2Fsettings',
        'https://linkopen.app/1/about%3Ablank',
        'https://linkopen.app/1/https%3A%2F%2Fgoogle.com',
        'https://linkopen.app/1/http%3A%2F%2Fexample.com'
    ];
    for (const input of blockedInputs) {
        const res = resolveAllowedTransitTarget(input);
        assert.strictEqual(res, null, `Should block unsafe scheme: ${input}`);
    }
    console.log('✔ Passed: All unsafe and web schemes properly blocked');
}

// 5. Hostname and Path filtering
{
    assert.strictEqual(resolveAllowedTransitTarget('https://malicious.com/1/obsidian%3A%2F%2Fopen'), null);
    assert.strictEqual(resolveAllowedTransitTarget('https://linkopen.app/about'), null);
    assert.strictEqual(resolveAllowedTransitTarget('https://shortlink.studio/contact'), null);
    console.log('✔ Passed: Invalid hostnames and non-/1/ paths properly ignored');
}

console.log('\nAll 5 automated unit test suites passed successfully! 🎉');
