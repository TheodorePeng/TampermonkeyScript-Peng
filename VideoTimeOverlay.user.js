// ==UserScript==
// @name         Video Time Overlay
// @namespace    http://tampermonkey.net/
// @version      1.0.0
// @description  在网页视频画面内常驻显示当前播放时间，鼠标移开、原生控制栏隐藏后仍然可见，支持拖拽、位置记忆与全屏。
// @author       TheodorePeng
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @noframes
// @updateURL    https://raw.githubusercontent.com/TheodorePeng/TampermonkeyScript-Peng/main/VideoTimeOverlay.user.js
// @downloadURL  https://raw.githubusercontent.com/TheodorePeng/TampermonkeyScript-Peng/main/VideoTimeOverlay.user.js
// ==/UserScript==

(function () {
    'use strict';

    const LOG_PREFIX = '[VTO]';
    const DEBUG = false;

    const HOST_ID = 'vto-overlay-host';
    const SETTINGS_KEY = 'vto_settings_v1';
    const POSITIONS_KEY = 'vto_positions_v1';

    const DEFAULT_SETTINGS = { v: 1, enabled: true, mode: 'time' };
    const DEFAULT_POSITION = { rx: 0.035, ry: 0.05 };

    const DRAG_THRESHOLD_PX = 5;
    const SAVE_DEBOUNCE_MS = 150;
    const SETTLE_MS = 600;
    const GATE_POLL_MS = 1000;
    const GATE_TIMEOUT_MS = 15000;
    const RESELECT_INTERVAL_MS = 2000;
    const MIN_VIDEO_WIDTH = 160;
    const MIN_VIDEO_HEIGHT = 90;

    const FS_EVENTS = [
        'fullscreenchange',
        'webkitfullscreenchange',
        'mozfullscreenchange',
        'MSFullscreenChange',
    ];

    const CONTAIN_HAZARD = /paint|layout|content|strict/;
    const WILLCHANGE_HAZARD = /transform|filter|perspective/;

    const DEBUG_VIEW = /(?:^|[#&])vto-debug(?:$|[&])/.test(location.hash || '');

    function debugLog() {
        if (!DEBUG && !DEBUG_VIEW) return;
        console.log(LOG_PREFIX, ...arguments);
    }

    // ------------------------------------------------------------------
    // Layout：纯几何函数，零 DOM 依赖，可被 Node 单测直接调用
    // ------------------------------------------------------------------

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    /**
     * 秒 -> 时间文本。不足一小时用 MM:SS，超过一小时用 HH:MM:SS。
     * 非法输入（NaN / Infinity / 负数）统一退化为 00:00，避免把 "NaN:NaN" 画到画面上。
     */
    function formatTime(seconds) {
        const n = Number(seconds);
        if (!Number.isFinite(n) || n < 0) return '00:00';
        const total = Math.floor(n);
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return h > 0 ? pad2(h) + ':' + pad2(m) + ':' + pad2(s) : pad2(m) + ':' + pad2(s);
    }

    function buildLabel(current, total, mode) {
        const currentText = formatTime(current);
        if (mode !== 'time+total') return currentText;
        const t = Number(total);
        if (!Number.isFinite(t) || t <= 0) return currentText;
        return currentText + ' / ' + formatTime(t);
    }

    /**
     * 从元素盒子反算「真正有画面的区域」。
     * object-fit: contain 时元素盒子可能比画面大，左上角会落在黑边上，
     * 所以浮层的默认位置和拖拽边界都必须用这个返回值，而不是 getBoundingClientRect。
     * cover 的画面大于盒子且被裁切，可见区域就是盒子本身，直接返回原值。
     */
    function contentRect(meta, box) {
        if (!box || !box.width || !box.height) return box;
        const vw = meta && meta.videoWidth;
        const vh = meta && meta.videoHeight;
        const fit = (meta && meta.objectFit) || 'contain';
        if (!vw || !vh || fit !== 'contain') return box;
        const scale = Math.min(box.width / vw, box.height / vh);
        if (!Number.isFinite(scale) || scale <= 0) return box;
        const w = vw * scale;
        const h = vh * scale;
        return {
            left: box.left + (box.width - w) / 2,
            top: box.top + (box.height - h) / 2,
            width: w,
            height: h,
        };
    }

    /**
     * 把浮层限制在画面区域内。逐轴独立处理退化区间：
     * 当画面比浮层还窄/矮时，max 会小于 min，直接贴左上角而不是产生反向区间。
     */
    function clampPoint(x, y, bounds, size) {
        const maxX = bounds.left + bounds.width - size.w;
        const maxY = bounds.top + bounds.height - size.h;
        return {
            x: maxX <= bounds.left ? bounds.left : Math.min(Math.max(x, bounds.left), maxX),
            y: maxY <= bounds.top ? bounds.top : Math.min(Math.max(y, bounds.top), maxY),
        };
    }

    function clamp01(n) {
        if (!Number.isFinite(n)) return 0;
        return Math.min(1, Math.max(0, n));
    }

    function toRatio(point, content) {
        const w = content.width || 1;
        const h = content.height || 1;
        return {
            rx: clamp01((point.x - content.left) / w),
            ry: clamp01((point.y - content.top) / h),
        };
    }

    function fromRatio(ratio, content) {
        const rx = ratio && Number.isFinite(ratio.rx) ? ratio.rx : 0;
        const ry = ratio && Number.isFinite(ratio.ry) ? ratio.ry : 0;
        return {
            x: content.left + rx * content.width,
            y: content.top + ry * content.height,
        };
    }

    function exceedsDragThreshold(p0, p1, threshold) {
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        return Math.sqrt(dx * dx + dy * dy) >= threshold;
    }

    /**
     * 多视频打分。正在播放的权重最高，最近被鼠标碰过的次之，
     * 静音循环的小视频（背景装饰 / 广告）降权，避免抢走真正在看的那个。
     */
    function scoreCandidate(candidate, now) {
        const area = Math.max(0, candidate.area || 0);
        let score = area;
        if (candidate.playing) score *= 3;
        if (candidate.muted && candidate.loop) score *= 0.25;
        const since = now - (candidate.lastInteractionAt || 0);
        if (since >= 0 && since < 4000) score *= 2;
        return score;
    }

    function isEligibleVideo(metrics) {
        if (!metrics) return false;
        if (metrics.width < MIN_VIDEO_WIDTH || metrics.height < MIN_VIDEO_HEIGHT) return false;
        if (metrics.visibleArea <= 0) return false;
        if (metrics.display === 'none' || metrics.visibility === 'hidden') return false;
        if (Number(metrics.opacity) === 0) return false;
        return true;
    }

    /**
     * 判断某个祖先是否会把 position: fixed 的包含块从视口改成自己。
     * 只吃字符串属性，方便在 Node 里用普通对象单测。
     */
    function isContainingBlockHazard(style) {
        if (!style) return false;
        const isNone = (v) => !v || v === 'none' || v === 'normal' || v === 'auto';
        if (!isNone(style.transform)) return true;
        if (!isNone(style.filter)) return true;
        if (!isNone(style.backdropFilter)) return true;
        if (!isNone(style.perspective)) return true;
        if (style.contain && CONTAIN_HAZARD.test(style.contain)) return true;
        if (style.willChange && WILLCHANGE_HAZARD.test(style.willChange)) return true;
        return false;
    }

    function resolveFullscreenElement(doc) {
        if (!doc) return null;
        return doc.fullscreenElement
            || doc.webkitFullscreenElement
            || doc.webkitCurrentFullScreenElement
            || doc.webkitFullScreenElement
            || doc.mozFullScreenElement
            || doc.msFullscreenElement
            || null;
    }

    // ------------------------------------------------------------------
    // 存储
    // ------------------------------------------------------------------

    function readValue(key, fallback) {
        try {
            if (typeof GM_getValue === 'function') {
                const value = GM_getValue(key, null);
                return value == null ? fallback : value;
            }
            const raw = window.localStorage.getItem(key);
            return raw == null ? fallback : JSON.parse(raw);
        } catch (error) {
            debugLog('read failed', key, error);
            return fallback;
        }
    }

    function writeValue(key, value) {
        try {
            if (typeof GM_setValue === 'function') {
                GM_setValue(key, value);
                return;
            }
            window.localStorage.setItem(key, JSON.stringify(value));
        } catch (error) {
            debugLog('write failed', key, error);
        }
    }

    const settings = Object.assign({}, DEFAULT_SETTINGS, readValue(SETTINGS_KEY, {}) || {});
    const positions = Object.assign({ v: 1, sites: {} }, readValue(POSITIONS_KEY, {}) || {});
    if (!positions.sites || typeof positions.sites !== 'object') positions.sites = {};
    const siteKey = location.hostname || 'unknown';

    // ------------------------------------------------------------------
    // 运行时状态
    // ------------------------------------------------------------------

    let activated = false;
    let hostEl = null;
    let shadowRoot = null;
    let badgeEl = null;
    let currentVideo = null;
    let currentContent = null;

    let inView = true;
    let degraded = false;
    let dragging = false;
    let pendingMount = false;
    let settleUntil = 0;

    let rafId = 0;
    let dirty = true;
    let lastSec = -1;
    let lastTotal = -1;
    let lastMode = '';
    let lastPoint = null;
    let lastDebugAt = 0;

    let fitCache = 'contain';
    let badgeSize = { w: 64, h: 22 };

    let lastFsEl = undefined;
    let fsObserver = null;
    let roVideo = null;
    let io = null;

    let cbInfo = null;
    let cbScale = 1;

    let saveTimer = 0;
    const interactionAt = new WeakMap();

    // ------------------------------------------------------------------
    // 浮层构建
    // ------------------------------------------------------------------

    const CSS_TEXT = `
.badge {
    all: initial;
    position: absolute;
    left: 0;
    top: 0;
    box-sizing: border-box;
    display: inline-block;
    /* 保留透明内边距：视觉上没有框，但整块仍是够大的拖拽热区 */
    padding: 3px 6px;
    border-radius: 4px;
    background: transparent;
    color: #ffffff;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 13px;
    font-weight: 500;
    font-style: normal;
    line-height: 1.35;
    letter-spacing: 0;
    text-align: left;
    text-transform: none;
    text-indent: 0;
    /* 无框时靠描边保证在浅色画面上依然可读：
       四向 1px 硬描边给出清晰边界，外加 3px 柔光晕压掉描边边缘的锯齿。
       实测 13px 下这组参数既不糊也不厚，比 text-stroke 更干净。 */
    text-shadow:
        -1px -1px 0 rgba(0, 0, 0, 0.92),
         1px -1px 0 rgba(0, 0, 0, 0.92),
        -1px  1px 0 rgba(0, 0, 0, 0.92),
         1px  1px 0 rgba(0, 0, 0, 0.92),
         0    0   3px rgba(0, 0, 0, 0.55);
    white-space: nowrap;
    direction: ltr;
    unicode-bidi: normal;
    font-variant-numeric: tabular-nums;
    cursor: grab;
    user-select: none;
    -webkit-user-select: none;
    touch-action: none;
    pointer-events: auto;
}
/* 悬停时加强外层光晕，给出「这个能拖」的视觉反馈。
   不能用整体 opacity：那会把描边一起变淡，在浅色画面上直接导致不可读。 */
.badge:hover {
    text-shadow:
        -1px -1px 0 rgba(0, 0, 0, 0.92),
         1px -1px 0 rgba(0, 0, 0, 0.92),
        -1px  1px 0 rgba(0, 0, 0, 0.92),
         1px  1px 0 rgba(0, 0, 0, 0.92),
         0    0   5px rgba(0, 0, 0, 0.7);
}
.badge.dragging { cursor: grabbing; }
.badge.hidden { display: none; }
`;

    function applyShadowStyles(root) {
        // constructable stylesheet 不受站点 CSP 的 style-src 限制，
        // 且宿主被移除重挂时可以复用，不必重复解析。
        try {
            if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in root) {
                const sheet = new CSSStyleSheet();
                sheet.replaceSync(CSS_TEXT);
                root.adoptedStyleSheets = [sheet];
                return;
            }
        } catch (error) {
            debugLog('adoptedStyleSheets unavailable', error);
        }
        const style = document.createElement('style');
        style.textContent = CSS_TEXT;
        root.appendChild(style);
    }

    function buildOverlay() {
        hostEl = document.createElement('div');
        hostEl.id = HOST_ID;
        // 宿主零尺寸、脱流、不接事件：即使全屏时被塞进站点播放器容器，
        // 也不会影响容器内 flex/grid 布局或站点遍历 children 的逻辑。
        hostEl.style.cssText = [
            'position:fixed',
            'left:0',
            'top:0',
            'width:0',
            'height:0',
            'margin:0',
            'padding:0',
            'border:0',
            'overflow:visible',
            'z-index:2147483000',
            'pointer-events:none',
            'will-change:transform',
            'display:block',
        ].join(';');

        shadowRoot = hostEl.attachShadow({ mode: 'open' });
        applyShadowStyles(shadowRoot);

        badgeEl = document.createElement('div');
        badgeEl.className = 'badge';
        shadowRoot.appendChild(badgeEl);

        const roBadge = new ResizeObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            const border = entry.borderBoxSize && entry.borderBoxSize[0];
            if (border) {
                badgeSize = {
                    w: Math.ceil(border.inlineSize),
                    h: Math.ceil(border.blockSize),
                };
            } else {
                const rect = entry.target.getBoundingClientRect();
                badgeSize = { w: Math.ceil(rect.width), h: Math.ceil(rect.height) };
            }
            requestSync();
        });
        roBadge.observe(badgeEl);
    }

    // ------------------------------------------------------------------
    // 宿主挂载与全屏搬迁
    // ------------------------------------------------------------------

    function recomputeContainingBlock() {
        cbInfo = null;
        cbScale = 1;
        if (!hostEl) return;
        let node = hostEl.parentElement;
        while (node && node !== document.documentElement) {
            let style;
            try {
                style = getComputedStyle(node);
            } catch (error) {
                break;
            }
            if (isContainingBlockHazard(style)) {
                cbInfo = { el: node, style: style };
                cbScale = readScale(style.transform);
                return;
            }
            node = node.parentElement;
        }
    }

    function readScale(transform) {
        if (!transform || transform === 'none') return 1;
        if (typeof DOMMatrixReadOnly !== 'function') return 1;
        try {
            const matrix = new DOMMatrixReadOnly(transform);
            return matrix.a > 0 ? matrix.a : 1;
        } catch (error) {
            return 1;
        }
    }

    function stopFsObserver() {
        if (fsObserver) {
            fsObserver.disconnect();
            fsObserver = null;
        }
    }

    function startFsObserver(fsEl) {
        stopFsObserver();
        if (!fsEl || typeof MutationObserver !== 'function') return;
        // 只盯全屏元素这一层：站点进出全屏时常整体重建播放器 DOM，
        // 我们的节点会被 innerHTML 一起清掉。subtree 会让播放器内部的高频变更变成性能黑洞。
        fsObserver = new MutationObserver(() => {
            if (hostEl && !hostEl.isConnected) syncMount();
        });
        fsObserver.observe(fsEl, { childList: true, subtree: false });
    }

    function syncMount() {
        if (!hostEl) return;
        // 拖拽期间搬迁会释放 pointer capture，导致松手后浮层跟着鼠标跑
        if (dragging) {
            pendingMount = true;
            return;
        }

        const fsEl = resolveFullscreenElement(document);

        if (fsEl && fsEl.tagName === 'VIDEO') {
            // <video> 是替换元素，子节点不会渲染，这一帧没有任何合法位置能放下浮层。
            // 劫持 requestFullscreen 改指向 wrapper 会影响全站所有站点，代价远大于收益。
            degraded = true;
            refreshVisibility();
            debugLog('degraded: video element is fullscreen');
            return;
        }

        degraded = false;
        refreshVisibility();

        const target = fsEl || document.body || document.documentElement;
        if (!target) return;

        if (hostEl.parentNode !== target) {
            target.appendChild(hostEl);
            debugLog('mounted into', target === document.body ? 'body' : (target.className || target.tagName));
        }

        recomputeContainingBlock();
        settleUntil = performance.now() + SETTLE_MS;
        lastPoint = null;
        requestSync();
        startFsObserver(fsEl);
    }

    function onFullscreenChange() {
        const fsEl = resolveFullscreenElement(document);
        // 四个前缀事件可能对同一次切换各发一次，用引用相等去重
        if (fsEl === lastFsEl) return;
        lastFsEl = fsEl;
        syncMount();
    }

    function refreshVisibility() {
        if (!badgeEl) return;
        const show = settings.enabled && inView && !degraded;
        badgeEl.classList.toggle('hidden', !show);
    }

    // ------------------------------------------------------------------
    // 定位
    // ------------------------------------------------------------------

    function writeTransform(point) {
        if (!hostEl) return;
        let x = point.x;
        let y = point.y;

        if (cbInfo && cbInfo.el.isConnected) {
            // 包含块被 transform/filter/contain 改写时，坐标空间不再是视口，
            // 换算到包含块局部坐标；仍用 fixed，避免 absolute 的包含块由站点样式决定。
            const rect = cbInfo.el.getBoundingClientRect();
            x = (point.x - rect.left) / cbScale;
            y = (point.y - rect.top) / cbScale;
        }

        if (
            lastPoint
            && Math.abs(lastPoint.x - point.x) < 0.5
            && Math.abs(lastPoint.y - point.y) < 0.5
        ) {
            return;
        }
        lastPoint = { x: point.x, y: point.y };
        hostEl.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
    }

    function applyPosition(content) {
        const stored = positions.sites[siteKey] || DEFAULT_POSITION;
        const point = fromRatio(stored, content);
        const clamped = clampPoint(point.x, point.y, content, badgeSize);
        writeTransform(clamped);
    }

    function saveSitePosition(ratio) {
        positions.sites[siteKey] = { rx: ratio.rx, ry: ratio.ry };
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = 0;
            writeValue(POSITIONS_KEY, positions);
        }, SAVE_DEBOUNCE_MS);
    }

    function flushSave() {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = 0;
        }
        writeValue(POSITIONS_KEY, positions);
        writeValue(SETTINGS_KEY, settings);
    }

    // ------------------------------------------------------------------
    // 时间驱动
    // ------------------------------------------------------------------

    function schedule() {
        if (rafId) return;
        rafId = requestAnimationFrame(tick);
    }

    function requestSync() {
        dirty = true;
        schedule();
    }

    function renderText(sec, total) {
        if (!badgeEl) return;
        const label = buildLabel(sec, total, settings.mode);
        if (badgeEl.textContent !== label) badgeEl.textContent = label;
    }

    function tick() {
        rafId = 0;
        const video = currentVideo;
        if (!video || !video.isConnected) return;

        // 读阶段：一次性把所有布局信息读完，避免写后读触发强制同步布局
        const sec = Math.floor(video.currentTime || 0);
        const rawTotal = video.duration;
        const total = Number.isFinite(rawTotal) ? rawTotal : -1;
        const box = video.getBoundingClientRect();

        if (box.width > 0 && box.height > 0) {
            currentContent = contentRect(
                {
                    videoWidth: video.videoWidth,
                    videoHeight: video.videoHeight,
                    objectFit: fitCache,
                },
                box
            );
        }

        // 写阶段
        if (sec !== lastSec || total !== lastTotal || settings.mode !== lastMode) {
            renderText(sec, rawTotal);
            lastSec = sec;
            lastTotal = total;
            lastMode = settings.mode;
        }

        if (currentContent && !degraded) applyPosition(currentContent);

        if (DEBUG_VIEW && performance.now() - lastDebugAt > 1000) {
            lastDebugAt = performance.now();
            debugLog('content', currentContent, 'badge', badgeSize, 'cb', cbInfo ? cbInfo.el.tagName : null);
        }

        const hot = (!video.paused && !video.ended)
            || dragging
            || performance.now() < settleUntil;
        if (hot) schedule();
    }

    // ------------------------------------------------------------------
    // 视频选择与绑定
    // ------------------------------------------------------------------

    function visibleArea(rect) {
        const left = Math.max(rect.left, 0);
        const top = Math.max(rect.top, 0);
        const right = Math.min(rect.right, window.innerWidth);
        const bottom = Math.min(rect.bottom, window.innerHeight);
        if (right <= left || bottom <= top) return 0;
        return (right - left) * (bottom - top);
    }

    function scoreOf(video, now) {
        const rect = video.getBoundingClientRect();
        let style;
        try {
            style = getComputedStyle(video);
        } catch (error) {
            return 0;
        }
        const metrics = {
            width: rect.width,
            height: rect.height,
            visibleArea: visibleArea(rect),
            display: style.display,
            visibility: style.visibility,
            opacity: style.opacity,
        };
        if (!isEligibleVideo(metrics)) return 0;
        return scoreCandidate({
            area: metrics.visibleArea,
            playing: !video.paused && !video.ended,
            muted: video.muted,
            loop: video.loop,
            lastInteractionAt: interactionAt.get(video) || 0,
        }, now);
    }

    function pickVideo() {
        const nodes = document.querySelectorAll('video');
        if (!nodes.length) return null;
        const now = performance.now();
        let best = null;
        let bestScore = 0;

        for (let i = 0; i < nodes.length; i += 1) {
            const video = nodes[i];
            if (!(video instanceof HTMLVideoElement)) continue;
            const score = scoreOf(video, now);
            if (score > bestScore) {
                bestScore = score;
                best = video;
            }
        }
        return best;
    }

    function refreshFitCache(video) {
        try {
            fitCache = getComputedStyle(video).objectFit || 'contain';
        } catch (error) {
            fitCache = 'contain';
        }
    }

    function unbindVideo() {
        const video = currentVideo;
        if (!video) return;
        video.removeEventListener('play', onPlaybackStateChange);
        video.removeEventListener('pause', onPlaybackStateChange);
        video.removeEventListener('ended', onPlaybackStateChange);
        video.removeEventListener('seeking', onSeek);
        video.removeEventListener('seeked', onSeek);
        video.removeEventListener('timeupdate', onTimeUpdate);
        video.removeEventListener('loadedmetadata', onMetaChange);
        video.removeEventListener('durationchange', onMetaChange);
        video.removeEventListener('emptied', onMetaChange);
        video.removeEventListener('ratechange', onSeek);
        currentVideo = null;
        currentContent = null;
    }

    function bindVideo(video) {
        if (currentVideo === video) return;
        unbindVideo();
        currentVideo = video;

        video.addEventListener('play', onPlaybackStateChange);
        video.addEventListener('pause', onPlaybackStateChange);
        video.addEventListener('ended', onPlaybackStateChange);
        video.addEventListener('seeking', onSeek);
        video.addEventListener('seeked', onSeek);
        video.addEventListener('timeupdate', onTimeUpdate);
        video.addEventListener('loadedmetadata', onMetaChange);
        video.addEventListener('durationchange', onMetaChange);
        video.addEventListener('emptied', onMetaChange);
        video.addEventListener('ratechange', onSeek);

        refreshFitCache(video);
        observeResize(video);
        observeVisibility(video);

        lastSec = -1;
        lastTotal = -1;
        lastPoint = null;
        requestSync();
        debugLog('bound video', video.currentSrc || video.src || '(no src)');
    }

    function onPlaybackStateChange() {
        requestSync();
    }

    function onSeek() {
        requestSync();
    }

    function onTimeUpdate() {
        // rAF 未运行时（暂停中 seek、标签页切回）用它兜底
        if (!rafId) requestSync();
    }

    function onMetaChange() {
        if (!currentVideo) return;
        refreshFitCache(currentVideo);
        lastSec = -1;
        lastTotal = -1;
        requestSync();
    }

    function observeResize(video) {
        if (roVideo) roVideo.disconnect();
        if (typeof ResizeObserver !== 'function') return;
        roVideo = new ResizeObserver(() => requestSync());
        roVideo.observe(video);
        if (video.parentElement) roVideo.observe(video.parentElement);
    }

    function observeVisibility(video) {
        if (io) io.disconnect();
        if (typeof IntersectionObserver !== 'function') {
            inView = true;
            refreshVisibility();
            return;
        }
        io = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (entry.target !== currentVideo) continue;
                inView = entry.isIntersecting;
                refreshVisibility();
            }
        }, { threshold: 0 });
        io.observe(video);
    }

    function reselect() {
        const nodes = document.querySelectorAll('video');
        if (nodes.length === 1 && nodes[0] === currentVideo) return;

        const picked = pickVideo();
        if (!picked || picked === currentVideo) return;

        // 换绑规则刻意收得很紧。页面上往往有多个 video，任何「按分数择优」的策略
        // 都会在暂停、播放结束、滚动时把浮层拽到另一个视频上，而那已经不是用户在看的那个了。
        // 只认两种情况：
        //   1) 当前视频被移除（SPA 换源、播放器重建）；
        //   2) 另一个视频正在播，而当前没在播（或用户刚主动碰过它）。
        // 单纯「滚出视野」不换绑 —— 那种情况应该由 IntersectionObserver 隐藏浮层。
        if (currentVideo && currentVideo.isConnected) {
            const now = performance.now();
            const currentPlaying = !currentVideo.paused && !currentVideo.ended;
            const pickedPlaying = !picked.paused && !picked.ended;
            const touchedRecently = (now - (interactionAt.get(picked) || 0)) < 4000;

            if (currentPlaying) {
                if (!(pickedPlaying && touchedRecently)) return;
            } else if (!pickedPlaying) {
                return;
            }
        }

        bindVideo(picked);
    }

    // ------------------------------------------------------------------
    // 交互：拖拽 + 单击切换
    // ------------------------------------------------------------------

    function attachInteraction() {
        if (!badgeEl) return;
        let drag = null;
        let suppressClick = false;

        badgeEl.addEventListener('pointerdown', (event) => {
            if (event.button !== 0 || event.isPrimary === false) return;
            if (!currentContent) return;
            const origin = lastPoint || {
                x: currentContent.left,
                y: currentContent.top,
            };
            drag = {
                id: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                originX: origin.x,
                originY: origin.y,
                moved: false,
            };
            // 指针飞出播放器 / 窗口后仍然能收到 pointermove / pointerup
            try {
                badgeEl.setPointerCapture(event.pointerId);
            } catch (error) {
                debugLog('pointer capture failed', error);
            }
            // 阻止文本选中与原生 dragstart；刻意不 stopPropagation，
            // 否则会破坏站点挂在容器上的手势与热区逻辑。
            event.preventDefault();
        });

        badgeEl.addEventListener('pointermove', (event) => {
            if (!drag || event.pointerId !== drag.id) return;
            if (!drag.moved) {
                const moved = exceedsDragThreshold(
                    { x: drag.startX, y: drag.startY },
                    { x: event.clientX, y: event.clientY },
                    DRAG_THRESHOLD_PX
                );
                if (!moved) return;
                drag.moved = true;
                dragging = true;
                badgeEl.classList.add('dragging');
            }
            if (!currentContent) return;
            const next = clampPoint(
                drag.originX + (event.clientX - drag.startX),
                drag.originY + (event.clientY - drag.startY),
                currentContent,
                badgeSize
            );
            writeTransform(next);
            event.preventDefault();
        });

        const finish = (event, cancelled) => {
            if (!drag || event.pointerId !== drag.id) return;
            const moved = drag.moved;
            drag = null;
            try {
                badgeEl.releasePointerCapture(event.pointerId);
            } catch (error) {
                debugLog('pointer release failed', error);
            }
            if (!moved) return;

            dragging = false;
            badgeEl.classList.remove('dragging');
            suppressClick = true;

            if (!cancelled && currentContent && lastPoint) {
                saveSitePosition(toRatio(lastPoint, currentContent));
            }
            if (pendingMount) {
                pendingMount = false;
                syncMount();
            }
        };

        badgeEl.addEventListener('pointerup', (event) => finish(event, false));
        badgeEl.addEventListener('pointercancel', (event) => finish(event, true));

        // click 是唯一有效的拦截点：浮层在全屏时是播放器的子节点，
        // 不拦住的话冒泡到播放器会触发「点击暂停」。
        badgeEl.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (suppressClick) {
                suppressClick = false;
                return;
            }
            toggleMode();
        });
    }

    function toggleMode() {
        settings.mode = settings.mode === 'time' ? 'time+total' : 'time';
        writeValue(SETTINGS_KEY, settings);
        lastSec = -1;
        lastTotal = -1;
        requestSync();
    }

    function onPointerActivity(event) {
        const target = event.target;
        if (!target || !target.closest) return;
        const video = target.closest('video');
        if (video) interactionAt.set(video, performance.now());
    }

    function onViewportChange() {
        requestSync();
    }

    // ------------------------------------------------------------------
    // 菜单
    // ------------------------------------------------------------------

    function registerMenu() {
        if (typeof GM_registerMenuCommand !== 'function') return;

        GM_registerMenuCommand('浮层：开 / 关', () => {
            settings.enabled = !settings.enabled;
            writeValue(SETTINGS_KEY, settings);
            refreshVisibility();
            requestSync();
        });

        GM_registerMenuCommand('显示：切换总时长', () => {
            toggleMode();
        });

        GM_registerMenuCommand('重置当前位置', () => {
            delete positions.sites[siteKey];
            writeValue(POSITIONS_KEY, positions);
            lastPoint = null;
            requestSync();
        });

        GM_registerMenuCommand('重置全部位置', () => {
            positions.sites = {};
            writeValue(POSITIONS_KEY, positions);
            lastPoint = null;
            requestSync();
        });
    }

    // ------------------------------------------------------------------
    // 启动
    // ------------------------------------------------------------------

    function activate() {
        if (activated) return;
        activated = true;

        buildOverlay();
        attachInteraction();
        syncMount();
        registerMenu();

        document.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
        window.addEventListener('resize', onViewportChange, { passive: true });
        FS_EVENTS.forEach((type) => document.addEventListener(type, onFullscreenChange, true));

        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) requestSync();
        });
        window.addEventListener('pagehide', flushSave);

        // 记录「用户碰过哪个视频」，用于多视频时的选主
        ['pointerdown', 'pointerenter'].forEach((type) => {
            document.addEventListener(type, onPointerActivity, true);
        });

        setInterval(reselect, RESELECT_INTERVAL_MS);
        reselect();
    }

    function waitForVideo() {
        let settled = false;
        const timer = setInterval(check, GATE_POLL_MS);
        const timeout = setTimeout(finish, GATE_TIMEOUT_MS);

        function check() {
            if (document.querySelector('video')) {
                finish();
                activate();
            }
        }

        function finish() {
            if (settled) return;
            settled = true;
            clearInterval(timer);
            clearTimeout(timeout);
            document.removeEventListener('loadedmetadata', onMediaReady, true);
            document.removeEventListener('durationchange', onMediaReady, true);
        }

        function onMediaReady() {
            check();
        }

        // video 的 loadedmetadata 不冒泡，但捕获阶段能在 document 上收到，
        // 这比全文档 MutationObserver 便宜得多。
        document.addEventListener('loadedmetadata', onMediaReady, true);
        document.addEventListener('durationchange', onMediaReady, true);
    }

    function init() {
        if (document.getElementById(HOST_ID)) return;
        if (!document.querySelector('video')) {
            waitForVideo();
            return;
        }
        activate();
    }

    // ------------------------------------------------------------------
    // 测试钩子：Node 单测用它拿到纯函数，拿到后不启动任何运行时逻辑
    // ------------------------------------------------------------------

    const testApi = {
        formatTime,
        buildLabel,
        contentRect,
        clampPoint,
        toRatio,
        fromRatio,
        exceedsDragThreshold,
        scoreCandidate,
        isEligibleVideo,
        isContainingBlockHazard,
        resolveFullscreenElement,
    };

    if (typeof globalThis !== 'undefined' && typeof globalThis.__VTO_TEST__ === 'function') {
        globalThis.__VTO_TEST__(testApi);
        return;
    }

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        init();
    } else {
        window.addEventListener('DOMContentLoaded', init);
    }
})();
