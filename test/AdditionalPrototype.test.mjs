import test from 'node:test';
import assert from 'node:assert/strict';
import { ParticleRuntime, ParticleTModel, TargetUtil } from '../src/index.js';
import { TModelManager } from '../src/TModelManager.js';

test('GPU resume checks the child index and activation ID before scheduling', async () => {
    const entry = { sequenceId: 'activation:move-1', targetIndex: 2 };
    const state = { executions: { move: entry }, originalTargetName: 'batch' };
    const runtime = new ParticleRuntime({ childRuntimeStates: [state], targets: {}, targetValues: {} });
    runtime.resumeExecution = () => true;
    let next;
    runtime.continueActivatedSequence = (i, j) => { next = [i, j]; };
    runtime.completeIfReady = () => true;
    assert.equal(runtime.resumeActivationSequence('__proto__', entry.sequenceId), false);
    assert.equal(runtime.resumeActivationSequence(0, entry.sequenceId), true);
    await runtime.activeTargets[0]['move-1'];
    assert.deepEqual(next, [0, 3]);
    assert.deepEqual(Object.keys(runtime.activeTargets[0]), []);
    entry.sequenceId = 'activation:__proto__';
    assert.equal(runtime.resumeActivationSequence(0, entry.sequenceId), false);
});

test('a sequential GPU batch stores only valid child properties on its own map', () => {
    const model = {
        targets: { batch$$: {} }, targetValues: {}, childTargetValues: {},
        childHandles: [{ allTargetMap: {} }], childTargetMaps: []
    };
    const setChildTarget = ParticleTModel.prototype.setChildTarget.bind(model);
    TargetUtil.withContext(model, 'batch$$', () => {
        setChildTarget('__proto__', 'x', 3);
        setChildTarget(0, 'constructor+', 7);
        setChildTarget(0, 'x', 24, 10);
    });
    assert.deepEqual(Object.keys(model.childTargetValues.batch[0]), ['x']);
    assert.deepEqual(model.childTargetValues.batch[0].x, { value: 24, steps: 10 });
    assert.deepEqual(model.childTargetMaps[0], { x: 'x' });
});

test('no-DOM catch-up skips inherited animation records', () => {
    const inherited = Object.freeze({ catchupAt: 17 });
    const model = { noDomUpdatingTargets: new Set(['x', '__proto__']), targetValues: Object.create({ x: inherited }) };
    TModelManager.prototype.catchupNoDomTargetsBeforeStyle(model);
    assert.equal(inherited.catchupAt, 17);
    assert.equal(model.noDomUpdatingTargets, undefined);
});
