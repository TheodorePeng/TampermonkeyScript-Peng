// ==UserScript==
// @name         ShortLink & LinkOpen External Scheme Opener
// @namespace    http://tampermonkey.net/
// @version      0.2.1
// @description  极速静默打开 ShortLink 及 LinkOpen 包装的外部协议链接，瞬间关闭中转页，无感唤起。
// @author       TheodorePeng
// @match        https://*.notion.site/*
// @match        https://*.notion.so/*
// @match        https://www.shortlink.studio/*
// @match        https://shortlink.studio/*
// @match        https://linkopen.app/*
// @match        https://*.linkopen.app/*
// @run-at       document-start
// @grant        window.close
// @noframes
// @updateURL    https://raw.githubusercontent.com/TheodorePeng/TampermonkeyScript-Peng/main/ShortLinkDirectOpener.user.js
// @downloadURL  https://raw.githubusercontent.com/TheodorePeng/TampermonkeyScript-Peng/main/ShortLinkDirectOpener.user.js
// ==/UserScript==

(function () {
    'use strict';

    const DEFAULT_KNOWN_SCHEMES = [
        'obsidian',
        'marginnote4app',
        'mnoperator-peng',
        'notion',
        'slack',
        'zoom',
        'figma',
        'zotero',
        'kmtrigger',
        'hook',
        'things',
        'craft'
    ];
    const BLOCKED_SCHEMES = new Set([
        'javascript',
        'data',
        'file',
        'chrome',
        'chrome-extension',
        'about',
        'http',
        'https'
    ]);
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
    const FAST_CLOSE_DELAY_MS = 150;
    const FALLBACK_CLOSE_DELAY_MS = 400;
    const TOAST_DURATION_MS = 1000;
    const DEBUG = false;

    const LOG_PREFIX = '[TransitExternalSchemeOpener]';
    const TRANSIT_HOSTS = new Set([
        'www.shortlink.studio',
        'shortlink.studio',
        'linkopen.app',
        'www.linkopen.app'
    ]);
    const TRANSIT_AUTO_PATH_PREFIX = '/1/';
    const TOAST_ID = 'transit-direct-opener-toast';

    function debugLog() {
        if (!DEBUG) return;
        console.log(LOG_PREFIX, ...arguments);
    }

    function isTransitHost(hostname) {
        return TRANSIT_HOSTS.has(String(hostname || '').toLowerCase());
    }

    function extractTransitTarget(href) {
        if (!href) return null;
        debugLog('Inspecting transit href:', href);

        let url;
        try {
            url = new URL(href, window.location.href);
        } catch (error) {
            debugLog('Invalid URL:', href, error);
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
            debugLog('Resolved transit target:', decodedTarget);
            return decodedTarget;
        } catch (error) {
            debugLog('Failed to decode transit target:', rawPayload, error);
        }

        const fallbackScheme = getAllowedScheme(rawPayload);
        if (fallbackScheme) {
            debugLog('Using raw transit payload as fallback target:', rawPayload);
            return rawPayload;
        }

        return null;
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
        if (!scheme) {
            debugLog('Skipped URL without scheme:', url);
            return null;
        }
        if (isBlockedScheme(scheme)) {
            debugLog('Blocked unsafe scheme:', scheme, url);
            return null;
        }
        // 非黑名单且符合标准自定义协议格式的应用 Scheme 均予以放行
        return scheme;
    }

    function getSchemeDisplayName(scheme) {
        if (!scheme) return 'App';
        if (SCHEME_DISPLAY_NAMES[scheme]) return SCHEME_DISPLAY_NAMES[scheme];
        return scheme.charAt(0).toUpperCase() + scheme.slice(1);
    }

    function resolveAllowedTransitTarget(href) {
        const targetUrl = extractTransitTarget(href);
        if (!targetUrl) return null;

        const scheme = getAllowedScheme(targetUrl);
        if (!scheme) return null;

        debugLog('Transit target is allowed:', { scheme: scheme, targetUrl: targetUrl });
        return { targetUrl: targetUrl, scheme: scheme };
    }

    function openExternalScheme(url) {
        try {
            window.location.replace(url);
            return true;
        } catch (error) {
            debugLog('Failed to open external scheme:', url, error);
            return false;
        }
    }

    function closestAnchor(node) {
        let element = node && node.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;

        while (element && element !== document.documentElement) {
            if (element.matches && element.matches('a[href]')) {
                return element;
            }
            element = element.parentElement;
        }

        return null;
    }

    function isPlainLeftClick(event) {
        return event
            && event.button === 0
            && !event.metaKey
            && !event.ctrlKey
            && !event.shiftKey
            && !event.altKey;
    }

    function removeToast() {
        const oldToast = document.getElementById(TOAST_ID);
        if (oldToast?.parentNode) {
            oldToast.parentNode.removeChild(oldToast);
        }
    }

    function showToast(message, isError) {
        if (!document.documentElement) return;

        removeToast();

        const toast = document.createElement('div');
        toast.id = TOAST_ID;
        toast.textContent = message;

        Object.assign(toast.style, {
            position: 'fixed',
            right: '18px',
            bottom: '18px',
            zIndex: '2147483647',
            maxWidth: '320px',
            padding: '10px 12px',
            borderRadius: '8px',
            background: isError ? 'rgba(185, 28, 28, 0.94)' : 'rgba(17, 24, 39, 0.94)',
            color: '#fff',
            boxShadow: '0 10px 30px rgba(15, 23, 42, 0.22)',
            fontSize: '13px',
            lineHeight: '1.4',
            fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
            pointerEvents: 'none',
            userSelect: 'none'
        });

        (document.body || document.documentElement).appendChild(toast);
        window.setTimeout(removeToast, TOAST_DURATION_MS);
    }

    function handleNotionClick(event) {
        if (!isPlainLeftClick(event)) return;

        const anchor = closestAnchor(event.target);
        if (!anchor) return;

        const resolved = resolveAllowedTransitTarget(anchor.href || anchor.getAttribute('href'));
        if (!resolved) return;

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        const appName = getSchemeDisplayName(resolved.scheme);
        showToast('正在打开 ' + appName + '...');

        if (!openExternalScheme(resolved.targetUrl)) {
            showToast('打开失败，请使用原始中转链接。', true);
        }
    }

    function scheduleInstantTabClose() {
        // 第一轮：150ms 极速眨眼关闭
        window.setTimeout(function () {
            try {
                window.close();
            } catch (error) {
                debugLog('First attempt to close transit tab failed:', error);
            }
        }, FAST_CLOSE_DELAY_MS);

        // 第二轮：400ms 兜底重试关闭（防止部分浏览器事件循环延迟）
        window.setTimeout(function () {
            try {
                window.close();
            } catch (error) {
                debugLog('Fallback attempt to close transit tab failed:', error);
            }
        }, FALLBACK_CLOSE_DELAY_MS);
    }

    function handleTransitRedirectPage() {
        const resolved = resolveAllowedTransitTarget(window.location.href);
        if (!resolved) return;

        try {
            window.stop();
        } catch (error) {
            debugLog('window.stop failed:', error);
        }

        openExternalScheme(resolved.targetUrl);
        scheduleInstantTabClose();
    }

    function isNotionPage() {
        return /\.notion\.(site|so)$/i.test(window.location.hostname);
    }

    function init() {
        if (isNotionPage()) {
            document.addEventListener('click', handleNotionClick, true);
            return;
        }

        if (isTransitHost(window.location.hostname)) {
            handleTransitRedirectPage();
        }
    }

    init();
})();
