import assert from 'node:assert/strict';
import test from 'node:test';
import { HtmlToCanvas, ParticleRenderer, TargetData, TModelUtil } from '../src/index.js';
import { StateSnapshot } from '../src/StateSnapshot.js';
import { StateManager } from "../src/StateManager.js";

test('GPU and canvas accept complete background URLs including quoted parentheses', () => {
    for (const [css, expected] of [
        ['url(img/sunset.png)', 'img/sunset.png'],
        ['  URL(  "icons/star (2).png"   ) ', 'icons/star (2).png'],
        ["url('blob:https://example.org/123')", 'blob:https://example.org/123'],
        ['url( data:image/png;base64,AAAA )', 'data:image/png;base64,AAAA'],
        ['url(icons/pin\\)2.png)', 'icons/pin\\)2.png']
    ]) {
        assert.equal(ParticleRenderer.getBackgroundImageUrl(css), expected);
        assert.equal(HtmlToCanvas.getBackgroundImageUrl(css, true), expected);
    }
});

test('GPU rejects layers while canvas keeps the first URL', async t => {
    const css = 'linear-gradient(red, blue), url("map.svg"), url("second.svg")';
    assert.equal(ParticleRenderer.getBackgroundImageUrl(css), undefined);
    const load = t.mock.method(HtmlToCanvas, 'loadBackgroundImage', async () => null);
    await HtmlToCanvas.drawBackgroundImage({}, { backgroundImage: css }, 0, 0, 100, 100);
    assert.deepEqual(load.mock.calls[0].arguments, ['map.svg']);
    assert.equal(ParticleRenderer.getBackgroundImageUrl('url("a"), url("b")'), undefined);
});

test('invalid URLs return no image', () => {
    for (const css of [null, 'none', 'url()', 'url("foo)', "url('a.jpg\")", 'url(test', 'url('.repeat(12000)]) {
        assert.equal(ParticleRenderer.getBackgroundImageUrl(css), undefined);
        assert.equal(HtmlToCanvas.getBackgroundImageUrl(css, true), undefined);
    }
});

test('dimension parsing preserves decimals, signed values and mixed-unit calc', () => {
    const resolve = TModelUtil.resolveDimension;
    for (const [input, expected] of [
        [12, 12], ['0px', 0], [' +3.PX ', 3], ['.5px', 0.5], ['-1.25%', -2.5],
        ['calc(100% - 30px + .5px)', 170.5], ['calc(-20.5px+25%-.25px)', 29.25]
    ]) {
        assert.equal(resolve(input, 200), expected);
    }
    assert.throws(() => resolve('5%'), /parent size/);
    for (const invalid of ['calc()', 'calc(+)', 'calc(10px20px)', 'calc(12px--4px)',
        'calc(1px - )', 'calc(10% / 2)', '10em', '10.1.2px', 'calc(20px+3vw)']) {
        assert.throws(() => resolve(invalid, 300), /Unsupported/);
    }
});

test('long invalid dimensions and long target suffixes terminate and preserve semantics', () => {
    const digits = '9'.repeat(30000);
    assert.throws(() => TModelUtil.resolveDimension(digits + 'em', 100), /Unsupported dimension/);
    assert.throws(() => TModelUtil.resolveDimension('calc(' + digits + 'em)', 100), /Unsupported calc/);
    const suffix = '$'.repeat(30000);
    assert.equal(TargetData.toCanonicalKey('onkeydown' + suffix), 'onKeyDown' + suffix);
    assert.equal(TargetData.toCanonicalKey('onkeydown' + suffix + 'x'), 'onkeydown' + suffix + 'x');
    assert.equal(TargetData.toCanonicalKey('MyTarget$$'), 'MyTarget$$');
    assert.equal(TargetData.toCanonicalKey('ONCLICK$'), 'onClick$');
});

test('embedded metadata is data only, for both page and scoped exports', () => {
    const read = (value, scoped = false) => StateSnapshot.readEmbedded({ textContent: JSON.stringify(value) }, scoped);
    const page = { format: 'TargetJS', version: 7, label: '<b>text</b>' };
    const scoped = { ...page, scopeOid: 'sample' };
    assert.deepEqual(read(page), page);
    assert.deepEqual(read(scoped, true), scoped);
    for (const invalid of ['<div>text</div>', null, [], { ...page, html: '<b>text</b>' },
        { ...page, domTemplate: {} }, scoped]) {
        assert.throws(() => read(invalid), /invalid embedded page/);
    }
    assert.throws(() => read({ ...scoped, html: '' }, true), /invalid embedded page/);
});

test('only explicit portable markup is parsed and reusing DOM skips parsing', async t => {
    const manager = new StateManager();
    const parsed = { querySelector: () => null };
    const importer = t.mock.method(StateSnapshot, 'parseMarkup', () => parsed);
    t.mock.method(manager, 'restoreSnapshot', (data, options, context) => context.fragment);

    const data = { format: 'TargetJS', html: '<div>Saved</div>' };
    assert.equal(await manager.restoreCheckpoint(data, { reuseDom: true }), undefined);
    assert.equal(await manager.restoreCheckpoint(Object.create(data)), undefined);
    assert.equal(importer.mock.callCount(), 0);
    assert.equal(await manager.restoreCheckpoint(JSON.stringify(data)), parsed);
    assert.deepEqual(importer.mock.calls[0].arguments, [data.html]);
    assert.equal(importer.mock.callCount(), 1);
});

test('script-bearing JSON markup is rejected before the current page is changed', async t => {
    const manager = new StateManager();
    const commit = t.mock.method(manager, 'restoreSnapshot', () => true);
    t.mock.method(StateSnapshot, 'parseMarkup', () => ({ querySelector: name => name === 'script' }));
    await assert.rejects(manager.restoreCheckpoint({ html: '<script type="application/json">{}</script>' }),
        /invalid HTML fragment/);
    assert.equal(commit.mock.callCount(), 0);
});
