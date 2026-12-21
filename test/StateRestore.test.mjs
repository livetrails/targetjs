// Run with Node 22.15+ or Node 24. Isolate StateUtil from the browser singleton.
// The fixture supplies all models. No DOM or factory is needed to import them.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { StateSnapshot } from "../src/StateSnapshot.js";

const hooks = registerHooks({
    resolve(name, context, next) {
        if (context.parentURL?.endsWith("/StateUtil.js") && ["./TUtil.js", "./TModelFactory.js"].includes(name)) {
            return { shortCircuit: true, url: "data:text/javascript,export const TUtil={},TModelFactory={}" };
        }
        return next(name, context);
    }
});
const { StateUtil } = await import("../src/StateUtil.js");
hooks.deregister();

const element = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
const ref = oid => ({ __targetjsTModelRef: oid });
function fixture() {
    const node = oid => ({
        oid, type: oid, targets: { size: { value: 20 } }, children: [],
        runtime: { state: { targetValues: {} }, fields: {} }
    });
    const parent = node("tRoot");
    const item = node("item");
    parent.children.push(item);
    const common = { count: 4, parent: ref("tRoot"), startTime: 111 };
    common.self = common;
    item.runtime.fields = { common, items: new Set([ref("tRoot"), ref("item")]) };
    const state = item.runtime.state;
    state.actualValues = { common, group: new Map([[ref("item"), common], [ref("tRoot"), ref("item")]]) };
    state.targetValues.size = { step: 3, steps: 8, lastUpdate: 22 };
    return { rootSnapshot: parent, capturedAt: 23, loaderSnapshot: {}, runSnapshot: [], visibleOids: [], oids: {} };
}
function mount(data, consumeDecoded) {
    class Stub {
        constructor(oid) { this.oid = oid; }
        initTargets() { this.targets.size.value++; }
    }
    const parent = new Stub("tRoot");
    const child = new Stub("item");
    const result = StateUtil.fromRuntimeSnapshot(data.rootSnapshot, null, {
        reuseModels: new Map([["tRoot", parent], ["item", child]]),
        consumeDecoded, timeOffset: 70
    });
    assert.equal(result.root, parent);
    assert.equal(child.parent, parent);
    assert.equal(child.targetDefinitions.size.value, 20);
    assert.equal(child.targets.size.value, 21);
    assert.equal(child.common, child.common.self);
    assert.equal(child.common.parent, parent);
    assert.equal(child.common, child._state.actualValues.common);
    assert.equal(child.common.count, 4);
    assert.equal(child.common.startTime, 111);
    assert.equal(child._state.actualValues.group.get(child), child.common);
    assert.equal(child._state.actualValues.group.get(parent), child);
    assert.deepEqual([...child.items], [parent, child]);
    assert.deepEqual(child._state.targetValues.size, { step: 3, steps: 8, lastUpdate: 92 });
    return child;
}

test("a fresh portable graph can transfer ownership without mutating the wire or another restore", () => {
    for (const compact of [false, true]) {
        const wire = JSON.parse(JSON.stringify(StateSnapshot.encode(fixture(), element, {}, { compact })));
        const original = JSON.stringify(wire);
        const decode = () => StateSnapshot.decode(wire, element, {}, { oid: "tRoot", type: "tRoot" });
        const first = decode();
        const child = mount(first, true);
        assert.equal(child._state, first.rootSnapshot.children[0].runtime.state);
        child.common.count++;
        child.targetDefinitions.size.value = 1;
        child.items.clear();
        assert.notEqual(mount(decode(), true).common, child.common);
        assert.equal(JSON.stringify(wire), original);
    }
});

test("an in-memory checkpoint remains reusable, including clocks and mutable declarations", () => {
    const checkpoint = fixture();
    const child = mount(checkpoint, false);
    assert.notEqual(child._state, checkpoint.rootSnapshot.children[0].runtime.state);
    child.common.count++;
    child._state.targetValues.size.lastUpdate = 120;
    child.targetDefinitions.size.value = 1;
    child.items.clear();
    assert.notEqual(mount(checkpoint, false).common, child.common);
});

test("in-place import resolves scoped parents and late GPU handles after rebuilding the runtime", () => {
    const data = fixture();
    const outer = { oid: "outer" };
    const handle = { oid: "gpu_0" };
    class Stub {
        initTargets() {}
        restoreRuntimeDerivedState() { this.childHandles = [handle]; }
    }
    const child = new Stub();
    child.oid = "item";
    const saved = data.rootSnapshot.children[0];
    saved.runtime.state.actualValues = { outer: ref("outer"), handle: ref(handle.oid), stale: ref("removed") };
    const { tmodelIdMap } = StateUtil.fromRuntimeSnapshot(saved, null, {
        consumeDecoded: true, externalModels: { outer }, reuseModels: new Map([["item", child]])
    });
    assert.equal(child._state.actualValues.outer, outer);
    assert.equal(child._state.actualValues.handle, handle);
    assert.equal(child._state.actualValues.stale, undefined);
    assert.equal(tmodelIdMap.gpu_0, handle);
    assert.equal(tmodelIdMap.outer, undefined);
});
