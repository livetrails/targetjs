import test from 'node:test';
import assert from 'node:assert/strict';
import { TargetExecutor, TargetUtil, ScheduleUtil, TUtil } from '../src/index.js';
import { TargetManager } from '../src/TargetManager.js';

const noop = () => {};
const manager = new TargetManager();
const listKeys = ['valueList', 'stepList', 'intervalList', 'easingList'];

function fixture() {
    return {
        targets: {}, targetValues: {}, allTargetMap: {}, originalTargetNames: [],
        val: () => 0, getTargetCycle: () => 0, getTargetCycles: () => 2,
        getTargetValue: () => 12, getTargetSteps: () => 3,
        isTargetDone: () => false, isTargetImperative: key => key.endsWith('+'),
        setLastUpdate: noop, setTargetStatus: noop, setActual: noop,
        handleSpecialTargetEnd: noop, addToStyleTargetList: noop,
        incrementTargetCycle: noop, resetTargetStep: noop, resetTargetInitialValue: noop,
        resetTargetExecutionFlag: noop, addToUpdatingTargets: noop
    };
}

test('reserved names and their TargetJS aliases never create or execute a target', () => {
    const model = fixture();
    const before = Object.getOwnPropertyDescriptors(Object.prototype);
    for (const key of ['__proto__', 'constructor', 'prototype', '___proto__$$',
        '__proto__+', '_constructor$$', 'prototype+', 'constructor$$+', ['__proto__']]) {
        TargetUtil.bindTarget(model, key);
        TargetExecutor.executeDeclarativeTarget(model, key, { prepare: true });
        TargetExecutor.executeImperativeTarget(model, key, 17);
        assert.equal(TargetExecutor.assignImperativeTargetValue(model, key), undefined);
        manager.fireOnEnd(model, key);
        assert.deepEqual(manager.catchupTargetByElapsed(model, key), { done: false });
    }
    assert.deepEqual(model.allTargetMap, {});
    assert.deepEqual(model.targetValues, {});
    assert.deepEqual(Object.getOwnPropertyDescriptors(Object.prototype), before);
});

test('inherited records cannot be wrapped, advanced or cleaned up', () => {
    const model = fixture();
    const record = Object.freeze({ value() {}, valuePointer: 2, catchupAt: 3, loadingResult: 5 });
    model.targets = Object.create({ x: record });
    model.targetValues = Object.create({ x: record, 'x+': record });
    TargetUtil.bindTarget(model, 'x');
    TargetExecutor.executeDeclarativeTarget(model, 'x');
    manager.fireOnStep(model, 'x', 1);
    manager.fireOnEnd(model, 'x');
    manager.setActualValue(model, 'x');
    assert.deepEqual(manager.catchupTargetByElapsed(model, 'x'), { done: false });
    const own = TargetExecutor.assignImperativeTargetValue(model, 'x+');
    assert.notEqual(own, record);
    assert.equal(own.epoch, 1);
    assert.equal(Object.hasOwn(model.targetValues, 'x+'), true);
    assert.equal(record.valuePointer, 2);
    assert.equal(record.catchupAt, 3);
});

test('ordinary own names and null-prototype maps preserve callback identity and context', () => {
    const model = fixture();
    model.targets = Object.create(null);
    const source = function() { return this.key; };
    const step = function(n) { return n + 1; };
    const target = model.targets.toString = { value: source, onXStep: step };
    Object.defineProperty(target, 'constructor', { enumerable: true, get: assert.fail });
    TargetUtil.bindTarget(model, 'toString', undefined, 'done$$', 0);
    TargetUtil.bindTarget(model, 'toString', undefined, 'done$$', 0);
    assert.equal(target.value.__targetjsSource, source);
    assert.equal(target.value.call(model), 'toString');
    assert.equal(target.onXStep.__targetjsSource, step);
    assert.equal(target.onXStep.call(model, 4), 5);
    assert.equal(target.activateNextTarget, 'done$$');
});

test('object-form setTarget keeps safe siblings and skips reserved keys before reading them', t => {
    const model = fixture();
    t.mock.method(TargetExecutor, 'updateTarget', noop);
    const values = { x: { value: 15, steps: 9 }, y: 24 };
    for (const key of ['__proto__', 'constructor', 'prototype', '_constructor$$']) {
        Object.defineProperty(values, key, { enumerable: true, get: assert.fail });
    }
    TargetExecutor.executeImperativeTarget(model, '+', values);
    assert.deepEqual(Object.keys(model.targetValues), ['x+', 'y+']);
    assert.equal(model.targetValues['x+'].value, 15);
    assert.equal(model.targetValues['x+'].steps, 9);
    assert.equal(model.targetValues['y+'].value, 24);
});

test('replacing a list with one value deletes exactly the obsolete animation fields', t => {
    t.mock.method(TargetExecutor, 'updateTarget', noop);
    const model = fixture();
    TargetExecutor.executeImperativeTarget(model, 'x', { list: [1, 2, 3], steps: 6 });
    const value = model.targetValues['x+'];
    assert.ok(listKeys.every(key => Object.hasOwn(value, key)));
    TargetExecutor.executeImperativeTarget(model, 'x', 21, 4);
    assert.equal(model.targetValues['x+'], value);
    assert.ok(listKeys.every(key => !Object.hasOwn(value, key)));
    assert.equal(value.value, 21);
    assert.equal(value.epoch, 2);
});

for (const key of ['x', 'x+']) {
    test('cycle end clears the own value pointer for ' + key, t => {
        const model = fixture();
        model.targetValues[key] = { valuePointer: 2 };
        t.mock.method(manager, 'calculateTargetStatus', () => 'active');
        const restart = t.mock.method(TargetExecutor, 'executeDeclarativeTarget', noop);
        t.mock.method(TUtil, 'handleValueChange', noop);
        t.mock.method(TargetUtil, 'shouldActivateNextTarget', noop);
        manager.fireOnEnd(model, key);
        assert.equal(Object.hasOwn(model.targetValues[key], 'valuePointer'), false);
        assert.equal(restart.mock.callCount(), key === 'x' ? 1 : 0);
    });
}

test('catch-up keeps the final value and removes its timing marker', t => {
    const model = fixture();
    model.targetValues.x = { valueList: [0, 89], catchupAt: 1 };
    t.mock.method(ScheduleUtil, 'advanceTargetByElapsed', () => ({ done: true, steps: 3 }));
    assert.equal(manager.catchupTargetByElapsed(model, 'x').done, true);
    assert.equal(model.targetValues.x.value, 89);
    assert.equal(Object.hasOwn(model.targetValues.x, 'catchupAt'), false);
});

test('GPU replacement has a fresh owner and preserves the epoch', () => {
    const child = fixture();
    const spec = { value: 25, steps: 7 };
    const first = TargetExecutor.registerCompiledImperativeValue(child, 'x+', spec);
    const second = TargetExecutor.registerCompiledImperativeValue(child, 'x+', spec);
    assert.notEqual(first, second);
    assert.equal(second.epoch, first.epoch + 1);
    assert.equal(second.value, 25);
    assert.equal(TargetExecutor.registerCompiledImperativeValue(child, '__proto__+', spec), undefined);
    assert.equal(TargetExecutor.activateCompiledTarget({}, '__proto__', 'x'), false);
});

test('GPU completion follows the same child across a move and ignores removed children', () => {
    const state = { started: true, overriddenMainTargets: { x: true } };
    const states = [{ started: true }, state];
    const runtime = { tmodel: { childRuntimeStates: states }, completeIfReady: i => i };
    assert.equal(TargetUtil.finishCompiledMainProgram(runtime, 0, state), 1);
    assert.equal(states[0].started, true);
    assert.equal(state.mainFinished, true);
    assert.equal(Object.hasOwn(state, 'overriddenMainTargets'), false);
    states.pop();
    assert.equal(TargetUtil.finishCompiledMainProgram(runtime, 1, state), false);
    assert.equal(TargetUtil.finishCompiledMainProgram(runtime, '__proto__', Object.prototype), false);
});

test('reset clears own loading state and leaves inherited state untouched', () => {
    const model = fixture();
    Object.assign(model, { removeFromActiveTargets: noop, removeFromAnimatingMap: noop, removeFromUpdatingTargets: noop });
    const parent = Object.freeze({ loadingSourceKey: 'fetch', loadingResult: 10 });
    model.targetValues = Object.create({ prior: parent });
    model.targetValues.next = { ...parent };
    TargetUtil.resetTargetStateOnly(model, 'prior');
    TargetUtil.resetTargetStateOnly(model, 'next');
    assert.equal(parent.loadingResult, 10);
    assert.equal(Object.hasOwn(model.targetValues.next, 'loadingSourceKey'), false);
    assert.equal(Object.hasOwn(model.targetValues.next, 'loadingResult'), false);
});

test('a replaced GPU activation map survives late completion of its predecessor', async () => {
    const state = { activationCount: 0, originalTargetName: 'addChildren' };
    let completions = 0;
    const runtime = {
        tmodel: { ...fixture(), childRuntimeStates: [state], childRuntimePrograms: [[{ key: 'move' }]] },
        activeTargets: [], findTargetIndex: () => 0, isIntervalTarget: () => false,
        runActivatedSequence: () => true, completeIfReady() { completions++; }
    };
    assert.equal(TargetExecutor.activateCompiledTarget(runtime, 0, 'move'), true);
    const pending = runtime.activeTargets[0]['move-1'];
    runtime.activeTargets[0] = { 'move-1': 'replacement' };
    await pending;
    assert.equal(runtime.activeTargets[0]['move-1'], 'replacement');
    assert.equal(completions, 0);
    assert.equal(TargetExecutor.activateCompiledTarget(runtime, 0, 'move'), true);
    await runtime.activeTargets[0]['move-2'];
    assert.equal(Object.hasOwn(runtime.activeTargets[0], 'move-2'), false);
    assert.equal(completions, 1);
});
