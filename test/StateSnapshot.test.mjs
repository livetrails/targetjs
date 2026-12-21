import test from "node:test";
import assert from "node:assert/strict";
import { StateSnapshot } from "../src/StateSnapshot.js";

const element = {
    innerHTML: '<button id="counter" tgjs="true">5</button>',
    querySelector() { return null; },
    querySelectorAll() { return [{ id: "counter", localName: "button" }]; }
};
const makeApp = delta => ({
    onClick() { return this.count + delta; },
    width: { value() { return 152; } }
});
const root = { oid: "tRoot", type: "tRoot", targetDefinitions: { start() {} } };
const easing = { LINEAR: x => x };
const model = (oid, targets, children = []) => ({
    oid, type: oid, targets, children,
    runtime: { state: {}, fields: {} }
});
function sample() {
    const app = makeApp(1);
    const counter = model("counter", app);
    counter.runtime.state = { count: 5, easing: easing.LINEAR };
    return {
        rootSnapshot: model("tRoot", root.targetDefinitions, [counter]),
        oids: { counter: 1, tRoot: 1 },
        visibleOids: ["counter"],
        capturedAt: 1015,
        loaderSnapshot: { entries: [], pendingRequests: [] },
        runSnapshot: [{ runId: "next", delay: 25 }]
    };
}
function send(data, options) {
    return JSON.stringify(StateSnapshot.encode(data, element, easing, options));
}
function read(payload, options = {}, dom = element) {
    return StateSnapshot.decode(payload, dom, easing, root, { app: makeApp(2), ...options });
}

test("cold hydration uses the client's closure and keeps the saved data", () => {
    const json = send(sample());
    assert.equal(json.includes("this.count + delta"), false);
    const wire = JSON.parse(json);
    delete wire.html; // PHP already emitted it
    const result = read(wire);
    const counter = result.rootSnapshot.children[0];
    assert.equal(counter.targets.onClick.call(counter.runtime.state), 7);
    assert.equal(counter.targets.width.value(), 152);
    assert.equal(counter.runtime.state.easing, easing.LINEAR);
    assert.equal(result.rootSnapshot.targets.start, root.targetDefinitions.start);
    assert.deepEqual(result.runSnapshot, [{ runId: "next", delay: 25 }]);
    assert.equal(result.oids.counter, 1);
});

test("shared values, maps, sets, cycles and special primitives survive JSON", () => {
    const data = sample();
    const item = { empty: undefined, num: 42n, nil: null, pattern: /path/gi };
    item.self = item;
    data.extra = [item, item, new Map([[item, new Set([item])]]), -0, NaN, Infinity, -Infinity, new Date(1000), ["ref", 99]];
    const wire = send(data);
    const x = read(wire).extra;
    assert.equal(x[0].self, x[1]);
    assert.ok(x[2].get(x[0]).has(x[1]));
    assert.ok(Object.hasOwn(x[0], "empty"));
    assert.equal(x[0].num, 42n);
    assert.equal(x[0].pattern.flags, "gi");
    assert.deepEqual(x.slice(3), data.extra.slice(3));
    assert.notEqual(x[0], read(wire).extra[0]);
});

test("explicit bindings distinguish generated closures with identical source", () => {
    const get = n => () => n;
    const bindings = { rows: [get(1), get(2)] };
    const data = sample();
    data.generated = bindings.rows;
    assert.throws(() => send(data), /unregistered callback/);
    const wire = send(data, { bindings });
    assert.throws(() => read(wire), /missing client callback/);
    const result = read(wire, { bindings: { rows: [get(3), get(4)] } });
    assert.deepEqual(result.generated.map(fn => fn()), [3, 4]);
});

test("matching live models and definitions by OID work without app shorthand", () => {
    const data = sample();
    const wire = send(data);
    const app = makeApp(8);
    const live = { ...root, allChildrenList: [{ oid: "counter", targetDefinitions: app }] };
    const revived = StateSnapshot.decode(wire, element, easing, live);
    assert.equal(revived.rootSnapshot.children[0].targets.onClick, app.onClick);
    const mapped = read(wire, { app: undefined, definitions: { counter: app } });
    assert.equal(mapped.rootSnapshot.children[0].targets.onClick, app.onClick);
});

test("reject stale builds, versions, model identities and mismatched DOM", () => {
    const wire = send(sample(), { build: "v1" });
    assert.throws(() => read(wire, { build: "v2" }), /build mismatch/);
    assert.throws(() => read({ ...JSON.parse(wire), version: 999 }), /unsupported format/);
    assert.throws(() => read(wire, { build: "v1", app: {} }), /missing client callback/);
    assert.throws(() => read(wire, { build: "v1" }, { querySelectorAll: () => [] }), /mounted HTML/);
    assert.throws(() => read(wire, { build: "v1" }, { querySelectorAll: () => [{ id: "other" }] }), /unknown or duplicate/);
    const data = sample();
    data.rootSnapshot.children.push(data.rootSnapshot.children[0]);
    assert.throws(() => send(data), /duplicate model/);
});

test("block malformed tokens, accidental prototype keys and unsupported objects", () => {
    const wire = JSON.parse(send(sample()));
    wire.state[0][1].push(["extra", ["ref", 999999]]);
    assert.throws(() => read(wire), /invalid reference/);
    wire.state[0][1].pop();
    wire.state[0][1].push(["__proto__", true]);
    assert.throws(() => read(wire), /invalid object key/);
    const data = sample();
    data.bad = new WeakMap();
    assert.throws(() => send(data), /unsupported WeakMap/);
});

test("a pending request cannot become a portable checkpoint", () => {
    const data = sample();
    data.loaderSnapshot.pendingRequests.push({ method: "POST" });
    assert.throws(() => send(data), /pending requests/);
});

function scene() {
    const data = sample();
    const host = data.rootSnapshot.children[0];
    host.gpu = { texture: true, surfaces: [] };
    host.runtime.fields = {
        gpuChildrenEnabled: true,
        explodeChildrenState: { renderer: "gpu", count: 1 },
        childHandleRuntimeStates: [{ oid: "counter_0", targets: { width: 10 } }],
        childActualValues: [{ x: 12, width: 10 }],
        childRuntimePrograms: [[{ key: "x", target: { value: [0, 24], steps: 50 } }]],
        childRuntimeStates: [{ started: true, executions: { main: { kind: "render", step: 25 } } }],
        gpuLogicalTreeStates: [{ isGroup: true, oid: "counter_group_1", targets: {},
            animations: [{ property: "rotate", step: 4, cycles: Infinity }], children: [{ index: 0 }] }]
    };
    return data;
}

test("particle programs, group progress and explosion metadata survive a wire round trip", () => {
    const result = read(send(scene())).rootSnapshot.children[0];
    assert.equal(result.gpu.texture, true);
    const fields = result.runtime.fields;
    assert.equal(fields.childActualValues[0].x, 12);
    assert.equal(fields.childRuntimeStates[0].executions.main.step, 25);
    assert.equal(fields.childRuntimePrograms[0][0].target.steps, 50);
    assert.equal(fields.gpuLogicalTreeStates[0].animations[0].cycles, Infinity);
    assert.equal(fields.gpuLogicalTreeStates[0].animations[0].step, 4);
});

test("GPU factories can supply matching client closures by handle OID or binding", () => {
    const data = scene();
    const fields = data.rootSnapshot.children[0].runtime.fields;
    const make = i => function() { return i * 2; };
    const x = make(1);
    fields.childHandleRuntimeStates[0].targets.x = x;
    fields.childRuntimePrograms[0][0].target.value = x;
    const result = snapshot => snapshot.rootSnapshot.children[0].runtime.fields.childRuntimePrograms[0][0].target.value();
    const json = send(data);
    assert.throws(() => read(json), /counter_0.x/);
    assert.equal(result(read(json, { definitions: { counter_0: { x: make(5) } } })), 10);
    const bound = send(data, { bindings: { x } });
    assert.equal(result(read(bound, { bindings: { x: make(8) } })), 16);
});

test("incomplete GPU arrays, missing texture, and missing device fail before reset", async () => {
    const data = scene();
    const wire = JSON.parse(send(data));
    const checkpoint = read(wire);
    data.rootSnapshot.children[0].runtime.fields.childRuntimeStates.pop();
    assert.throws(() => send(data), /incomplete GPU state/);
    assert.throws(() => StateSnapshot.writeGpuImages({}, { ...checkpoint, explodeSources: {} }), /texture/);
    await assert.rejects(StateSnapshot.prepareGpuRestore(checkpoint, wire, { initWebGpu: async () => false }), /without WebGPU/);
    await assert.rejects(StateSnapshot.prepareGpuRestore(checkpoint, wire, { webGpuAvailable: true }), /embedded PNG/);
    await StateSnapshot.prepareGpuRestore(sample(), {}, { webGpuDeviceFailed: true });
});

test("shared layers belong to one owner even when a member uses its canvas", () => {
    const canvas = {};
    const layer = { canvas: {} };
    const renderer = { canvas, sharedGpuMembers: new Set([{}]), sharedGpuLayers: new Map([["2", layer]]) };
    const host = { oid: "host", particleRenderer: renderer, gpuChildrenEnabled: true };
    const member = { oid: "member", particleRenderer: { canvas, sharedGpuOwner: renderer }, gpuChildrenEnabled: true };
    const layers = [...StateSnapshot.getGpuLayers([member, host])];
    assert.deepEqual(layers.map(item => item.id), ["host", "host:layer:2"]);
    assert.equal(layers[1].canvas, layer.canvas);
});

test("solid GPU fragments resume without waiting for an image", async () => {
    const events = [];
    const model = {
        hasDom: () => true, restoringParticleRuntime: true,
        explodeChildrenState: { renderer: "gpu" },
        waitForLayoutComplete: async () => events.push("layout"),
        syncParticleRenderer: async () => true,
        childHandles: [{ index: 0 }, { index: 1 }],
        particleRuntime: { markRenderReady: ids => events.push(ids) },
        particleRenderer: { waitForPresentedFrame: async () => events.push("frame") }
    };
    assert.equal(await StateSnapshot.reconnectGpu(model), true);
    assert.equal(model.restoringParticleRuntime, false);
    assert.deepEqual(events, ["layout", [0, 1], "frame"]);
});

function scopedSample() {
    const data = sample();
    data.rootSnapshot = data.rootSnapshot.children[0];
    data.scopeOid = "counter";
    data.rootTag = "button";
    data.rootAttributes = [["id", "counter"]];
    data.oids = {};
    data.runSnapshot = [];
    const host = { oid: "counter", type: "counter", targetDefinitions: makeApp(2) };
    const dom = { innerHTML: "5", querySelector() { return null; }, querySelectorAll() { return []; } };
    const wire = JSON.parse(JSON.stringify(StateSnapshot.encode(data, dom, easing)));
    return { wire, dom, host };
}

test("portable scoped snapshots bind to the selected TModel and keep its root attributes", () => {
    const { wire, dom, host } = scopedSample();
    const result = StateSnapshot.decode(wire, dom, easing, host);
    assert.equal(wire.scopeOid, "counter");
    assert.equal(wire.appOid, "counter");
    assert.deepEqual(result.rootAttributes, [["id", "counter"]]);
    assert.equal(result.rootSnapshot.targets.onClick.call(result.rootSnapshot.runtime.state), 7);
    assert.deepEqual(result.runSnapshot, []);
});

test("a scoped payload cannot be relabeled or applied to a different example", () => {
    const { wire, dom, host } = scopedSample();
    assert.throws(() => StateSnapshot.decode({ ...wire, scopeOid: "other" }, dom, easing, host), /scope mismatch/);
    assert.throws(() => StateSnapshot.decode(wire, dom, easing, { ...host, oid: "other" },
        { app: makeApp(2) }), /wrong snapshot root/);
});

test("own snapshot hooks on nested models resolve by owner and field name", () => {
    const data = sample();
    const counter = data.rootSnapshot.children[0];
    const panel = model("panel", {});
    counter.children.push(panel);
    const exclusion = key => key === "transientKeyOnServer";
    panel.runtime.fields.excludeRuntimeSnapshotField = exclusion;
    panel.runtime.fields.restoreRuntimeDerivedState = function() {};
    counter.runtime.fields.excludeRuntimeSnapshotField = exclusion;
    const json = send(data);
    assert.ok(!json.includes("transientKeyOnServer"));
    const child = {
        oid: "panel", targetDefinitions: {},
        excludeRuntimeSnapshotField() { return true; },
        restoreRuntimeDerivedState() { this.initialized = true; }
    };
    const host = {
        oid: "counter", targetDefinitions: makeApp(2),
        excludeRuntimeSnapshotField() { return false; },
        allChildrenList: [child]
    };
    const live = { ...root, allChildrenList: [host] };
    const result = StateSnapshot.decode(json, element, easing, live).rootSnapshot.children[0];
    const fields = result.children[0].runtime.fields;
    assert.equal(fields.excludeRuntimeSnapshotField, child.excludeRuntimeSnapshotField);
    assert.equal(fields.restoreRuntimeDerivedState, child.restoreRuntimeDerivedState);
    assert.equal(result.runtime.fields.excludeRuntimeSnapshotField, host.excludeRuntimeSnapshotField);
});

test("instance method resolution rejects missing, inherited and accessor properties", () => {
    const data = sample();
    data.rootSnapshot.children[0].runtime.fields.restoreRuntimeDerivedState = function() {};
    const json = send(data);
    assert.throws(() => read(json), /missing client method counter.restoreRuntimeDerivedState/);
    const inherited = { restoreRuntimeDerivedState() {} };
    const host = Object.assign(Object.create(inherited), { oid: "counter", targetDefinitions: makeApp(2) });
    const live = { ...root, allChildrenList: [host] };
    const decode = () => StateSnapshot.decode(json, element, easing, live);
    assert.throws(decode, /missing client method/);
    Object.defineProperty(host, "restoreRuntimeDerivedState", {
        enumerable: true, get() { throw new Error("getter was executed"); }
    });
    assert.throws(decode, /missing client method/);
});

test("bindings still work on a fresh client and nested data functions still require registration", () => {
    const data = sample();
    const fields = data.rootSnapshot.children[0].runtime.fields;
    const saveHook = () => "server";
    const restoreHook = () => "client";
    fields.getRuntimeSnapshotFields = saveHook;
    const wire = send(data, { bindings: { hook: saveHook } });
    const result = read(wire, { bindings: { hook: restoreHook } });
    assert.equal(result.rootSnapshot.children[0].runtime.fields.getRuntimeSnapshotFields, restoreHook);
    fields.options = { callback() {} };
    assert.throws(() => send(data), /unregistered callback.*fields.options.callback/);
});

function generatedExample(key = "children") {
    const data = sample();
    const parent = data.rootSnapshot;
    const calls = [];
    const batch = key === "addChildren";
    const make = i => ({ x: i * 36, y() { return i; } });
    const target = batch ? { instances: 3, value(i, cycle) { calls.push([i, cycle]); return make(i); } } :
        { cycles: 3, value(i) { calls.push(i); return make(i); } };
    const host = { ...root, targetDefinitions: { [key]: target } };
    parent.targets = host.targetDefinitions;
    const children = ["letter_44", "letter_45", "letter_46"].map((oid, i) => {
        const item = model(oid, make(i));
        item.targetRuntime = { y: { originalTargetName: key, originalTModel: { __targetjsTModelRef: parent.oid } } };
        return item;
    });
    const y = children[2].targets.y;
    // The first occurrence of a missing callback is in its parent's state.
    const record = {
        value: batch ? children.map(child => child.targets) : { y },
        cycle: batch ? 0 : 2, executionCount: batch ? 1 : 3,
        childAction: children.map(child => ({ __targetjsTModelRef: child.oid }))
    };
    parent.runtime.state = {
        targetValues: { [key]: record },
        recent: [y, y], firstByCallback: new Map([[y, "saved"]]), callbacks: new Set([y])
    };
    parent.children.push(...children);
    host.allChildrenList = [{ oid: "counter", targetDefinitions: makeApp(2) }];
    return { data, host, children, calls, record };
}

test("missing letters use the recorded cycle once, preserving saved values, references and live siblings", () => {
    const { data, host, children, calls } = generatedExample();
    const first = { y() { return 21; } };
    host.allChildrenList.push({ oid: children[0].oid, targetDefinitions: first });
    children[2].targets.x = 999;
    data.rootSnapshot.children.reverse();
    const result = StateSnapshot.decode(send(data), element, easing, host).rootSnapshot;
    assert.deepEqual(calls, [1, 2]);
    const { x, y } = result.children[0].targets;
    assert.equal(x, 999);
    assert.equal(y(), 2);
    assert.equal(result.children[1].targets.y(), 1);
    assert.equal(result.children[2].targets.y, first.y);
    const state = result.runtime.state;
    assert.equal(state.targetValues.children.value.y, y);
    assert.deepEqual(state.recent, [y, y]);
    assert.deepEqual([...state.callbacks], [y]);
    assert.deepEqual([...state.firstByCallback], [[y, "saved"]]);
});

test("a single addChildren batch preserves the instance index and prefers explicit definitions", () => {
    const { data, host, children, calls } = generatedExample("addChildren");
    const override = { y() { return 73; } };
    const saved = StateSnapshot.decode(send(data), element, easing, host, {
        definitions: { [children[1].oid]: override }
    }).rootSnapshot;
    assert.deepEqual(calls, [[0, 0], [2, 0]]);
    assert.deepEqual(saved.children.slice(1).map(child => child.targets.y()), [0, 73, 2]);
});

test("an invalid manifest, an unrelated event, or ambiguous child history cannot trigger recovery", () => {
    for (const mode of ["manifest", "event", "cycle", "parent", "getter"]) {
        const { data, host, children, calls, record } = generatedExample(mode === "event" ? "onClick" : "children");
        if (mode === "cycle") { record.cycle++; }
        if (mode === "parent") {
            for (const child of children) { child.targetRuntime.y.originalTModel.__targetjsTModelRef = "foreign"; }
        }
        const wire = JSON.parse(send(data));
        if (mode === "manifest") { wire.dom = []; }
        if (mode === "getter") {
            Object.defineProperty(host.targetDefinitions, "children", { get() { throw new Error("getter ran"); } });
        }
        assert.throws(() => StateSnapshot.decode(wire, element, easing, host), /mounted HTML|missing client callback/);
        assert.deepEqual(calls, []);
    }
});

test("compact records keep identities, scalar defaults, undefined and special numbers", () => {
    const data = sample();
    const records = Array.from({ length: 80 }, (_, i) => ({
        label: "progress", current: i, running: true, lastFrame: undefined, marker: null
    }));
    const fields = data.rootSnapshot.runtime.fields;
    fields.records = records;
    fields.special = [NaN, -0, Infinity, -Infinity, 456n, undefined, [], [0]];
    fields.references = new Map([[records[1], new Set([records, fields])]]);
    const v2 = send(data);
    const v3 = send(data, { compact: true });
    assert.ok(v3.length < v2.length * 0.5);
    const round = read(v3);
    const saved = round.rootSnapshot.runtime.fields;
    assert.deepEqual(saved.records, records);
    assert.deepEqual(saved.special, fields.special);
    assert.ok(saved.references.get(saved.records[1]).has(saved.records));
    assert.ok(saved.references.get(saved.records[1]).has(saved));
    assert.equal(send(round), v2);
});

test("a page consists of one mount and non-executable JSON, with no repeated HTML", () => {
    const data = sample();
    const message = "</ScRiPt><img src=x> & <!--";
    data.rootSnapshot.runtime.fields.message = message;
    const snapshot = JSON.parse(send(data, { compact: true, build: "demo" }));
    const html = StateSnapshot.page(snapshot);
    const prefix = '<div id="tgjs-root">' + element.innerHTML +
        '</div>\n<script id="state" type="application/json" data-targetjs="state">';
    assert.ok(html.startsWith(prefix));
    assert.equal(html.match(/<\/script>/gi).length, 1);
    const json = html.slice(prefix.length, -9);
    assert.equal(json.includes("<"), false);
    assert.equal(Object.hasOwn(JSON.parse(json), "html"), false);
    const bootstrapApp = { oid: "counter", type: "counter", targetDefinitions: makeApp(3) };
    const result = StateSnapshot.decode(json, element, easing, root, { bootstrapApp, build: "demo" });
    const counter = result.rootSnapshot.children[0];
    assert.equal(counter.targets.onClick.call(counter.runtime.state), 8);
    assert.equal(result.rootSnapshot.runtime.fields.message, message);
    assert.throws(() => StateSnapshot.page({ ...snapshot, appOid: null }), /one App/);
    assert.throws(() => StateSnapshot.decode(json, element, easing, root, {
        bootstrapApp: { ...bootstrapApp, oid: "other" }, build: "demo"
    }), /different App/);
});

test("scoped HTML contains its own element and can never be adopted as a page", () => {
    const { wire, dom, host } = scopedSample();
    const data = StateSnapshot.decode(wire, dom, easing, host);
    dom.outerHTML = '<button id="counter">5</button>';
    const scoped = StateSnapshot.encode(data, dom, easing, { compact: true }, true);
    const html = StateSnapshot.page(scoped);
    const prefix = dom.outerHTML + '\n<script type="application/json" data-targetjs="scope">';
    assert.ok(html.startsWith(prefix));
    assert.ok(html.endsWith('</script>'));
    assert.equal(html.includes('id="tgjs-root"'), false);
    const script = { textContent: html.slice(prefix.length, -9) };
    assert.throws(() => StateSnapshot.readEmbedded(script), /invalid embedded page/);
    const portable = StateSnapshot.readEmbedded(script, true);
    assert.equal(Object.hasOwn(portable, "html"), false);
    assert.equal(portable.version, 3);
    const restored = StateSnapshot.decode(portable, dom, easing, host);
    assert.equal(restored.scopeOid, "counter");
    assert.equal(restored.rootSnapshot.targets.onClick.call(restored.rootSnapshot.runtime.state), 7);
    const page = JSON.parse(send(sample()));
    delete page.html;
    assert.throws(() => StateSnapshot.readEmbedded({ textContent: JSON.stringify(page) }, true), /invalid embedded page/);
});

test("compact GPU data has the same semantics as the previous format", () => {
    const data = scene();
    const wire = send(data, { compact: true });
    assert.equal(JSON.parse(wire).version, 3);
    assert.equal(send(read(wire)), send(data));
});

test("compact snapshots support generated child closures and shared references", () => {
    const { data, host, calls } = generatedExample("addChildren");
    const result = StateSnapshot.decode(send(data, { compact: true }), element, easing, host).rootSnapshot;
    assert.deepEqual(calls, [[0, 0], [1, 0], [2, 0]]);
    assert.equal(result.children[3].targets.y(), 2);
    assert.equal(result.runtime.state.recent[0], result.children[3].targets.y);
});

test("invalid compact columns, references and row widths are rejected", () => {
    const payload = () => JSON.parse(send(sample(), { compact: true }));
    const badKey = payload();
    badKey.keys[0] = "__proto__";
    assert.throws(() => read(badKey), /invalid object key/);
    const badColumn = payload();
    badColumn.shapes[0][0] = [0, [1]];
    assert.throws(() => read(badColumn), /invalid constant/);
    const badRow = payload();
    badRow.state[0][1].pop();
    assert.throws(() => read(badRow), /invalid compact row/);
    const badRef = payload();
    badRef.state[0][1][0] = [-1];
    assert.throws(() => read(badRef), /invalid reference/);
});

function embeddedRoot(marker, jsonScript = true) {
    const nextElementSibling = {
        matches(selector) {
            return jsonScript && selector === 'script#state[type="application/json"]';
        },
        getAttribute(name) { return name === "data-targetjs" ? marker : null; }
    };
    return { id: "tgjs-root", nextElementSibling };
}

test("embedded detection requires the dedicated root and marked JSON sibling", () => {
    for (const marker of ["state", "ssg"]) {
        const mount = embeddedRoot(marker);
        assert.equal(StateSnapshot.embeddedScript(mount), mount.nextElementSibling);
    }
    assert.equal(StateSnapshot.embeddedScript({ id: "tgjs-root" }), undefined);
    assert.equal(StateSnapshot.embeddedScript(embeddedRoot(null)), undefined);
    assert.equal(StateSnapshot.embeddedScript(embeddedRoot("other")), undefined);
    assert.equal(StateSnapshot.embeddedScript(embeddedRoot("state", false)), undefined);
    assert.equal(StateSnapshot.embeddedScript({ ...embeddedRoot("state"), id: "other" }), undefined);
});

test("embedded data round-trips with a single copy of the markup", () => {
    for (const compact of [false, true]) {
        const snapshot = JSON.parse(send(sample(), { compact }));
        const html = StateSnapshot.page(snapshot);
        const textContent = html.slice(html.indexOf(">", html.indexOf("<script")) + 1, -9);
        const data = StateSnapshot.readEmbedded({ textContent });
        assert.equal(Object.hasOwn(data, "html"), false);
        assert.equal(read(data).rootSnapshot.children[0].runtime.state.count, 5);
    }
});

test("embedded state cannot be a scoped example, another document, or a local checkpoint", () => {
    const { html, ...snapshot } = JSON.parse(send(sample()));
    for (const data of [{ ...snapshot, html }, { ...snapshot, domTemplate: {} },
        { ...snapshot, scopeOid: "counter" }, { ...snapshot, format: "other" }]) {
        assert.throws(() => StateSnapshot.readEmbedded({ textContent: JSON.stringify(data) }), /invalid embedded page/);
    }
    assert.throws(() => StateSnapshot.readEmbedded({ textContent: "{" }), SyntaxError);
});

function callbackView(oid, values, previous = {}) {
    return { oid, type: oid, targetDefinitions: {}, _state: { actualValues: values, lastActualValues: previous } };
}

test("runtime callbacks and their earlier aliases resolve by owner, value table and array index", () => {
    for (const compact of [false, true]) {
        const data = sample();
        const view = model("exampleView", {});
        const other = model("exampleView1", {});
        data.rootSnapshot.children[0].children.push(view, other);
        const factory = name => () => name;
        const code = factory("server");
        const first = factory("a");
        const second = factory("b");
        view.runtime.state = {
            targetValues: { result: { value: code } },
            actualValues: { sourceCode: code, sourceCodes: [first, second] },
            lastActualValues: { sourceCode: factory("old") }
        };
        other.runtime.state.actualValues = { sourceCode: factory("sibling") };
        const client = callbackView(view.oid, {
            sourceCode: factory("client"), sourceCodes: [factory("c"), factory("d")]
        }, { sourceCode: factory("previous") });
        const sibling = callbackView(other.oid, { sourceCode: factory("second client") });
        const wire = send(data, { compact });
        assert.ok(!wire.includes("=> name"));
        const live = { ...root, allChildrenList: [sibling, client] };
        const restored = StateSnapshot.decode(wire, element, easing, live, { app: makeApp(3) }).rootSnapshot;
        const [a, b] = restored.children[0].children;
        const state = a.runtime.state;
        assert.equal(state.actualValues.sourceCode, client._state.actualValues.sourceCode);
        assert.equal(state.targetValues.result.value, state.actualValues.sourceCode);
        assert.equal(state.actualValues.sourceCode(), "client");
        assert.equal(state.lastActualValues.sourceCode(), "previous");
        assert.deepEqual(state.actualValues.sourceCodes.map(fn => fn()), ["c", "d"]);
        assert.equal(b.runtime.state.actualValues.sourceCode(), "second client");
        const owners = StateSnapshot.callbackOwners(restored, { exampleView: client, exampleView1: sibling });
        assert.equal(owners.get("exampleView"), client);
        assert.equal(owners.get("exampleView1"), sibling);
    }
});

test("bindings and original target definitions take precedence over val() slots", () => {
    const data = sample();
    const host = data.rootSnapshot.children[0];
    const load = () => 1;
    host.runtime.state.actualValues = { sourceCode: load, method: host.targets.onClick, linear: easing.LINEAR };
    const wire = send(data, { bindings: { load } });
    const client = () => 2;
    const copy = read(wire, { bindings: { load: client } }).rootSnapshot.children[0];
    assert.equal(copy.runtime.state.actualValues.sourceCode, client);
    assert.equal(copy.runtime.state.actualValues.method, copy.targets.onClick);
    assert.equal(copy.runtime.state.actualValues.linear, easing.LINEAR);
});

test("runtime lookup ignores inherited callbacks and never calls accessors", () => {
    const data = sample();
    data.rootSnapshot.children[0].runtime.state.actualValues = { sourceCode() {} };
    const wire = send(data);
    const values = Object.create({ sourceCode() {} });
    const host = callbackView("counter", values);
    const decode = () => StateSnapshot.decode(wire, element, easing, { ...root, allChildrenList: [host] }, { app: makeApp(1) });
    assert.throws(decode, /missing client callback counter.actualValues.sourceCode/);
    Object.defineProperty(values, "sourceCode", { get() { throw new Error("getter ran"); } });
    assert.throws(decode, /missing client callback counter.actualValues.sourceCode/);
    Object.defineProperty(host, "_state", { get() { throw new Error("getter ran"); } });
    assert.throws(decode, /missing client callback counter.actualValues.sourceCode/);
});

test("value callback paths reject unexpected tables and non-index array keys", () => {
    const data = sample();
    data.rootSnapshot.children[0].runtime.state.actualValues = { codes: [() => 2] };
    const wire = send(data);
    const path = '["value","counter","actualValues","codes","0"]';
    assert.ok(wire.includes(path));
    assert.throws(() => read(wire.replace(path, path.replace("actualValues", "targets"))), /invalid value callback path/);
    for (const index of ["constructor", "-1", "01"]) {
        assert.throws(() => read(wire.replace(path, path.replace('"0"', '"' + index + '"'))), /invalid callback index/);
    }
});

test("startup resolves missing callbacks once after validating the build, app and DOM", () => {
    const data = sample();
    const host = data.rootSnapshot.children[0];
    const view = model("exampleView", { onSwipe() {} });
    host.children.push(view);
    const generated = () => 0;
    view.runtime.state.actualValues = { sourceCode: generated };
    view.runtime.state.callbackTargets = new Map([["sourceCode", "compile"]]);
    view.runtime.state.other = new Set([generated]);
    const wire = send(data, { compact: true });
    const app = { oid: "counter", type: "counter", targetDefinitions: makeApp(2) };
    const client = callbackView(view.oid, { sourceCode: () => 4 });
    client.targetDefinitions = { onSwipe() { return 5; } };
    let runs = 0;
    function recover(saved, slots, missing) {
        runs++;
        assert.equal(saved.oid, app.oid);
        assert.equal(saved.children[0].runtime.state.callbackTargets.get("sourceCode"), "compile");
        assert.deepEqual([...slots.get("exampleView")], ["sourceCode"]);
        assert.ok(missing.has("exampleView"));
        return new Map([["exampleView", client]]);
    }
    const decode = (dom, opts) => StateSnapshot.decode(wire, dom, easing, root, { bootstrapApp: app, ...opts }, recover);
    assert.throws(() => decode(element, { build: "stale" }), /build mismatch/);
    assert.throws(() => decode(element, { bootstrapApp: { ...app, type: "wrong" } }), /incompatible App/);
    assert.throws(() => decode({ querySelectorAll: () => [] }), /mounted HTML/);
    assert.equal(runs, 0);
    const restored = decode(element).rootSnapshot.children[0].children[0];
    assert.equal(runs, 1);
    assert.equal(restored.runtime.state.actualValues.sourceCode(), 4);
    assert.ok(restored.runtime.state.other.has(client._state.actualValues.sourceCode));
    assert.equal(restored.targets.onSwipe(), 5);
});

test("callback producer metadata accepts only a map of string keys and target names", () => {
    const data = sample();
    const state = data.rootSnapshot.children[0].runtime.state;
    for (const bad of [{}, "load", new Map([[2, "load"]]), new Map([["code", {}]])]) {
        state.callbackTargets = bad;
        assert.throws(() => send(data), /invalid callback producer/);
    }
});

test("shared records keep separate client closures, values, methods and cycles", () => {
    const data = sample();
    const owner = data.rootSnapshot.children[0];
    const views = [];
    for (let i = 0; i < 120; i++) {
        const oid = "word" + i;
        const saved = model(oid, { width: () => -1, height: () => -2 });
        saved.runtime.fields.paint = () => -3;
        const state = saved.runtime.state;
        state.actualValues = { codes: [() => -4], count: i, offset: i };
        state.map = new Map([["fn", i], [state, new Set([state, saved.targets])]]);
        state.self = state;
        owner.children.push(saved);
        const view = callbackView(oid, { codes: [() => i + 4] });
        view.targetDefinitions = { width: () => i + 1, height: () => i + 2 };
        view.paint = () => i + 3;
        views.push(view);
    }
    const wire = send(data, { compact: true });
    const packed = JSON.parse(wire);
    assert.equal(packed.version, 4);
    assert.ok(packed.templates.some(([, , row]) => row.some(field => field[0] === "fn")));
    assert.ok(wire.length < send(data).length / 2);
    const live = { ...root, allChildrenList: views.reverse() };
    const result = StateSnapshot.decode(wire, element, easing, live, { app: makeApp(3) });
    const words = result.rootSnapshot.children[0].children;
    words.forEach((word, i) => {
        const { fields, state } = word.runtime;
        assert.equal(word.targets.width(), i + 1);
        assert.equal(word.targets.height(), i + 2);
        assert.equal(fields.paint(), i + 3);
        assert.equal(state.actualValues.codes[0](), i + 4);
        assert.equal(state.actualValues.count, i);
        assert.equal(state.actualValues.offset, i);
        assert.equal(state.self, state);
        assert.equal(state.map.get("fn"), i);
        assert.deepEqual([...state.map.get(state)], [state, word.targets]);
    });
    words[0].runtime.state.actualValues.count = 77;
    assert.equal(words[1].runtime.state.actualValues.count, 1);
});

test("shared record validation rejects invalid rows, offsets, slots and widths", () => {
    const data = sample();
    data.more = Array.from({ length: 200 }, (_, i) => ({ nested: { i }, total: i }));
    const wire = send(data, { compact: true });
    const invalid = change => {
        const table = JSON.parse(wire);
        assert.equal(table.version, 4);
        change(table);
        assert.throws(() => read(table), /invalid template|invalid reference/);
    };
    invalid(table => { table.state[0] = table.templates.length; });
    invalid(table => { table.state.find(row => Array.isArray(row) && row[0] < 0).push(null); });
    invalid(table => { table.templates[0] = ["array", 1, [1]]; });
    invalid(table => { table.templates[0] = ["array", 1, [["fn", 0, "global", "foo"]]]; });
    invalid(table => { table.templates[0] = ["map", 1, [0]]; });
    invalid(table => { table.templates[0] = ["array", 1, Array(257).fill(0)]; });
    invalid(table => {
        const offset = table.templates.flatMap(([, , row]) => row).find(token => token[0] === "+");
        offset[1] = table.state.length;
    });
});

test("startup awaits array producers only after validation and refills alias references", async () => {
    const data = sample();
    const view = model("exampleView", {});
    data.rootSnapshot.children[0].children.push(view);
    const fn = () => "server";
    view.runtime.state.actualValues = { sourceCodes: [fn] };
    view.runtime.state.aliases = new Set([fn]);
    const json = send(data, { compact: true });
    let calls = 0;
    const client = callbackView("exampleView", { sourceCodes: [() => "client"] });
    const decode = (dom, recover) => StateSnapshot.decode(json, dom, easing, root, { app: makeApp(1) }, recover);
    async function recover(saved, slots) {
        calls++;
        assert.equal(saved.oid, "counter");
        assert.deepEqual([...slots.get("exampleView")], ["sourceCodes"]);
        await Promise.resolve();
        return new Map([["exampleView", client]]);
    }
    assert.throws(() => decode({ querySelectorAll: () => [] }, recover), /mounted HTML/);
    assert.equal(calls, 0);
    await assert.rejects(decode(element, async () => { throw new Error("changed"); }), /changed/);
    const restored = await decode(element, recover);
    const state = restored.rootSnapshot.children[0].children[0].runtime.state;
    assert.equal(calls, 1);
    assert.equal(state.actualValues.sourceCodes[0](), "client");
    assert.ok(state.aliases.has(client._state.actualValues.sourceCodes[0]));
});

test("v4 callback arrays wait for missing owners, state and value tables", async () => {
    const data = sample();
    const host = data.rootSnapshot.children[0];
    const count = 50;
    const owners = [];
    const clients = new Map();
    for (let i = 0; i < count; i++) {
        const id = "view" + i;
        const view = model(id, {});
        const callback = () => "captured";
        view.runtime.state.actualValues = { sourceCodes: [callback] };
        view.runtime.state.callbackTargets = new Map([["sourceCodes", "fetch"]]);
        view.runtime.state.alias = callback;
        host.children.push(view);
        // Warm and cold branches can coexist when a page has many examples.
        const partial = [undefined, {}, { _state: null }, { _state: {} }, { _state: { actualValues: null } }][i % 5];
        if (partial) { owners.push({ oid: id, type: id, targetDefinitions: {}, ...partial }); }
        clients.set(id, callbackView(id, { sourceCodes: [() => i] }));
    }
    const wire = JSON.parse(send(data, { compact: true }));
    assert.equal(wire.version, 4);
    const live = { ...root, allChildrenList: owners };
    let attempts = 0;
    const restored = await StateSnapshot.decode(wire, element, easing, live, { app: makeApp(1) }, async (_, slots) => {
        attempts++;
        assert.equal(slots.size, count);
        for (const id of clients.keys()) { assert.deepEqual([...slots.get(id)], ["sourceCodes"]); }
        return clients;
    });
    assert.equal(attempts, 1);
    restored.rootSnapshot.children[0].children.forEach((view, i) => {
        const state = view.runtime.state;
        assert.equal(state.actualValues.sourceCodes[0](), i);
        assert.equal(state.alias, state.actualValues.sourceCodes[0]);
    });
});

test("a callback still unavailable after startup identifies the precise slot", async () => {
    const data = sample();
    const view = model("exampleView", {});
    data.rootSnapshot.children[0].children.push(view);
    view.runtime.state.actualValues = { sourceCodes: [() => 0] };
    const wire = send(data, { compact: true });
    const live = { ...root, allChildrenList: [] };
    const recover = async () => new Map([["exampleView", callbackView("exampleView", {})]]);
    await assert.rejects(StateSnapshot.decode(wire, element, easing, live, { app: makeApp(1) }, recover),
        /missing client callback exampleView\.actualValues\.sourceCodes\[0\]/);
});

function largePage() {
    const data = sample();
    const text = "Example with quotes and markup </script> 🐾\n".repeat(8);
    const labels = Array.from({ length: 1000 }, (_, i) => ({
        id: "word" + i, active: false, label: "hello", frame: { step: i % 20, interval: 8 }
    }));
    // The outer and inner reference ranges overlap. They must still point
    // at the same instances after expanding the compact arrays.
    const shared = Array.from({ length: 240 }, () => ({}));
    data.extra = {
        labels, shared: [shared, ...shared], mirror: labels[10].frame,
        sources: [text], code: text, values: [undefined, -0, Infinity, NaN],
        refs: new Map([[labels[9], new Set([labels[10]])]])
    };
    data.extra.self = data.extra;
    return data;
}

test("pooled records preserve aliases and progress without repeating long text", () => {
    const data = largePage();
    const packed = JSON.parse(send(data, { compact: true }));
    assert.equal(packed.version, 5);
    assert.ok(packed.layout.some(Array.isArray));
    assert.ok(packed.layout.some(id => id < -4));
    assert.equal(packed.literals.filter(item => item === data.extra.code).length, 1);
    assert.equal(JSON.stringify(packed).split("Example with quotes").length - 1, 8);
    const restored = read(packed);
    assert.equal(JSON.stringify(StateSnapshot.encode(restored, element, easing)), send(data));
    const { extra } = restored;
    assert.equal(extra.mirror, extra.labels[10].frame);
    assert.equal(extra.mirror.step, 10);
    assert.equal(extra.self, extra);
    assert.equal(extra.shared[0][20], extra.shared[21]);
    assert.ok(extra.refs.get(extra.labels[9]).has(extra.labels[10]));
    assert.deepEqual(extra.values, data.extra.values);
    extra.mirror.step++;
    assert.equal(extra.labels[30].frame.step, 10);
    assert.equal(read(packed).extra.mirror.step, 10);
});

test("pooled template callbacks use each live owner after a cold restore", () => {
    const data = largePage();
    const live = [];
    for (let i = 0; i < 70; i++) {
        const id = "tile" + i;
        const child = model(id, { onClick() { return -1; } });
        child.runtime.fields.paint = () => -2;
        child.runtime.state.actualValues = { programs: [() => -3] };
        data.rootSnapshot.children[0].children.push(child);
        const owner = callbackView(id, { programs: [() => i + 2] });
        owner.targetDefinitions = { onClick() { return i; } };
        owner.paint = () => i + 1;
        live.push(owner);
    }
    const wire = send(data, { compact: true });
    assert.equal(JSON.parse(wire).version, 5);
    const decoded = StateSnapshot.decode(wire, element, easing,
        { ...root, allChildrenList: live.reverse() }, { app: makeApp(9) });
    decoded.rootSnapshot.children[0].children.forEach((child, i) => {
        assert.equal(child.targets.onClick(), i);
        assert.equal(child.runtime.fields.paint(), i + 1);
        assert.equal(child.runtime.state.actualValues.programs[0](), i + 2);
    });
});

test("invalid pooled tables are rejected before invoking any recovery function", () => {
    const wire = send(largePage(), { compact: true });
    let calls = 0;
    function reject(change) {
        const packed = JSON.parse(wire);
        change(packed);
        assert.throws(() => StateSnapshot.decode(packed, element, easing, root, { app: makeApp(1) },
            () => { calls++; }), /invalid index|invalid pooled|invalid reference list|unused pooled/);
    }
    reject(p => { p.layout[0] = [1, 5]; });
    reject(p => { p.layout.push([1, 257]); });
    reject(p => { p.layout[0] = -999999999; });
    reject(p => { p.layout[0] = p.templates.length; });
    reject(p => { p.args[0] = p.literals.length; });
    reject(p => { p.args.push(0); });
    reject(p => { p.state.push(["set", []]); });
    reject(p => {
        const text = p.state.flatMap(row => row[1]).find(x => x?.[0] === "text");
        text[1] = -1;
    });
    assert.equal(calls, 0);
});

test("publisher checksums are separate from JSON and absent from scoped exports", () => {
    const digest = "f".repeat(64);
    const s = JSON.parse(send(sample()));
    const page = StateSnapshot.page(s, [digest]);
    assert.ok(page.includes('data-targetjs-resources="' + digest + '"'));
    assert.ok(!page.split('data-targetjs="state">')[1].includes(digest));
    assert.ok(!StateSnapshot.page({ ...s, scopeOid: "counter" }, [digest]).includes(digest));
    assert.throws(() => StateSnapshot.page(s, ['" bad']), /invalid resource checksum/);
});

function completedTarget(value, time) {
    return {
        value, actual: value, step: 0, steps: 0, cycles: 1, interval: 0,
        status: "complete", executionCount: 1, executionFlag: true, completeCount: 1,
        creationTime: time, lastUpdate: time + 0.25, completeTime: time + 0.5,
        updateCount: 1, lastHandledUpdateCount: 1, onCompleteFired: true
    };
}

function completedPage(count = 40) {
    const data = sample();
    const state = data.rootSnapshot.children[0].runtime.state;
    state.actualValues = {};
    state.targetValues = {};
    for (let i = 0; i < count; i++) {
        const name = "label" + i;
        const value = "Hello " + i;
        state.actualValues[name] = value;
        state.targetValues[name] = completedTarget(value, i - 20);
    }
    return data;
}

test("completed targets reuse actual values, retaining history, aliases and key order", () => {
    const data = completedPage();
    const { actualValues, targetValues } = data.rootSnapshot.children[0].runtime.state;
    actualValues.width = 220;
    targetValues["_width$$"] = completedTarget(220, 1);
    targetValues["width+"] = {
        ...completedTarget(220, 2), isImperative: true, originalTargetName: "onClick",
        executionCount: 3, completeCount: 3, lastHandledUpdateCount: 2,
        triggeredByCompleteCountMap: new Map([["onClick", 3]])
    };
    data.ref = targetValues["width+"];
    targetValues.alias = data.ref;
    data.payload = { ...data.ref, lastUpdate: 9999 };
    const before = send(data);
    const wire = send(data, { compact: true });
    assert.equal(JSON.parse(wire).version, 6);
    assert.equal(wire.split('"Hello 12"').length, 2);
    assert.equal(send(data), before);
    const restored = read(wire);
    assert.equal(send(restored), before);
    const state = restored.rootSnapshot.children[0].runtime.state;
    assert.equal(state.targetValues.alias, restored.ref);
    assert.equal(state.targetValues["width+"].triggeredByCompleteCountMap.get("onClick"), 3);
    assert.equal(state.targetValues["_width$$"].actual, 220);
    assert.equal(restored.payload.lastUpdate, 9999);
    assert.equal(send(restored, { compact: true }), wire);
});

test("mixed states keep changed values, pending work, deferred callbacks and non-integral clocks", () => {
    const data = completedPage();
    const { actualValues, targetValues } = data.rootSnapshot.children[0].runtime.state;
    actualValues.label0 = "overridden";
    targetValues.label1.actual = undefined;
    targetValues.label2 = { ...targetValues.label2, status: "updating", steps: 20, step: 7 };
    targetValues.label3.status = "done";
    targetValues.label4 = { ...targetValues.label4, status: "active", pausedAt: 3 };
    targetValues.label5.creationTime = 0.1;
    targetValues.label6.easing = easing.LINEAR;
    targetValues.label7 = completedTarget(actualValues.label7 = { key: "data" }, 5);
    for (const [i, value] of [undefined, -0, NaN, null, false, 0, "", 10n].entries()) {
        actualValues["value" + i] = value;
        targetValues["value" + i] = completedTarget(value, 0);
    }
    const wire = JSON.parse(send(data, { compact: true }));
    assert.ok(wire.times.includes(0.1));
    const restored = read(wire);
    assert.equal(send(restored), send(data));
    assert.equal(restored.rootSnapshot.children[0].runtime.state.targetValues.label2.step, 7);
    assert.equal(JSON.parse(send(completedPage(1), { compact: true })).version, 3);
});

test("pooled completed rows and GPU handles restore without changing a running program", () => {
    const data = scene();
    const host = data.rootSnapshot.children[0];
    const fields = host.runtime.fields;
    fields.childHandleRuntimeStates[0].targetValues = { x: completedTarget(12, 18) };
    for (let i = 0; i < 300; i++) {
        const child = model("row" + i, {});
        const state = child.runtime.state;
        state.actualValues = { x: i, html: String(i) };
        state.targetValues = { x: completedTarget(i, i), html: completedTarget(String(i), i) };
        host.children.push(child);
    }
    const wire = JSON.parse(send(data, { compact: true }));
    assert.equal(wire.version, 6);
    assert.ok(wire.layout);
    const result = read(wire);
    assert.equal(send(result), send(data));
    const restored = result.rootSnapshot.children[0].runtime.fields;
    assert.equal(restored.childHandleRuntimeStates[0].targetValues.x.actual, 12);
    assert.equal(restored.childRuntimeStates[0].executions.main.step, 25);
});

test("corrupt completed rows and clock tables are rejected before recovery", () => {
    const data = completedPage();
    const values = data.rootSnapshot.children[0].runtime.state.targetValues;
    for (const [i, record] of Object.values(values).entries()) { record["extra" + i] = i; }
    const wire = send(data, { compact: true });
    let calls = 0;
    function reject(edit, message) {
        const snapshot = JSON.parse(wire);
        edit(snapshot);
        assert.throws(() => StateSnapshot.decode(snapshot, element, easing, root, { app: makeApp(1) },
            () => { calls++; }), message);
    }
    assert.equal(send(read(wire)), send(data));
    reject(s => { s.completed[0] = -1; }, /completion shapes/);
    reject(s => { s.clocks.push(1); }, /clock count/);
    reject(s => { s.clocks[0] = -1; }, /completion clock/);
    reject(s => { s.ticks = []; }, /completion clock/);
    reject(s => { s.shapes.lengths[0] = -1; }, /column count/);
    reject(s => { s.shapes.columns[0] = -999999; }, /column constant/);
    assert.equal(calls, 0);
});

test("a uniform batch keeps the existing constant columns without an extra clock table", () => {
    const data = completedPage(100);
    const { actualValues, targetValues } = data.rootSnapshot.children[0].runtime.state;
    for (const name of Object.keys(targetValues)) {
        actualValues[name] = 12;
        targetValues[name] = completedTarget(12, 6.25);
    }
    const wire = JSON.parse(send(data, { compact: true }));
    assert.equal(wire.completed, undefined);
    assert.equal(send(read(wire)), send(data));
});

function staticPage({ count = 60, completed = false } = {}) {
    const data = sample();
    const host = data.rootSnapshot.children[0];
    host.runtime.fields = { absX: 12.125, absY: -4.75 };
    function add(parent, id, x, y) {
        const item = model("cell" + id, {});
        const { state, fields } = item.runtime;
        const width = 7.125, height = 16;
        state.actualValues = { x, y, width, height };
        if (completed) {
            state.targetValues = { x: completedTarget(x, id), y: completedTarget(y, id) };
        }
        Object.assign(fields, {
            x, y, absX: parent.runtime.fields.absX + x, absY: parent.runtime.fields.absY + y,
            tfMap: { x: Math.floor(x), y: Math.floor(y), scale: 1.5 },
            styleMap: { width, height, fontSize: 12 }
        });
        parent.children.push(item);
        return item;
    }
    for (let i = 0; i < count; i++) {
        add(host, i, i % 10 * 7.125, -2.25 + Math.floor(i / 10) * 16);
    }
    if (count >= 60) {
        add(host, count, 9 * 7.125, -2.25 + 6 * 16);
        const nested = add(host.children[12], count + 1, -3.375, -0);
        add(nested, count + 2, 1.125, -4.125);
        data.ref = nested.runtime.fields.tfMap;
    }
    return data;
}

test("static positions round-trip exactly across rows, gaps, nested models and completed targets", () => {
    for (const completed of [false, true]) {
        const data = staticPage({ completed });
        const before = send(data);
        const json = send(data, { compact: true });
        const wire = JSON.parse(json);
        assert.equal(wire.version, 7);
        assert.equal(!!wire.completed, completed);
        assert.deepEqual(wire.geometry.slice(0, 3), [0, 25, 26]);
        assert.equal(send(data), before);
        const restored = read(json);
        assert.equal(send(restored), before);
        assert.equal(send(restored, { compact: true }), json);
        const nested = restored.rootSnapshot.children[0].children[12].children[0];
        assert.equal(nested.runtime.fields.tfMap, restored.ref);
        assert.ok(Object.is(restored.ref.y, -0));
        assert.equal(restored.ref.x, -4);
        if (completed) {
            assert.equal(nested.runtime.state.targetValues.x.actual, -3.375);
        }
    }
});

test("static layout leaves busy models, external DOM, GPU and nonstandard positions alone", () => {
    const data = staticPage();
    const cells = data.rootSnapshot.children[0].children;
    cells[0].runtime.state.activeTargetList = ["x"];
    cells[1].runtime.state.updatingTargetList = ["width"];
    cells[2].runtime.state.targetValues = { x: { status: "paused" } };
    cells[3].runtime.fields.animatingMap = new Map([["x", 1]]);
    cells[4].runtime.fields.pendingTargets = new Set(["fetch"]);
    cells[5].usesExistingDom = true;
    cells[6].gpuOwnerOid = "cell5";
    cells[7].runtime.fields.absY += 10;
    cells[8].runtime.fields.x += 0.000001;
    cells[9].runtime.state.passiveTargetList = ["tick"];
    cells[10].runtime.fields.tfMap.x = 59.7;
    cells[11].runtime.fields.styleMap.width = "50%";
    cells[12].runtime.fields.styleMap = cells[10].runtime.fields.styleMap;
    const before = send(data);
    const wire = JSON.parse(send(data, { compact: true }));
    assert.equal(wire.version, 7);
    const restored = read(wire);
    assert.equal(send(restored), before);
    const children = restored.rootSnapshot.children[0].children;
    assert.equal(children[12].runtime.fields.styleMap, children[10].runtime.fields.styleMap);
    assert.equal(children[11].runtime.fields.styleMap.width, "50%");
    assert.equal(children[10].runtime.fields.tfMap.x, 59.7);
});

test("very small or repeating static groups keep the earlier compact format", () => {
    for (const count of [2, 40]) {
        const data = staticPage({ count });
        if (count > 2) {
            for (const cell of data.rootSnapshot.children[0].children) {
                const { fields, state } = cell.runtime;
                fields.x = fields.y = state.actualValues.x = state.actualValues.y = 0;
                fields.absX = 12.125;
                fields.absY = -4.75;
            }
        }
        const wire = JSON.parse(send(data, { compact: true }));
        assert.ok(wire.version < 7 && !wire.geometry);
        assert.equal(send(read(wire)), send(data));
    }
});

test("deferred callback binding preserves reconstructed static fields", async () => {
    const data = staticPage();
    const cell = data.rootSnapshot.children[0].children[1];
    cell.runtime.state.actualValues.factory = () => "saved";
    const live = callbackView(cell.oid, { factory: () => "live" });
    const wire = send(data, { compact: true });
    assert.equal(JSON.parse(wire).version, 7);
    const result = await StateSnapshot.decode(wire, element, easing, root, { app: makeApp(2) }, async () => new Map([[cell.oid, live]]));
    const { fields, state } = result.rootSnapshot.children[0].children[1].runtime;
    assert.equal(state.actualValues.factory(), "live");
    assert.equal(state.actualValues.x, 7.125);
    assert.equal(state.actualValues.y, -2.25);
    assert.deepEqual(fields, cell.runtime.fields);
});

test("reject malformed layout records before replaying client callbacks", () => {
    const data = staticPage();
    data.rootSnapshot.children[0].children[2].runtime.state.actualValues.factory = () => 1;
    const json = send(data, { compact: true });
    for (const [change, error] of [
        [g => { g[1] = 26; }, /layout predecessor/],
        [g => { g[1] = 32; }, /invalid static layout/],
        [g => { g[2] = 25; }, /layout slot/],
        [g => { g.push(0); }, /layout count/],
        [g => { g.pop(); }, /invalid static layout/]
    ]) {
        const wire = JSON.parse(json);
        change(wire.geometry);
        assert.throws(() => StateSnapshot.decode(wire, element, easing, root, { app: makeApp(2) },
            () => assert.fail("unexpected callback recovery")), error);
    }
});

test("a style cache sharing actual values cannot erase its own size source", () => {
    const data = staticPage();
    const cell = data.rootSnapshot.children[0].children[0];
    cell.runtime.fields.styleMap = cell.runtime.state.actualValues;
    const wire = send(data, { compact: true });
    const restored = read(wire);
    const { fields, state } = restored.rootSnapshot.children[0].children[0].runtime;
    assert.equal(fields.styleMap, state.actualValues);
    assert.equal(send(restored), send(data));
});

test("scoped geometry keeps its root independent from the rest of the page", () => {
    const data = staticPage({ completed: true });
    data.rootSnapshot = data.rootSnapshot.children[0];
    data.rootAttributes = [["id", "counter"]];
    data.scopeOid = "counter";
    const wire = send(data, { compact: true });
    assert.equal(JSON.parse(wire).version, 7);
    const local = { oid: "counter", type: "counter", targetDefinitions: makeApp(7) };
    const result = StateSnapshot.decode(wire, element, easing, local);
    assert.equal(result.rootSnapshot.targets.onClick.call({ count: 10 }), 17);
    assert.equal(send(result), send(data));
    assert.deepEqual(result.rootSnapshot.runtime.fields, { absX: 12.125, absY: -4.75 });
});

function responsiveFixture() {
    const host = model("stage", { width: "100%" });
    host.runtime.state.actualValues = { domIsland: true, width: "100%" };
    host.runtime.fields.domIslandSize = { width: 512.875 };
    function append(parent, oid, width, x, targets) {
        const child = model(oid, targets);
        parent.children.push(child);
        child.runtime.state = {
            actualValues: { width, x, position: "absolute", left: 0 },
            targetValues: { x: { value: x, status: "complete" }, width: { value: width, status: "complete" } }
        };
        child.runtime.fields = { tfMap: { x: Math.floor(x), y: 12 }, styleMap: { width } };
        return child;
    }
    const layer = append(host, "group", 512.875, 0, {
        width() { return this.parent.getWidth(); }, onResize: ["width", "height"]
    });
    const inner = append(layer, "inner", 512.875, 0, {
        width: function() { return this.getParentValue('width'); }, onResize: "width"
    });
    const circle = append(inner, "circle", 30, 241.4375, { width: 30, x() { return this.getCenterX(); } });
    const button = append(layer, "button", 120, 196.4375, {
        width: 120, x() { return (this.parent.getWidth() - this.getWidth()) / 2; }
    });
    function makeDom() {
        const nodes = {};
        function add(item, parentElement) {
            const el = nodes[item.oid] = {
                id: item.oid, parentElement, attrs: {},
                style: { width: Math.floor(item.runtime.state.actualValues.width) + "px", left: "0px", position: "absolute" },
                setAttribute(k, v) { this.attrs[k] = v; },
                hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
            };
            item.children.forEach(child => add(child, el));
        }
        add(host);
        return { nodes, cloneNode: makeDom, querySelectorAll() { return Object.values(nodes); } };
    }
    return { host, layer, inner, circle, button, dom: makeDom() };
}

test("SSG expresses centered cells relative to their container, leaving the original tree untouched", () => {
    const { dom, host, circle } = responsiveFixture();
    const before = JSON.stringify(host);
    const { clone } = StateSnapshot.preparePageLayout(dom, host);
    assert.equal(clone.nodes.group.style.width, "100%");
    assert.equal(clone.nodes.inner.style.width, "100%");
    assert.equal(clone.nodes.button.style.left, "calc(50% - 256px)");
    assert.equal(clone.nodes.circle.style.left, "calc(50% - 256px)");
    assert.equal(clone.nodes.circle.attrs["data-tj-layout"], "x");
    assert.equal(clone.nodes.inner.attrs["data-tj-layout"], "width");
    assert.equal(circle.runtime.state.actualValues.x, 241.4375);
    assert.equal(JSON.stringify(host), before);
    assert.equal(dom.nodes.circle.style.left, "0px");
    assert.equal(dom.nodes.group.style.width, "512px");
});

test("fixed, dragged, paused, active, transformed and unrelated nodes retain pixel coordinates", () => {
    for (const edit of [
        item => { item.targets.x = 241.4375; },
        item => { item.targets.x = function() { return 241.4375; }; },
        item => { item.targets.x = function() { throw new Error("must never run"); }; },
        item => { item.runtime.state.actualValues.x += 0.2; },
        item => { item.runtime.state.targetValues["x+"] = { status: "paused" }; },
        item => { item.runtime.state.updatingTargetList = ["x"]; },
        item => { item.runtime.fields.animatingMap = new Map([["x", {}]]); },
        item => { item.runtime.fields.tfMap.rotate = 90; },
        item => { item.gpu = {}; }
    ]) {
        const { dom, host, circle } = responsiveFixture();
        edit(circle);
        const { clone } = StateSnapshot.preparePageLayout(dom, host);
        assert.equal(clone.nodes.circle.style.left, "0px");
        assert.equal(clone.nodes.circle.hasAttribute("data-tj-layout"), false);
        assert.equal(clone.nodes.button.attrs["data-tj-layout"], "x");
    }
});

test("fixed width and non-resizing parents break the chain even if their saved widths match", () => {
    for (const targets of [
        { width: 512.875, onResize: "width" },
        { width() { return Math.min(800, this.parent.getWidth()); }, onResize: "width" },
        { width() { return this.parent.getWidth(); }, onResize: ["height"] }
    ]) {
        const { host, layer, dom } = responsiveFixture();
        layer.targets = targets;
        assert.equal(StateSnapshot.preparePageLayout(dom, host), undefined);
    }
});

test("the preview shares the GPU clone and skips cells mounted outside their layout parent", () => {
    const { host, dom } = responsiveFixture();
    const markup = { clone: dom.cloneNode(true), canvases: [["canvas", "owner"]] };
    markup.clone.nodes.circle.parentElement = markup.clone.nodes.group;
    assert.equal(StateSnapshot.preparePageLayout(dom, host, markup), markup);
    assert.equal(markup.clone.nodes.circle.style.left, "0px");
    assert.equal(markup.clone.nodes.button.style.left, "calc(50% - 256px)");
    assert.deepEqual(markup.canvases, [["canvas", "owner"]]);
});

test("DOM fallback may recover the original factory only from its matching enclosing child slot", () => {
    for (const sameSlot of [true, false]) {
        const { data, host, calls } = generatedExample();
        const saved = data.rootSnapshot;
        const original = saved.targets;
        const outer = model("outer", { children: [original] }, [saved]);
        data.rootSnapshot = outer;
        const outerLive = { oid: "outer", type: "outer", targetDefinitions: outer.targets, allChildrenList: [host] };
        host.parent = outerLive;
        host.targetDefinitions = {
            children: { ...original.children, renderer: "dom", value() { throw new Error("wrong factory"); } }
        };
        if (!sameSlot) { outerLive.allChildrenList.unshift({ oid: "other", targetDefinitions: {} }); }
        const restore = () => StateSnapshot.decode(send(data), element, easing, outerLive);
        if (sameSlot) {
            const result = restore().rootSnapshot.children[0];
            assert.deepEqual(calls, [0, 1, 2]);
            assert.equal(result.children[3].targets.y(), 2);
        } else {
            assert.throws(restore, /missing client callback/);
            assert.deepEqual(calls, []);
        }
    }
});

test("a hover fade leaves a settled getCenterX target responsive without changing the fade", () => {
    for (const mode of ["updating", "animating", "complete"]) {
        const { host, button, dom } = responsiveFixture();
        button.targets.x = function() { return this.getCenterX(); };
        button.targets.onResize = "x";
        const { fields, state } = button.runtime;
        state.actualValues.opacity = 0.625;
        state.targetValues.onEnter = { status: "done" };
        state.targetValues["opacity+"] = { originalTargetName: "onEnter", status: mode, step: 5, steps: 20 };
        if (mode === "updating") { state.updatingTargetList = ["opacity+"]; }
        if (mode === "animating") { fields.animatingMap = new Map([["opacity+", true]]); }
        const before = structuredClone(button.runtime);
        const { clone } = StateSnapshot.preparePageLayout(dom, host);
        assert.equal(clone.nodes.button.attrs["data-tj-layout"], "x");
        assert.deepEqual(button.runtime, before);
        fields.animatingMap = new Map([["opacity+", true], ["x+", true]]);
        assert.equal(StateSnapshot.preparePageLayout(dom, host).clone.nodes.button.style.left, "0px");
    }
});

test("moving and paused geometry keep pixel coordinates during an unrelated fade", () => {
    for (const key of ["x", "x+", "width", "width+"]) {
        const { host, button, dom } = responsiveFixture();
        const { state } = button.runtime;
        state.updatingTargetList = ["opacity+"];
        state.targetValues[key] = { value: state.actualValues[key.replace("+", "")], status: "paused" };
        const { clone } = StateSnapshot.preparePageLayout(dom, host);
        assert.equal(clone.nodes.button.hasAttribute("data-tj-layout"), false);
    }
});

test("startup looks up each recovered declaration once even with indexed children still pending", async () => {
    for (const compact of [false, true]) {
        const { data, host, calls, children } = generatedExample();
        const view = model("view", { width: { value() { return 0; } } });
        view.runtime.state.actualValues = { sourceCode: () => "server" };
        view.runtime.fields.paint = () => "server";
        data.rootSnapshot.children.push(view);
        // A single row mixes an available binding with a deferred child callback.
        const bound = () => "bound";
        data.rootSnapshot.runtime.state.both = [bound, children[2].targets.y];
        const wire = JSON.parse(send(data, { compact, bindings: { bound } }));
        const original = JSON.stringify(wire);
        for (const version of [1, 2]) {
            calls.length = 0;
            const reads = [];
            function watch(owner, key) {
                return new Proxy(owner, {
                    getOwnPropertyDescriptor(object, name) {
                        if (name === key) { reads.push(key); }
                        return Reflect.getOwnPropertyDescriptor(object, name);
                    }
                });
            }
            const client = callbackView("view", watch({ sourceCode: () => version }, "sourceCode"));
            client.targetDefinitions = watch({ width: { value: () => version * 2 } }, "width");
            client.paint = () => version + 1;
            const options = { bindings: watch({ bound }, "bound") };
            const copy = await StateSnapshot.decode(wire, element, easing, host, options, async () =>
                new Map([["view", watch(client, "paint")]]));
            const restored = copy.rootSnapshot.children.at(-1);
            assert.equal(restored.runtime.state.actualValues.sourceCode(), version);
            assert.equal(restored.targets.width.value(), version * 2);
            assert.equal(restored.runtime.fields.paint(), version + 1);
            assert.deepEqual(reads.sort(), ["bound", "paint", "sourceCode", "width"]);
            assert.deepEqual(calls, [0, 1, 2]);
            const state = copy.rootSnapshot.runtime.state;
            assert.equal(state.both[0], bound);
            assert.equal(state.both[1], state.recent[0]);
            assert.equal(state.firstByCallback.get(state.both[1]), "saved");
            assert.ok(state.callbacks.has(state.both[1]));
            assert.equal(JSON.stringify(wire), original);
        }
    }
});

test("repeated constant templates allocate independent mutable records on every decode", () => {
    const data = sample();
    data.cells = Array.from({ length: 220 }, () => ({
        empty: [], names: new Set(["light", "dark"]), flags: new Map([["active", false]]),
        value: { opacity: 0, width: 12, previous: undefined }
    }));
    const wire = JSON.parse(send(data, { compact: true }));
    assert.ok(wire.templates.some(([, n, fields]) => !n && fields.every(field => field[0] === "=")));
    const { cells } = read(wire);
    cells[0].empty.push(1);
    cells[0].names.clear();
    cells[0].flags.set("active", true);
    cells[0].value.width++;
    for (const other of [cells[1], read(wire).cells[0]]) {
        assert.deepEqual(other, data.cells[0]);
    }
});
