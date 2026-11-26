/**
 * VideoTimeOverlay 几何与格式化纯函数单测。
 *
 * 运行：node tests/video-time-overlay-geometry.cjs
 *
 * 用 node:vm 加载真实脚本，靠脚本尾部的 __VTO_TEST__ 钩子取出纯函数。
 * 钩子一旦被调用，脚本会直接 return，不启动任何运行时逻辑。
 */

const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');

const SCRIPT_PATH = path.join(__dirname, '..', 'VideoTimeOverlay.user.js');
const source = fs.readFileSync(SCRIPT_PATH, 'utf8');

let api = null;

const sandbox = {
    console: { log() {}, info() {}, warn() {}, error() {} },
    location: { hostname: 'example.com', hash: '' },
    document: { readyState: 'loading', addEventListener() {} },
    window: { addEventListener() {} },
    __VTO_TEST__(value) {
        api = value;
    },
};
sandbox.globalThis = sandbox;

vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: 'VideoTimeOverlay.user.js' });

assert.ok(api, '脚本没有调用 __VTO_TEST__ 钩子');

const results = [];

// vm 沙箱里创建的对象原型来自另一个 realm，deepStrictEqual 会因为原型不同而误判，
// 统一 JSON 归一化后再比较。
function plain(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function test(name, fn) {
    fn();
    results.push(name);
    console.log('PASS ' + name);
}

// ---------------------------------------------------------------- formatTime

test('formatTime 处理零与不足一分钟', () => {
    assert.equal(api.formatTime(0), '00:00');
    assert.equal(api.formatTime(1), '00:01');
    assert.equal(api.formatTime(59), '00:59');
    assert.equal(api.formatTime(59.9), '00:59');
});

test('formatTime 在一分钟到一小时之间用 MM:SS', () => {
    assert.equal(api.formatTime(60), '01:00');
    assert.equal(api.formatTime(62), '01:02');
    assert.equal(api.formatTime(3599), '59:59');
});

test('formatTime 超过一小时用 HH:MM:SS', () => {
    assert.equal(api.formatTime(3600), '01:00:00');
    assert.equal(api.formatTime(3723), '01:02:03');
    assert.equal(api.formatTime(36000), '10:00:00');
});

test('formatTime 对非法输入退化为 00:00', () => {
    assert.equal(api.formatTime(NaN), '00:00');
    assert.equal(api.formatTime(Infinity), '00:00');
    assert.equal(api.formatTime(-Infinity), '00:00');
    assert.equal(api.formatTime(-5), '00:00');
    assert.equal(api.formatTime(undefined), '00:00');
    assert.equal(api.formatTime(null), '00:00');
    assert.equal(api.formatTime(''), '00:00');
});

test('formatTime 接受数字字符串', () => {
    assert.equal(api.formatTime('120'), '02:00');
});

// ---------------------------------------------------------------- buildLabel

test('buildLabel 在 time 模式下只给当前时间', () => {
    assert.equal(api.buildLabel(62, 3600, 'time'), '01:02');
    assert.equal(api.buildLabel(3723, 8130, 'time'), '01:02:03');
});

test('buildLabel 在 time+total 模式下拼接总时长', () => {
    assert.equal(api.buildLabel(3723, 8130, 'time+total'), '01:02:03 / 02:15:30');
    assert.equal(api.buildLabel(62, 3600, 'time+total'), '01:02 / 01:00:00');
});

test('buildLabel 在总时长无效时静默降级为只显示当前时间', () => {
    assert.equal(api.buildLabel(62, Infinity, 'time+total'), '01:02');
    assert.equal(api.buildLabel(62, NaN, 'time+total'), '01:02');
    assert.equal(api.buildLabel(62, 0, 'time+total'), '01:02');
    assert.equal(api.buildLabel(62, -1, 'time+total'), '01:02');
});

// --------------------------------------------------------------- contentRect

test('contentRect 对 21:9 视频塞进 16:9 盒子算出上下黑边', () => {
    const box = { left: 0, top: 0, width: 1600, height: 900 };
    const out = api.contentRect(
        { videoWidth: 2560, videoHeight: 1080, objectFit: 'contain' },
        box
    );
    assert.equal(out.width, 1600);
    assert.equal(out.height, 675);
    assert.equal(out.left, 0);
    assert.equal(out.top, 112.5);
});

test('contentRect 对 4:3 视频塞进 16:9 盒子算出左右黑边', () => {
    const box = { left: 100, top: 50, width: 1600, height: 900 };
    const out = api.contentRect(
        { videoWidth: 640, videoHeight: 480, objectFit: 'contain' },
        box
    );
    assert.equal(out.height, 900);
    assert.equal(out.width, 1200);
    assert.equal(out.left, 300);
    assert.equal(out.top, 50);
});

test('contentRect 在比例完全一致时原样返回盒子', () => {
    const box = { left: 10, top: 20, width: 1920, height: 1080 };
    const out = api.contentRect(
        { videoWidth: 1280, videoHeight: 720, objectFit: 'contain' },
        box
    );
    assert.deepEqual(plain(out), box);
});

test('contentRect 对 cover / fill 不裁剪，返回元素盒子', () => {
    const box = { left: 0, top: 0, width: 800, height: 600 };
    assert.deepEqual(
        plain(api.contentRect({ videoWidth: 1920, videoHeight: 1080, objectFit: 'cover' }, box)),
        box
    );
    assert.deepEqual(
        plain(api.contentRect({ videoWidth: 1920, videoHeight: 1080, objectFit: 'fill' }, box)),
        box
    );
});

test('contentRect 在元数据缺失或盒子退化时原样返回', () => {
    const box = { left: 0, top: 0, width: 800, height: 600 };
    assert.deepEqual(plain(api.contentRect({ videoWidth: 0, videoHeight: 0 }, box)), box);
    assert.deepEqual(plain(api.contentRect(null, box)), box);
    const zero = { left: 0, top: 0, width: 0, height: 0 };
    assert.deepEqual(
        plain(api.contentRect({ videoWidth: 1920, videoHeight: 1080, objectFit: 'contain' }, zero)),
        zero
    );
});

// ---------------------------------------------------------------- clampPoint

test('clampPoint 把越界坐标拉回画面内', () => {
    const bounds = { left: 100, top: 50, width: 400, height: 300 };
    const size = { w: 60, h: 20 };
    assert.deepEqual(plain(api.clampPoint(1000, 1000, bounds, size)), { x: 440, y: 330 });
    assert.deepEqual(plain(api.clampPoint(-100, -100, bounds, size)), { x: 100, y: 50 });
});

test('clampPoint 对画面内坐标不做改动', () => {
    const bounds = { left: 0, top: 0, width: 800, height: 600 };
    const size = { w: 60, h: 20 };
    assert.deepEqual(plain(api.clampPoint(200, 300, bounds, size)), { x: 200, y: 300 });
});

test('clampPoint 在画面比浮层还窄时贴左边，不产生反向区间', () => {
    const bounds = { left: 10, top: 10, width: 50, height: 300 };
    const size = { w: 60, h: 20 };
    assert.deepEqual(plain(api.clampPoint(999, 100, bounds, size)), { x: 10, y: 100 });
});

test('clampPoint 在画面比浮层还矮时贴上边', () => {
    const bounds = { left: 10, top: 10, width: 300, height: 15 };
    const size = { w: 60, h: 20 };
    assert.deepEqual(plain(api.clampPoint(100, 999, bounds, size)), { x: 100, y: 10 });
});

test('clampPoint 在两个维度都退化时贴左上角', () => {
    const bounds = { left: 7, top: 9, width: 10, height: 10 };
    const size = { w: 60, h: 20 };
    assert.deepEqual(plain(api.clampPoint(500, 500, bounds, size)), { x: 7, y: 9 });
});

// --------------------------------------------------------- toRatio/fromRatio

test('toRatio 与 fromRatio 互为逆运算', () => {
    const content = { left: 0, top: 100, width: 1000, height: 500 };
    const ratio = api.toRatio({ x: 500, y: 350 }, content);
    assert.equal(ratio.rx, 0.5);
    assert.equal(ratio.ry, 0.5);
    assert.deepEqual(plain(api.fromRatio(ratio, content)), { x: 500, y: 350 });
});

test('toRatio 把画面外的坐标钳到 0~1', () => {
    const content = { left: 0, top: 0, width: 1000, height: 500 };
    assert.deepEqual(plain(api.toRatio({ x: -500, y: -500 }, content)), { rx: 0, ry: 0 });
    assert.deepEqual(plain(api.toRatio({ x: 5000, y: 5000 }, content)), { rx: 1, ry: 1 });
});

test('fromRatio 对缺失字段按 0 处理', () => {
    const content = { left: 10, top: 20, width: 100, height: 200 };
    assert.deepEqual(plain(api.fromRatio({}, content)), { x: 10, y: 20 });
    assert.deepEqual(plain(api.fromRatio(null, content)), { x: 10, y: 20 });
});

test('toRatio 在零尺寸画面上不产生 NaN', () => {
    const content = { left: 0, top: 0, width: 0, height: 0 };
    const ratio = api.toRatio({ x: 5, y: 5 }, content);
    assert.ok(Number.isFinite(ratio.rx));
    assert.ok(Number.isFinite(ratio.ry));
});

// ------------------------------------------------------ exceedsDragThreshold

test('exceedsDragThreshold 在阈值边界判定为真', () => {
    assert.equal(api.exceedsDragThreshold({ x: 0, y: 0 }, { x: 3, y: 4 }, 5), true);
    assert.equal(api.exceedsDragThreshold({ x: 0, y: 0 }, { x: 4, y: 3 }, 5), true);
});

test('exceedsDragThreshold 在阈值内判定为假', () => {
    assert.equal(api.exceedsDragThreshold({ x: 0, y: 0 }, { x: 2, y: 2 }, 5), false);
    assert.equal(api.exceedsDragThreshold({ x: 0, y: 0 }, { x: 0, y: 0 }, 5), false);
});

// ------------------------------------------------------------ scoreCandidate

test('scoreCandidate 正在播放的视频权重最高', () => {
    const now = 100000;
    const idle = api.scoreCandidate({ area: 1000 }, now);
    const playing = api.scoreCandidate({ area: 1000, playing: true }, now);
    assert.equal(idle, 1000);
    assert.equal(playing, 3000);
});

test('scoreCandidate 对静音循环视频降权', () => {
    const now = 100000;
    const normal = api.scoreCandidate({ area: 1000 }, now);
    const decorative = api.scoreCandidate({ area: 1000, muted: true, loop: true }, now);
    assert.ok(decorative < normal);
});

test('scoreCandidate 对最近被碰过的视频加权', () => {
    const now = 100000;
    const cold = api.scoreCandidate({ area: 1000, lastInteractionAt: 0 }, now);
    const hot = api.scoreCandidate({ area: 1000, lastInteractionAt: now - 1000 }, now);
    assert.equal(hot, cold * 2);
});

test('scoreCandidate 对缺失字段不产生 NaN', () => {
    assert.equal(api.scoreCandidate({}, 0), 0);
    assert.ok(Number.isFinite(api.scoreCandidate({ area: undefined }, 0)));
});

// ------------------------------------------------------------ isEligibleVideo

test('isEligibleVideo 排除过小与不可见的视频', () => {
    const ok = {
        width: 640, height: 360, visibleArea: 230400,
        display: 'block', visibility: 'visible', opacity: '1',
    };
    assert.equal(api.isEligibleVideo(ok), true);
    assert.equal(api.isEligibleVideo({ ...ok, width: 100 }), false);
    assert.equal(api.isEligibleVideo({ ...ok, height: 50 }), false);
    assert.equal(api.isEligibleVideo({ ...ok, visibleArea: 0 }), false);
    assert.equal(api.isEligibleVideo({ ...ok, display: 'none' }), false);
    assert.equal(api.isEligibleVideo({ ...ok, visibility: 'hidden' }), false);
    assert.equal(api.isEligibleVideo({ ...ok, opacity: '0' }), false);
    assert.equal(api.isEligibleVideo(null), false);
});

// ---------------------------------------------------- isContainingBlockHazard

test('isContainingBlockHazard 识别 transform / filter / perspective', () => {
    assert.equal(api.isContainingBlockHazard({}), false);
    assert.equal(api.isContainingBlockHazard(null), false);
    assert.equal(api.isContainingBlockHazard({ transform: 'none' }), false);
    assert.equal(api.isContainingBlockHazard({ transform: 'matrix(1,0,0,1,0,0)' }), true);
    assert.equal(api.isContainingBlockHazard({ filter: 'none' }), false);
    assert.equal(api.isContainingBlockHazard({ filter: 'blur(2px)' }), true);
    assert.equal(api.isContainingBlockHazard({ backdropFilter: 'blur(4px)' }), true);
    assert.equal(api.isContainingBlockHazard({ perspective: 'none' }), false);
    assert.equal(api.isContainingBlockHazard({ perspective: '1000px' }), true);
});

test('isContainingBlockHazard 只对会建立包含块的 contain 取值报警', () => {
    assert.equal(api.isContainingBlockHazard({ contain: 'none' }), false);
    assert.equal(api.isContainingBlockHazard({ contain: 'style' }), false);
    assert.equal(api.isContainingBlockHazard({ contain: 'layout' }), true);
    assert.equal(api.isContainingBlockHazard({ contain: 'paint' }), true);
    assert.equal(api.isContainingBlockHazard({ contain: 'content' }), true);
    assert.equal(api.isContainingBlockHazard({ contain: 'strict' }), true);
});

test('isContainingBlockHazard 只看 will-change 里的相关属性', () => {
    assert.equal(api.isContainingBlockHazard({ willChange: 'auto' }), false);
    assert.equal(api.isContainingBlockHazard({ willChange: 'opacity' }), false);
    assert.equal(api.isContainingBlockHazard({ willChange: 'transform' }), true);
    assert.equal(api.isContainingBlockHazard({ willChange: 'filter' }), true);
    assert.equal(api.isContainingBlockHazard({ willChange: 'opacity, transform' }), true);
});

// -------------------------------------------------- resolveFullscreenElement

test('resolveFullscreenElement 覆盖各前缀变体', () => {
    const el = { tagName: 'DIV' };
    assert.equal(api.resolveFullscreenElement(null), null);
    assert.equal(api.resolveFullscreenElement({}), null);
    assert.equal(api.resolveFullscreenElement({ fullscreenElement: el }), el);
    assert.equal(api.resolveFullscreenElement({ webkitFullscreenElement: el }), el);
    assert.equal(api.resolveFullscreenElement({ webkitCurrentFullScreenElement: el }), el);
    assert.equal(api.resolveFullscreenElement({ mozFullScreenElement: el }), el);
    assert.equal(api.resolveFullscreenElement({ msFullscreenElement: el }), el);
});

test('resolveFullscreenElement 优先标准属性', () => {
    const standard = { tagName: 'DIV', id: 'standard' };
    const prefixed = { tagName: 'DIV', id: 'prefixed' };
    assert.equal(
        api.resolveFullscreenElement({
            fullscreenElement: standard,
            webkitFullscreenElement: prefixed,
        }),
        standard
    );
});

// --------------------------------------------------------------------- 汇总

console.log('');
console.log('All ' + results.length + ' tests passed.');
