// Portable state contains data and references to client code. No source text is evaluated.
const FORMAT = "TargetJS";
const VERSION = 2;
const COMPACT_VERSION = 3;
const SHARED_VERSION = 4;
const POOLED_VERSION = 5;
const COMPLETION_VERSION = 6;
const LAYOUT_VERSION = 7;

// The renderer creates these two callbacks internally for the drawable
// surface of a logical GPU group. They are absent from the original app.
const surfaceSize = {
    width() { return this.parent.getWidth(); },
    height() { return this.parent.getHeight(); }
};

function fail(message) {
    throw new TypeError(`TargetJS snapshot: ${message}`);
}

function check(condition, message) {
    if (!condition) { fail(message); }
}

function plain(value) {
    if (!value || typeof value !== "object") {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function safeKey(key) {
    check(typeof key === "string" && key !== "__proto__", "invalid object key");
    return key;
}

function ownValue(object, key) {
    if (object === undefined || object === null) { return undefined; }
    return Object.getOwnPropertyDescriptor(object, key)?.value;
}

// TargetUtil.bindTarget keeps the original declaration on the wrapper.
function source(value) {
    return typeof value === "function" ? ownValue(value, "__targetjsSource") ?? value : value;
}

const valueTables = ["actualValues", "lastActualValues"];

// Only direct callbacks and arrays of callbacks are model values. Leave
// nested application data alone unless the application supplies bindings.
function visitValueCallbacks(model, visit) {
    for (const table of valueTables) {
        const values = model.runtime.state[table];
        if (!values) { continue; }
        for (const key of Object.keys(values)) {
            const value = ownValue(values, key);
            if (typeof value === "function") {
                visit(model, value, ["value", model.oid, table, key]);
            } else if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) {
                    const fn = ownValue(value, i);
                    if (typeof fn === "function") {
                        visit(model, fn, ["value", model.oid, table, key, String(i)]);
                    }
                }
            }
        }
    }
    for (const child of model.children) { visitValueCallbacks(child, visit); }
}

// Use stable property paths. Two closures with the same source text can have
// different captured values, so neither function names nor source hashes work.
function indexFunctions(root, bindings, easing) {
    const paths = new WeakMap();
    const fieldOwners = new WeakMap();
    const seen = new WeakSet();

    function visit(value, path) {
        value = source(value);
        if (typeof value === "function") {
            if (!paths.has(value)) {
                paths.set(value, path);
            }
            return;
        }
        if ((!plain(value) && !Array.isArray(value)) || seen.has(value)) {
            return;
        }
        seen.add(value);
        for (const key of Object.keys(value)) {
            visit(Object.getOwnPropertyDescriptor(value, key).value, [...path, key]);
        }
    }

    visit(bindings, ["bindings"]);
    for (const name of Object.getOwnPropertyNames(easing)) {
        const value = Object.getOwnPropertyDescriptor(easing, name).value;
        if (typeof value === "function") {
            visit(value, ["easing", name]);
        }
    }

    function visitModel(model) {
        visit(model.targets, ["model", model.oid]);
        fieldOwners.set(model.runtime.fields, model.oid);
        model.children.forEach(visitModel);
    }
    visitModel(root);
    // Prefer the original app declaration. Factories may also generate
    // per-instance closures (including different captures of the same i).
    function visitParticles(model) {
        const fields = model.runtime.fields;
        const handles = fields.childHandleRuntimeStates ?? [];
        function visitNode(node) {
            if (node.isGroup) {
                visit(node.targets, ["model", node.oid]);
                if (Number.isInteger(node.selfIndex)) {
                    const targets = handles[node.selfIndex]?.targets;
                    for (const key of ["width", "height"]) {
                        if (typeof targets?.[key] === "function") {
                            visit(targets[key], ["surface", key]);
                        }
                    }
                }
            }
            node.children?.forEach(visitNode);
        }
        fields.gpuLogicalTreeStates?.forEach(visitNode);
        for (const handle of handles) { visit(handle.targets, ["model", handle.oid]); }
        model.children.forEach(visitParticles);
    }
    visitParticles(root);

    // A function assigned with val() can also appear earlier in the graph,
    // for example in targetValues. Index its stable slot by identity on the
    // first miss. Ordinary snapshots never need this extra pass.
    let indexedValues = false;
    function callbackPath(fn, parent, key) {
        if (paths.has(fn)) { return paths.get(fn); }
        const oid = fieldOwners.get(parent);
        if (oid) { return ["method", oid, key]; }
        if (!indexedValues) {
            visitValueCallbacks(root, (model, fn, path) => visit(fn, path));
            indexedValues = true;
        }
        return paths.get(fn);
    }
    return callbackPath;
}

function resolveFunction(path, { bindings, easing, definitions, instances }, allowMissing = false) {
    check(Array.isArray(path), "invalid callback path");
    for (let i = 0; i < path.length; i++) {
        check(typeof path[i] === "string", "invalid callback path");
    }
    const kind = path[0], oid = path[1];
    if (kind === "value") {
        const [, , table, key, index] = path;
        check((path.length === 4 || path.length === 5) && valueTables.includes(table), "invalid value callback path");
        safeKey(key);
        if (index !== undefined) {
            check(/^(0|[1-9]\d*)$/.test(index), "invalid callback index");
        }

        // The first pass can see a callback before its model or value table
        // exists. Returning undefined queues the entire record for resolution
        // after the client has built the missing models.
        const owner = instances.get(oid);
        const state = owner && ownValue(owner, "_state");
        const values = state && ownValue(state, table);
        if (allowMissing && !values) { return undefined; }

        let value = values && ownValue(values, key);
        if (index !== undefined) {
            value = Array.isArray(value) ? ownValue(value, index) : undefined;
        }
        if (typeof value !== "function") {
            if (allowMissing) { return undefined; }
            const slot = index === undefined ? key : `${key}[${index}]`;
            fail(`missing client callback ${oid}.${table}.${slot}. Register it in App.snapshot.bindings before saving and restoring.`);
        }
        return source(value);
    }
    if (kind === "method") {
        check(path.length === 3, "invalid instance method path");
        const key = safeKey(path[2]);
        const model = instances.get(oid);
        if (allowMissing && !model) { return undefined; }
        const field = model && Object.getOwnPropertyDescriptor(model, key);
        if (!field?.enumerable || typeof field.value !== "function") {
            fail(`missing client method ${oid}.${key}. Mount the matching model or supply bindings when saving and restoring.`);
        }
        return field.value;
    }
    let value;
    if (kind === "model") {
        check(path.length >= 3 && !path.includes("__proto__"), "invalid model callback path");
        if (allowMissing && !definitions.has(oid)) { return undefined; }
        value = definitions.get(oid);
    } else if (kind === "surface") {
        value = surfaceSize;
    } else if (kind === "bindings") {
        value = bindings;
    } else {
        check(kind === "easing" && path.length === 2, "invalid callback namespace");
        value = easing;
    }
    for (let i = kind === "model" ? 2 : 1; i < path.length; i++) {
        // Only follow own data properties. Never look up globals or call getters.
        if (!value || (typeof value !== "object" && value !== easing)) {
            value = undefined;
            break;
        }
        value = source(ownValue(value, safeKey(path[i])));
    }
    if (typeof value !== "function") {
        fail(`missing client callback ${path.join(".")}. Supply its definition or bindings.`);
    }
    return value;
}

// Containers are stored once in a flat table. Special values are tagged only
// in value slots, so application arrays and objects cannot collide with tags.
function pack(data, callbackPath, compact) {
    const nodes = [];
    const seen = new WeakMap();

    function write(value, location, parent, fieldName) {
        value = source(value);
        if (value === undefined) { return compact ? [] : ["undefined"]; }
        if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
            return ["number", Object.is(value, -0) ? "-0" : String(value)];
        }
        if (typeof value === "bigint") { return ["bigint", String(value)]; }
        if (typeof value === "function") {
            const path = callbackPath(value, parent, fieldName);
            check(path, `unregistered callback at ${location}. Provide it in bindings.`);
            return ["fn", path];
        }
        check(typeof value !== "symbol", `symbol at ${location} is not portable`);
        if (value === null || typeof value !== "object") { return value; }
        if (seen.has(value)) { return compact ? [seen.get(value)] : ["ref", seen.get(value)]; }

        const index = nodes.length;
        seen.set(value, index);
        nodes.push(null);
        const item = (entry, key) => write(entry, `${location}.${key}`, value, key);
        let node;
        if (Array.isArray(value)) {
            node = ["array", Array.from(value, item)];
        } else if (value instanceof Map) {
            node = ["map", Array.from(value, ([key, val], i) => [item(key, i), item(val, i)])];
        } else if (value instanceof Set) {
            node = ["set", Array.from(value, item)];
        } else if (value instanceof Date) {
            node = ["date", value.toISOString()];
        } else if (value instanceof RegExp) {
            node = ["regexp", [value.source, value.flags, value.lastIndex]];
        } else {
            check(plain(value), `unsupported ${value.constructor?.name || "object"} at ${location}`);
            node = ["object", Object.entries(value).map(([key, val]) => [safeKey(key), item(val, key)])];
        }
        nodes[index] = node;
        return compact ? [index] : ["ref", index];
    }

    write(data, "state");
    if (!compact) { return { state: nodes }; }
    const times = compactCompleted(data.rootSnapshot, nodes, seen);
    const geometry = compactLayout(data.rootSnapshot, nodes, seen);
    const completed = [];
    const table = poolRecords(shareRecords(compactRecords(nodes, completed)));
    if (!times.length && !geometry) { return table; }
    return {
        ...table, version: geometry ? LAYOUT_VERSION : COMPLETION_VERSION,
        shapes: shareColumns(table.shapes),
        ...(times.length ? { completed, ...packTimes(times) } : {}),
        ...(geometry ? { geometry } : {})
    };
}

// Static models can repeat their position in the layout fields, actual values
// and applied transform. Retain the original slots and object identities.
// The low bits describe the source of the local position. The remaining
// flags indicate which style cache entries can be reproduced exactly.
const LOCAL = 1, RIGHT = 2, BELOW = 3, NEXT_LINE = 4;
const POSITION_MASK = 7, TRANSFORM = 8, SIZE = 16;

function visitLayout(parent, visit) {
    let previous;
    for (const child of parent.children) {
        previous = visit(child, parent.runtime.fields, previous) ? child.runtime.state.actualValues : undefined;
        visitLayout(child, visit);
    }
}

function staticModel(model) {
    const { state, fields } = model.runtime;
    return !model.gpu && !model.gpuOwnerOid && !model.usesExistingDom &&
        !state.activeTargetList?.length && !state.updatingTargetList?.length &&
        !state.passiveTargetList?.length && !state.fetchActionTargetList?.length &&
        !fields.pendingTargets?.size && !fields.animatingMap?.size && !fields.childrenUpdateFlag &&
        Object.values(state.targetValues ?? {}).every(t => t?.status === "complete");
}

// A snapshot contains one sample of a layout. Equal pixel values alone
// cannot tell us whether a position is fixed or computed from its parent.
// Recognize only simple declarations, without running a target at save time.
function layoutReturn(target) {
    const fn = source(target);
    if (typeof fn !== "function") { return; }
    const code = Function.prototype.toString.call(fn);
    const match = /^(?:function\s*)?\w*\s*\(\s*\)\s*\{\s*return\s*([^{};]+);?\s*\}$/.exec(code);
    return match?.[1].replace(/\s/g, "").replace(/'/g, '"');
}

const parentWidths = new Set([
    "this.parent.getWidth()", "this.getParent().getWidth()", 'this.getParentValue("width")', 'this.parent.val("width")'
]);
const centers = new Set(["this.getCenterX()"]);
for (const width of parentWidths) {
    centers.add(`(${width}-this.getWidth())/2`);
    centers.add(`${width}/2-this.getWidth()/2`);
}

// A fade can be in progress when a centered control is captured. Preserve
// its animation unchanged while checking the position independently.
function hasLayoutMotion(state, fields) {
    const other = key => key !== "opacity" && key !== "opacity+";
    if (state.updatingTargetList?.some(other) || state.activeTargetList?.some(other) ||
        state.passiveTargetList?.some(other) || fields.pendingTargets?.size) { return true; }
    for (const key of fields.animatingMap?.keys() ?? []) {
        if (other(key)) { return true; }
    }
    return false;
}

function pageAlignment(model, width) {
    const { state, fields } = model.runtime;
    const { actualValues: a, targetValues: values } = state;
    if (!a || a.position !== "absolute" || a.left !== 0 || !Number.isFinite(a.width) ||
        model.usesExistingDom || model.gpu || model.gpuOwnerOid || !fields.tfMap ||
        Object.keys(fields.tfMap).some(key => key !== "x" && key !== "y") ||
        fields.tfMap.x !== Math.floor(a.x) || fields.styleMap?.width !== a.width ||
        hasLayoutMotion(state, fields)) { return; }

    const { targets } = model;
    if (["width+", "x+"].some(k => values?.[k] && values[k].status !== "complete")) { return; }
    if (a.width === width && a.x === 0 && values?.width?.status === "complete" && values.width.value === width &&
        (targets.onResize === "width" || (Array.isArray(targets.onResize) && targets.onResize.includes("width"))) &&
        parentWidths.has(layoutReturn(targets.width))) { return "width"; }

    if (targets.width === a.width && a.width > 0 && a.x === (width - a.width) / 2 &&
        values?.x?.status === "complete" && values.x.value === a.x && values.width?.status === "complete" &&
        centers.has(layoutReturn(targets.x))) { return "x"; }
}

function layoutMode(model, parent, prev) {
    const { state: { actualValues: a }, fields: f } = model.runtime;
    if (!plain(a) || !Number.isFinite(a.x) || !Number.isFinite(a.y) ||
        !Number.isFinite(parent.absX) || !Number.isFinite(parent.absY) ||
        !Number.isFinite(f.absX) || !Number.isFinite(f.absY) ||
        !Object.is(f.x, a.x) || !Object.is(f.y, a.y) ||
        !Object.is(f.absX, parent.absX + a.x) || !Object.is(f.absY, parent.absY + a.y) ||
        !staticModel(model)) { return 0; }

    let mode = LOCAL;
    if (prev && Number.isFinite(prev.width) && Object.is(a.x, prev.x + prev.width) && Object.is(a.y, prev.y)) {
        mode = RIGHT;
    } else if (prev && Number.isFinite(prev.height) && Object.is(a.y, prev.y + prev.height)) {
        if (Object.is(a.x, 0)) { mode = NEXT_LINE; }
        else if (Object.is(a.x, prev.x)) { mode = BELOW; }
    }
    if (plain(f.tfMap) && Object.is(f.tfMap.x, Math.floor(a.x)) && Object.is(f.tfMap.y, Math.floor(a.y))) {
        mode |= TRANSFORM;
    }
    if (plain(f.styleMap) && Number.isFinite(a.width) && Number.isFinite(a.height) &&
        Object.is(f.styleMap.width, a.width) && Object.is(f.styleMap.height, a.height)) {
        mode |= SIZE;
    }
    return mode;
}

function compactLayout(root, nodes, seen) {
    const modes = [], slots = [];
    const claimed = new WeakSet([root.runtime.fields]);
    const positions = new Set();
    visitLayout(root, (model, parent, prev) => {
        const mode = layoutMode(model, parent, prev);
        modes.push(0);
        if (!mode) { return false; }
        const { state: { actualValues: a }, fields: f } = model.runtime;
        // Reserve actual values even when x/y are explicit. An aliased
        // style cache must never erase the source of a reconstruction.
        const rows = [
            [f, ["x", "y", "absX", "absY"]],
            [a, (mode & POSITION_MASK) === LOCAL ? [] : ["x", "y"]]
        ];
        if (mode & TRANSFORM) { rows.push([f.tfMap, ["x", "y"]]); }
        if (mode & SIZE) { rows.push([f.styleMap, ["width", "height"]]); }
        const replacements = [];
        for (const [obj, keys] of rows) {
            const row = nodes[seen.get(obj)];
            if (claimed.has(obj) || row?.[0] !== "object") { return false; }
            claimed.add(obj);
            if (!keys.length) { continue; }
            const fields = row[1].filter(([key]) => keys.includes(key));
            if (fields.length !== keys.length) { return false; }
            replacements.push(...fields);
        }
        slots.push(...replacements);
        if (positions.size < 8) {
            positions.add(f.absX);
            positions.add(f.absY);
        }
        modes[modes.length - 1] = mode;
        return true;
    });
    // Uniform or very small groups already share their constants.
    if (positions.size < 8) { return; }
    for (const field of slots) { field[1] = null; }
    return foldIndices(modes);
}

function restoreLayout(root, stream) {
    const modes = unfoldIndices(stream);
    let index = 0;
    function put(object, key, number) {
        check(plain(object) && ownValue(object, key) === null && Number.isFinite(number), "invalid static layout slot");
        object[key] = number;
    }
    visitLayout(root, (model, parent, prev) => {
        const mode = modes[index++];
        if (mode === 0) { return false; }
        const source = mode & POSITION_MASK;
        const { state: { actualValues: a }, fields: f } = model.runtime;
        check(mode > 0 && mode < 32 && source >= LOCAL && source <= NEXT_LINE &&
            plain(a) && staticModel(model) && Number.isFinite(parent.absX) && Number.isFinite(parent.absY),
            "invalid static layout");
        if (source !== LOCAL) {
            check(prev && Number.isFinite(source === RIGHT ? prev.width : prev.height), "invalid layout predecessor");
            put(a, "x", source === NEXT_LINE ? 0 : source === RIGHT ? prev.x + prev.width : prev.x);
            put(a, "y", source === RIGHT ? prev.y : prev.y + prev.height);
        }
        put(f, "x", a.x);
        put(f, "y", a.y);
        put(f, "absX", parent.absX + a.x);
        put(f, "absY", parent.absY + a.y);
        if (mode & TRANSFORM) {
            put(f.tfMap, "x", Math.floor(a.x));
            put(f.tfMap, "y", Math.floor(a.y));
        }
        if (mode & SIZE) {
            put(f.styleMap, "width", a.width);
            put(f.styleMap, "height", a.height);
        }
        return true;
    });
    check(index === modes.length, "invalid static layout count");
}

// A finished target may still supply a previous value, event history or a
// completion count to a later target. Keep the record's identity and share
// its constants through the normal shape table. Only its redundant scalar
// values and three engine timestamps need special treatment.
const clockFields = ["creationTime", "completeTime", "lastUpdate"];
const derivedFields = ["value", "actual", ...clockFields];

function visitCompleted(root, visit) {
    const visited = new WeakSet();
    function visitState(state, actualValues = state?.actualValues) {
        if (!plain(state?.targetValues)) { return; }
        for (const [key, record] of Object.entries(state.targetValues)) {
            if (record?.status !== "complete" || visited.has(record)) { continue; }
            visited.add(record);
            // The actual value of e.g. width$$ or width+ is held under width.
            const name = key.replace(/^_/, "").replace(/\+?\$*$/, "");
            visit(record, ownValue(actualValues, name));
        }
    }
    function walk(model) {
        visitState(model.runtime.state);
        if (model.gpu) {
            const { childHandleRuntimeStates, childActualValues } = model.runtime.fields;
            childHandleRuntimeStates.forEach((handle, i) => visitState(handle, childActualValues[i]));
        }
        model.children.forEach(walk);
    }
    walk(root);
}

function compactCompleted(root, nodes, seen) {
    const rows = [];
    const times = [];
    visitCompleted(root, (record, value) => {
        const row = nodes[seen.get(record)];
        if (row?.[0] !== "object" || !Object.is(record.actual, value) || !Object.is(record.value, value) ||
            (value !== null && (typeof value === "object" || typeof value === "function")) ||
            !derivedFields.every(key => Object.hasOwn(record, key)) ||
            !clockFields.every(key => Number.isFinite(record[key]) && !Object.is(record[key], -0)) ||
            row[1].some(([, token]) => token?.[0] === "fn")) { return; }
        rows.push(row);
        for (const key of clockFields) { times.push(record[key]); }
    });
    // Small batches rarely pay for a separate table. Identical clocks
    // already collapse to constants in the ordinary compact shape.
    if (rows.length < 16 || times.every((time, i) => time === times[i % clockFields.length])) { return []; }
    for (const row of rows) {
        row[0] = "completed";
        // Keep field order and the table slot, including references from
        // other objects. Never edit the model or its in-memory checkpoint.
        for (const field of row[1]) {
            if (derivedFields.includes(field[0])) { field[1] = []; }
        }
    }
    return times;
}

// A single browser tick can finish many targets. Delta-code the sorted
// clocks only when scaling by a power of two is exact, including on a page
// that was already resumed and has rebased (possibly negative) timestamps.
const clockScale = 2 ** 20;

function differences(values) {
    return foldIndices(values.map((value, i) => value - (values[i - 1] ?? 0)));
}

function packTimes(times) {
    const sorted = [...new Set(times)].sort((a, b) => a - b);
    const ids = new Map(sorted.map((time, i) => [time, i]));
    const ticks = sorted.map(time => time * clockScale);
    const exact = ticks.every(Number.isSafeInteger) && Number.isSafeInteger(ticks.at(-1) - ticks[0]);
    const clocks = differences(times.map(time => ids.get(time)));
    return exact ? { ticks: differences(ticks), clocks } : { times: sorted, clocks };
}

function restoreCompleted(root, records, snapshot) {
    let time = 0, id = 0, offset = 0;
    check((snapshot.ticks === undefined) !== (snapshot.times === undefined), "invalid completion time table");
    const times = snapshot.ticks === undefined ? snapshot.times : unfoldIndices(snapshot.ticks).map(delta => {
        time += delta;
        check(Number.isSafeInteger(time), "invalid completion time");
        return time / clockScale;
    });
    check(Array.isArray(times) && times.every((t, i) => Number.isFinite(t) && (!i || t > times[i - 1])),
        "invalid completion times");
    const clocks = unfoldIndices(snapshot.clocks);
    check(records.size && clocks.length === records.size * clockFields.length, "invalid completion clock count");
    visitCompleted(root, (record, value) => {
        if (!records.delete(record)) { return; }
        check((value === null || (typeof value !== "object" && typeof value !== "function")) &&
            derivedFields.every(key => Object.hasOwn(record, key) && record[key] === undefined), "invalid completed record");
        record.value = record.actual = value;
        for (const key of clockFields) {
            id += clocks[offset++];
            check(id >= 0 && id < times.length, "invalid completion clock");
            record[key] = times[id];
        }
    });
    check(!records.size, "unattached completed record");
}

// Completed and running targets often have the same core fields with
// different optional tails. Share the overlapping column lists, too.
function shareColumns(shapes) {
    const constantIds = new Map();
    const constants = [];
    const columns = [];
    for (const fields of shapes) {
        for (const field of fields) {
            if (!Array.isArray(field)) {
                columns.push(field);
                continue;
            }
            const key = JSON.stringify(field);
            if (!constantIds.has(key)) {
                constantIds.set(key, constants.length);
                constants.push(field);
            }
            columns.push(-1 - constantIds.get(key));
        }
    }
    const packed = {
        lengths: shapes.map(fields => fields.length),
        constants,
        columns: foldIndices(columns)
    };
    return JSON.stringify(packed).length < JSON.stringify(shapes).length ? packed : shapes;
}

function readColumns({ lengths, constants, columns }) {
    check(Array.isArray(lengths) && Array.isArray(constants), "invalid column table");
    let offset = 0;
    const fields = unfoldIndices(columns).map(id => {
        if (id >= 0) { return id; }
        const field = constants[-1 - id];
        check(Array.isArray(field), "invalid column constant");
        return field;
    });
    const shapes = lengths.map(size => {
        check(Number.isInteger(size) && size >= 0 && offset + size <= fields.length, "invalid column count");
        const row = fields.slice(offset, offset + size);
        offset += size;
        return row;
    });
    check(offset === fields.length, "unused columns");
    return shapes;
}

// A shape describes an ordered list of fields. Store each field name once.
// A column shared by every record of the same shape can live in the shape
// itself. References stay in their original slots, preserving object identity.
function compactRecords(state, completed) {
    const keys = new Map();
    const shapes = [];
    const byKeys = new Map();
    const groups = [];
    for (const node of state) {
        const done = node[0] === "completed";
        if (!done && node[0] !== "object") { continue; }
        const fields = node[1].map(([key]) => {
            if (!keys.has(key)) { keys.set(key, keys.size); }
            return keys.get(key);
        });
        const signature = (done ? "c" : "") + fields.join(",");
        if (!byKeys.has(signature)) {
            if (done) { completed.push(shapes.length); }
            byKeys.set(signature, shapes.length);
            shapes.push(fields);
            groups.push([]);
        }
        const id = byKeys.get(signature);
        node[0] = id;
        node[1] = node[1].map(([, value]) => value);
        groups[id].push(node);
    }
    groups.forEach((rows, id) => {
        if (rows.length < 2) { return; }
        const fields = shapes[id];
        fields.forEach((key, i) => {
            const value = rows[0][1][i];
            const fixed = Array.isArray(value)
                ? value.length === 0 && rows.every(row => Array.isArray(row[1][i]) && row[1][i].length === 0)
                : rows.every(row => row[1][i] === value);
            if (fixed) { fields[i] = [key, value]; }
        });
        for (const row of rows) {
            row[1] = row[1].filter((_, i) => !Array.isArray(fields[i]));
        }
    });
    return { keys: [...keys.keys()], shapes, state };
}

// Compact v4 shares the layout and constants of repeated records. A
// template represents wire tokens only. Unpack still creates a separate
// object for every row and resolves callbacks against the row's own model.
function shareRecords(table) {
    const rows = table.state;
    if (rows.length < 256) { return table; }
    const groups = new Map();
    const frequency = new Map();
    for (const [, values] of rows) {
        if (!Array.isArray(values)) { continue; }
        for (const v of values) {
            if (typeof v === "string" && v.length < 64) {
                frequency.set(v, (frequency.get(v) ?? 0) + 1);
            }
        }
    }
    // Split identical shapes when their common constants or relative
    // references differ. Distinct closure owners remain row parameters.
    function signatureOf(v, index, values) {
        if (Array.isArray(v)) {
            if (!v.length) { return "u"; }
            if (v.length === 1) { return "r" + (v[0] - index); }
            if (v[0] === "fn") { return "f" + v[1].slice(2).join("."); }
            return "t";
        }
        if (typeof v === "number") { return v === 0 || v === 1 ? String(v) : "n" + values.indexOf(v); }
        if (typeof v === "string" && v.length < 64 && (values.length <= 8 || frequency.get(v) >= 100)) {
            return frequency.get(v) >= 32 ? "=" + v : "s";
        }
        return "";
    }
    for (let i = 0; i < rows.length; i++) {
        const [kind, values] = rows[i];
        if (!Array.isArray(values) || kind === "regexp") { continue; }
        if (values.length > 128) { continue; }
        const cells = kind === "map" ? values.flat() : values;
        const signature = kind + ":" + cells.length + ":" + cells.map(v => signatureOf(v, i, cells)).join("|");
        const group = groups.get(signature) ?? [];
        group.push(i);
        groups.set(signature, group);
    }

    const templates = [];
    for (const indices of groups.values()) {
        if (indices.length < 2) { continue; }
        const [kind, first] = rows[indices[0]];
        const args = [];
        const tokens = indices.map(i => kind === "map" ? rows[i][1].flat() : rows[i][1]);
        const parameter = column => {
            // E.g. five callbacks on one record all use the same owner.
            const id = args.findIndex(other => column.every((v, i) => v === other[i]));
            if (id >= 0) { return id; }
            return args.push(column) - 1;
        };
        const pattern = (kind === "map" ? first.flat() : first).map((value, col) => {
            const column = tokens.map(row => row[col]);
            if (column.every(v => v === value)) { return ["=", value]; }
            if (Array.isArray(value)) {
                if (value.length === 1) {
                    const offset = value[0] - indices[0];
                    if (column.every((v, i) => Array.isArray(v) && v.length === 1 && v[0] === indices[i] + offset)) {
                        return ["+", offset];
                    }
                }
                if (value[0] === "fn") {
                    const [namespace, , ...path] = value[1];
                    if ((namespace === "method" || namespace === "model" || namespace === "value") &&
                        column.every(v => v?.[0] === "fn" && v[1][0] === namespace &&
                            v[1].length === value[1].length && path.every((key, i) => key === v[1][i + 2]))) {
                        return ["fn", parameter(column.map(v => v[1][1])), namespace, ...path];
                    }
                }
                if (column.every(v => Array.isArray(v) && v.length === value.length && v.every((x, i) => x === value[i]))) {
                    return ["=", value];
                }
            }
            return parameter(column);
        });
        const id = templates.length;
        const template = [kind, args.length, pattern];
        const encoded = indices.map((_, i) => args.length ? [-1 - id, ...args.map(column => column[i])] : id);
        // Even two instances can share a lengthy callback declaration.
        if (indices.length < 4 && JSON.stringify(template).length + JSON.stringify(encoded).length >=
            JSON.stringify(indices.map(index => rows[index])).length) { continue; }
        templates.push(template);
        indices.forEach((index, i) => { rows[index] = encoded[i]; });
    }
    return templates.length ? { ...table, version: SHARED_VERSION, templates } : table;
}

// Version 5 stores the row order separately from template arguments. Repeated
// lists of model properties can then share a layout even if every value differs.
// A pair copies a short span of previous integers, never another instruction.
function foldIndices(values) {
    const last = new Map();
    const result = [];
    for (let i = 0; i < values.length;) {
        const key = values[i] + "," + values[i + 1] + "," + values[i + 2];
        const previous = last.get(key);
        last.set(key, i);
        if (previous !== undefined) {
            let count = 0;
            while (count < 256 && i + count < values.length && values[i + count] === values[previous + count]) {
                count++;
            }
            if (count >= 5) {
                result.push([i - previous, count]);
                i += count;
                continue;
            }
        }
        result.push(values[i++]);
    }
    return result;
}

function unfoldIndices(stream) {
    check(Array.isArray(stream), "invalid index stream");
    const result = [];
    for (const item of stream) {
        if (Number.isSafeInteger(item)) {
            result.push(item);
            continue;
        }
        check(Array.isArray(item) && item.length === 2, "invalid index span");
        const [offset, count] = item;
        check(Number.isSafeInteger(offset) && offset > 0 && offset <= result.length &&
            Number.isInteger(count) && count >= 5 && count <= 256, "invalid index span");
        for (let i = 0; i < count; i++) { result.push(result[result.length - offset]); }
    }
    return result;
}

function poolRecords(table) {
    const { state, templates } = table;
    if (!templates || state.length < 2048) { return table; }
    const literals = new Map();
    function intern(value) {
        if (!literals.has(value)) { literals.set(value, literals.size); }
        return literals.get(value);
    }
    const layout = [];
    const args = [];
    const rows = [];
    let refsEnd = 0;
    for (let i = 0; i < state.length; i++) {
        const row = state[i];
        if (typeof row === "number") {
            layout.push(row);
        } else if (row[0] < 0) {
            layout.push(-row[0] - 1);
            for (let col = 1; col < row.length; col++) {
                args.push(intern(row[col]));
            }
        } else if (i >= refsEnd && row[0] === "array" && row[1].length >= 5 && row[1].every((ref, j) =>
            Array.isArray(ref) && ref.length === 1 && ref[0] === i + j + 1)) {
            // A list of consecutive child references needs only its length.
            refsEnd = i + row[1].length + 1;
            layout.push(-row[1].length);
        } else {
            layout.push(-1);
            rows.push(row);
        }
    }
    // Long text such as a fetched file can occur in otherwise unique
    // records, e.g. the loader, a model value and a displayed code listing.
    const raw = rows.map(row => mapRawValues(row, value =>
        typeof value === "string" && value.length >= 64 ? ["text", intern(value)] : value));
    const pooled = { state: raw, layout: foldIndices(layout), args: foldIndices(args), literals: [...literals.keys()] };
    if (JSON.stringify(pooled).length >= JSON.stringify(state).length) { return table; }
    return { ...table, version: POOLED_VERSION, ...pooled };
}

function mapRawValues(row, transform) {
    const [kind, values] = row;
    if (kind === "array" || kind === "set" || Number.isInteger(kind)) {
        check(Array.isArray(values), "invalid pooled values");
        return [kind, values.map(transform)];
    }
    return row;
}

function unpoolRecords({ state, layout, args, literals, templates }) {
    check(Array.isArray(state) && Array.isArray(literals) && Array.isArray(templates), "invalid pooled records");
    const order = unfoldIndices(layout);
    const values = unfoldIndices(args);
    let raw = 0, arg = 0, refsEnd = 0;
    const rows = order.map((kind, index) => {
        if (kind === -1) {
            const row = state[raw++];
            check(Array.isArray(row) && row.length === 2 && (typeof row[0] === "string" ||
                (Number.isInteger(row[0]) && row[0] >= 0)), "invalid pooled record");
            return mapRawValues(row, token => {
                if (!Array.isArray(token) || token[0] !== "text") { return token; }
                const id = token[1];
                check(token.length === 2 && Number.isInteger(id) && id >= 0 && id < literals.length &&
                    typeof literals[id] === "string", "invalid pooled text");
                return literals[id];
            });
        }
        if (kind < 0) {
            // Only encode disjoint spans so their total size is bounded by
            // the number of rows, even with malformed input.
            check(kind <= -5 && index >= refsEnd && index - kind < order.length, "invalid reference list");
            refsEnd = index - kind + 1;
            return ["array", Array.from({ length: -kind }, (_, i) => [index + i + 1])];
        }
        const width = templates[kind]?.[1];
        check(Number.isInteger(width) && width >= 0 && width <= 256 && arg + width <= values.length, "invalid pooled template");
        if (!width) { return kind; }
        const row = [-1 - kind];
        for (let i = 0; i < width; i++) {
            const id = values[arg++];
            check(id >= 0 && id < literals.length, "invalid pooled argument");
            row.push(literals[id]);
        }
        return row;
    });
    check(arg === values.length && raw === state.length, "unused pooled data");
    return rows;
}

function expandRecords({ state, templates, shapes }) {
    check(Array.isArray(state) && Array.isArray(templates) && templates.length <= state.length, "invalid template table");
    const readers = templates.map(template => {
        check(Array.isArray(template) && template.length === 3, "invalid template");
        const [kind, count, pattern] = template;
        check((Number.isInteger(kind) && shapes[kind]?.width === pattern?.length) ||
            kind === "array" || kind === "map" || kind === "set", "invalid template kind");
        check(Array.isArray(pattern) && pattern.length <= 256 && Number.isInteger(count) && count >= 0 && count <= pattern.length &&
            (kind !== "map" || pattern.length % 2 === 0), "invalid template width");
        const slot = id => {
            check(Number.isInteger(id) && id >= 0 && id < count, "invalid template argument");
            return id + 1;
        };
        const fields = pattern.map(field => {
            if (Number.isInteger(field)) {
                const index = slot(field);
                return row => row[index];
            }
            check(Array.isArray(field), "invalid template token");
            const [tag, value, namespace, ...keys] = field;
            if (tag === "=" && field.length === 2) { return () => value; }
            if (tag === "+" && field.length === 2 && Number.isInteger(value)) {
                return (_, i) => [i + value];
            }
            check(tag === "fn" && ["method", "model", "value"].includes(namespace) && keys.length,
                "invalid template callback");
            const index = slot(value);
            return row => ["fn", [namespace, row[index], ...keys]];
        });
        // A constant template has no arguments or row-relative references.
        // Share only the wire tokens. unpack still allocates each instance.
        const fixed = !count && !pattern.some(field => field[0] === "+");
        let rowTokens;
        return (row, i) => {
            check(count ? row.length === count + 1 : Number.isInteger(row), "invalid template row");
            if (rowTokens) { return rowTokens; }
            const values = [];
            if (kind === "map") {
                for (let j = 0; j < fields.length; j += 2) {
                    values.push([fields[j](row, i), fields[j + 1](row, i)]);
                }
            } else {
                for (const get of fields) { values.push(get(row, i)); }
            }
            const tokens = [kind, values];
            if (fixed) { rowTokens = tokens; }
            return tokens;
        };
    });
    return state.map((row, i) => {
        if (Array.isArray(row) && !(Number.isInteger(row[0]) && row[0] < 0)) { return row; }
        const id = Array.isArray(row) ? -row[0] - 1 : row;
        check(Number.isInteger(id) && id >= 0 && id < readers.length, "invalid template reference");
        return readers[id](row, i);
    });
}

function readShapes({ version, keys, shapes }) {
    if (version >= COMPLETION_VERSION && plain(shapes)) { shapes = readColumns(shapes); }
    check(Array.isArray(keys) && Array.isArray(shapes), "missing compact tables");
    keys.forEach(safeKey);
    return shapes.map(fields => {
        check(Array.isArray(fields), "invalid field list");
        const names = new Set();
        let width = 0;
        const columns = fields.map(field => {
            const fixed = Array.isArray(field);
            const id = fixed ? field[0] : field;
            check(Number.isInteger(id) && id >= 0 && id < keys.length && !names.has(keys[id]), "invalid field ID");
            names.add(keys[id]);
            if (fixed) {
                const value = field[1];
                check(field.length === 2 && (value === null || ["string", "boolean", "number"].includes(typeof value) ||
                    (Array.isArray(value) && value.length === 0)), "invalid constant");
                return { key: keys[id], value: Array.isArray(value) ? undefined : value, slot: -1 };
            }
            return { key: keys[id], slot: width++ };
        });
        return { columns, width };
    });
}

// A collection may have removed the saved children by the time JSON is
// restored. Rebuild only their missing definitions from the mounted client.
// A factory's index comes from its recorded actions, never from an OID suffix
// or the current order of the remaining siblings.
function recoverChildDefinitions(parent, missing, context) {
    const { definitions, instances } = context;
    const children = new Map();
    for (const child of parent.children) {
        if (missing.has(child.oid)) { children.set(child.oid, child); }
        if (child.children.length) { recoverChildDefinitions(child, missing, context); }
    }
    const live = instances.get(parent.oid);
    const targets = definitions.get(parent.oid);
    if (!children.size || !live || live.type !== parent.type || !plain(targets)) { return; }

    for (const [key, target] of Object.entries(parent.runtime.state.targetValues ?? {})) {
        if (!/^(?:children|addChildren)\$*$/.test(key) || !Array.isArray(target?.childAction)) { continue; }
        let declaration = ownValue(targets, key);
        if (!plain(declaration)) { continue; }
        const savedFactory = parent.targets[key]?.value;
        // A DOM fallback wraps nested child factories. The server may have
        // indexed the original through the enclosing children array instead.
        // Only accept the very same client callback in the same child slot.
        if (ownValue(declaration, "renderer") === "dom" && !parent.targets[key]?.renderer) {
            const outer = ownValue(live, "parent");
            const list = ownValue(ownValue(outer, "targetDefinitions"), "children");
            const index = ownValue(outer, "allChildrenList")?.indexOf(live);
            if (Array.isArray(list) && index >= 0) {
                const original = ownValue(ownValue(list, index), key);
                if (plain(original) && source(ownValue(original, "value")) === savedFactory) {
                    declaration = original;
                }
            }
        }
        const factory = source(ownValue(declaration, "value"));
        if (typeof factory !== "function" || factory !== savedFactory) { continue; }

        // Only a single instances batch or one object per cycle has a
        // reliable index. Other producers still require explicit definitions.
        const actions = target.childAction;
        const batch = Object.hasOwn(declaration, "instances");
        if (batch) {
            if (target.executionCount !== 1 || target.cycle !== 0 || !Array.isArray(target.value) ||
                target.value.length !== actions.length || factory.length > 2) { continue; }
        } else if (target.executionCount !== actions.length || target.cycle !== actions.length - 1 ||
            !plain(target.value) || factory.length > 1) { continue; }

        actions.forEach((action, index) => {
            const child = children.get(action?.__targetjsTModelRef);
            if (!child || definitions.has(child.oid)) { return; }
            const producedHere = Object.values(child.targetRuntime ?? {}).some(runtime =>
                runtime?.originalTargetName === key && runtime.originalTModel?.__targetjsTModelRef === parent.oid);
            if (!producedHere) { return; }
            const definition = batch ? factory.call(live, index, 0) : factory.call(live, index);
            if (plain(definition)) { definitions.set(child.oid, definition); }
        });
    }
}

function unpack(nodes, context, shapes, completion) {
    const records = new Set();
    check(Array.isArray(nodes) && nodes.length, "missing state table");
    const values = nodes.map(node => {
        check(Array.isArray(node) && node.length === 2, "invalid state node");
        const [kind, data] = node;
        if (kind === "date") {
            check(typeof data === "string" && Number.isFinite(Date.parse(data)), "invalid date");
            return new Date(data);
        }
        check(Array.isArray(data), "invalid node payload");
        if (shapes && Number.isInteger(kind)) {
            check(kind >= 0 && kind < shapes.length && data.length === shapes[kind].width, "invalid compact row");
            const value = {};
            if (completion?.has(kind)) { records.add(value); }
            return value;
        }
        switch (kind) {
            case "array": return [];
            case "set": return new Set();
            case "map": return new Map();
            case "object": return {};
            case "regexp": {
                const result = new RegExp(data[0], data[1]);
                result.lastIndex = data[2];
                return result;
            }
            default: throw new TypeError("TargetJS snapshot: invalid node type");
        }
    });
    // A reference can appear in the parent's lastValue before its child's
    // definition. Defer just those records until the tree has been validated.
    let missing = new Set();
    let pending = new Set();
    const slots = new Map();
    function read(token, deferIndex) {
        if (token === null || typeof token === "boolean" || typeof token === "string" || typeof token === "number") {
            return token;
        }
        check(Array.isArray(token), "invalid state token");
        if (shapes && token.length <= 1) {
            if (!token.length) { return undefined; }
            check(Number.isInteger(token[0]) && token[0] >= 0 && token[0] < values.length, "invalid reference");
            return values[token[0]];
        }
        const [kind, data] = token;
        switch (kind) {
            case "ref":
                check(Number.isInteger(data) && data >= 0 && data < values.length, "invalid reference");
                return values[data];
            case "fn": {
                const fn = resolveFunction(data, context, deferIndex !== undefined);
                if (!fn) {
                    missing.add(data[1]);
                    pending.add(deferIndex);
                    if (data[0] === "value" && data[2] === "actualValues") {
                        const keys = slots.get(data[1]) ?? new Set();
                        keys.add(data[3]);
                        slots.set(data[1], keys);
                    }
                }
                return fn;
            }
            case "undefined": return undefined;
            case "bigint": return BigInt(data);
            case "number":
                check(["NaN", "-0", "Infinity", "-Infinity"].includes(data), "invalid number");
                return Number(data);
            default: throw new TypeError("TargetJS snapshot: invalid value type");
        }
    }

    function fill(index, defer = false, retry = false) {
        const deferIndex = defer ? index : undefined;
        const [kind, data] = nodes[index];
        const value = values[index];
        if (kind === "array") {
            for (let i = 0; i < data.length; i++) {
                if (retry && (data[i]?.[0] !== "fn" || value[i] !== undefined)) { continue; }
                value[i] = read(data[i], deferIndex);
            }
        } else if (kind === "set") {
            value.clear();
            data.forEach(entry => value.add(read(entry, deferIndex)));
        } else if (kind === "map") {
            value.clear();
            for (const [key, val] of data) { value.set(read(key, deferIndex), read(val, deferIndex)); }
        } else if (kind === "object") {
            for (const [key, val] of data) {
                if (retry && (val?.[0] !== "fn" || value[key] !== undefined)) { continue; }
                value[safeKey(key)] = read(val, deferIndex);
            }
        } else if (shapes && Number.isInteger(kind)) {
            for (const column of shapes[kind].columns) {
                if (column.slot < 0) {
                    if (!retry) { value[column.key] = column.value; }
                    continue;
                }
                const token = data[column.slot];
                // A callback can share a row with already restored geometry.
                if (retry && (token?.[0] !== "fn" || value[column.key] !== undefined)) { continue; }
                value[column.key] = read(token, deferIndex);
            }
        }
    }
    nodes.forEach((_, index) => fill(index, true));
    return {
        data: values[0], records,
        finish() {
            if (!pending.size) { return; }
            const root = values[0].rootSnapshot;
            function complete(clients) {
                if (clients && clients.size !== 0) {
                    // Resolve fresh parent factories before indexed children.
                    for (const [oid, live] of clients) {
                        if (!context.definitions.has(oid)) { context.definitions.set(oid, live.targetDefinitions); }
                        context.instances.set(oid, live);
                    }
                    // Only indexed children still missing after the client
                    // factories ran need another pass. Keep the original sets
                    // intact for recovery hooks that retain them.
                    const deferred = pending;
                    pending = new Set();
                    missing = new Set();
                    for (const index of deferred) { fill(index, true, true); }
                    if (!pending.size) { return; }
                }
                recoverChildDefinitions(root, missing, context);
                pending.forEach(index => fill(index, false, true));
            }
            const clients = slots.size && context.recoverStartup?.(root.children[0], slots, missing);
            return clients?.then ? clients.then(complete) : complete(clients);
        }
    };
}

// DomInit.initCacheDoms looks up [tgjs] by id and detaches unknown nodes.
// Reject a stale or partial page before resetting the app or touching the DOM.
function domManifest(element, ids) {
    check(element, "missing application root");
    const seen = new Set();
    return Array.from(element.querySelectorAll("[tgjs]"), node => {
        check(ids.has(node.id) && !seen.has(node.id), `unknown or duplicate DOM id '${node.id}'`);
        seen.add(node.id);
        return [node.id, node.localName];
    });
}

// The GPU renderer owns its device, canvases and queues. Only portable images
// and the particle program's data cross document boundaries.
const LAYERS = "[data-targetjs-gpu-layer], [data-targetjs-gpu-shared-layer]";
const CANVASES = "canvas[data-targetjs-gpu-children]";
const PREVIEW = "data-targetjs-gpu-preview";

function toPng(bitmap) {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context || !canvas.width || !canvas.height) {
        throw new Error("Cannot capture an empty GPU image.");
    }
    context.drawImage(bitmap, 0, 0);
    const url = canvas.toDataURL("image/png");
    if (!url.startsWith("data:image/png;base64,")) {
        throw new Error("Could not encode the GPU image.");
    }
    return url;
}

async function fromPng(url) {
    if (typeof url !== "string" || !url.startsWith("data:image/png;base64,")) {
        throw new TypeError("TargetJS snapshot: expected an embedded PNG texture.");
    }
    const image = new Image();
    image.src = url;
    await image.decode();
    return typeof createImageBitmap === "function" ? createImageBitmap(image) : image;
}

function visitHosts(model, visit) {
    if (model.gpu) { visit(model); }
    for (const child of model.children) { visitHosts(child, visit); }
}

class StateSnapshot {
    // A runtime callback can close over its owning view. Replacing that
    // object would leave the restored handler reading the old state.
    static callbackOwners(root, registry) {
        const owners = new Map();
        visitValueCallbacks(root, model => {
            if (model === root || owners.has(model.oid)) { return; }
            const live = ownValue(registry, model.oid);
            if (live && live.type === model.type && !!live.particleRenderer === !!model.gpu) {
                owners.set(model.oid, live);
            }
        });
        return owners;
    }

    // A page owns #tgjs-root. A scoped fragment contains the saved element
    // itself and has no page marker, so it cannot start a second application.
    static page({ html, ...snapshot }, resources = []) {
        const scoped = snapshot.scopeOid !== undefined;
        check(typeof html === "string" && snapshot.appOid, "HTML export needs one App or a scoped model");
        const json = JSON.stringify(snapshot).replace(/</g, "\\u003c");
        if (scoped) {
            return html + '\n<script type="application/json" data-targetjs="scope">' + json + '</script>';
        }
        check(Array.isArray(resources) && resources.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)),
            "invalid resource checksum");
        const attr = resources.length ? ' data-targetjs-resources="' + resources.join(" ") + '"' : "";
        return '<div id="tgjs-root">' + html + '</div>\n' +
            '<script id="state" type="application/json"' + attr + ' data-targetjs="state">' + json + '</script>';
    }

    static embeddedScript(root) {
        const script = root?.nextElementSibling;
        if (root?.id !== "tgjs-root" || !script?.matches('script#state[type="application/json"]')) {
            return undefined;
        }
        // Pages exported by the previous release used the "ssg" marker.
        const marker = script.getAttribute("data-targetjs");
        return marker === "state" || marker === "ssg" ? script : undefined;
    }

    static readEmbedded(script, scoped = false) {
        const snapshot = JSON.parse(script.textContent);
        check(plain(snapshot) && snapshot.format === FORMAT && (snapshot.scopeOid !== undefined) === scoped &&
            !Object.hasOwn(snapshot, "html") && !Object.hasOwn(snapshot, "domTemplate"),
            "invalid embedded page");
        return snapshot;
    }

    // Only explicit imports of trusted TargetJS exports may supply markup.
    // Embedded JSON is data only and always uses the existing page.
    static parseMarkup(html) {
        if (typeof html !== "string") {
            throw new TypeError("Missing snapshot HTML. Mount the markup and use reuseDom.");
        }
        const template = document.createElement("template");
        template.innerHTML = html;
        return template.content;
    }

    // Parse the returned string offscreen. Reuse the parsed children during
    // restore, leaving the live page untouched until all checks have passed.
    static parseHtml(text) {
        const content = StateSnapshot.parseMarkup(text);
        const [mount, script] = content.children;
        check(content.children.length === 2 &&
            Array.from(content.childNodes).every(n => n.nodeType === 1 || (n.nodeType === 3 && !n.textContent.trim())) &&
            !mount.matches("script") && !mount.querySelector("script"), "invalid HTML fragment");
        const scoped = script.matches('script[type="application/json"][data-targetjs="scope"]');
        check(scoped || StateSnapshot.embeddedScript(mount) === script, "missing state marker");
        const snapshot = StateSnapshot.readEmbedded(script, scoped);
        if (scoped) {
            check(!mount.id || mount.id === snapshot.scopeOid, "wrong scoped element");
        }
        const range = document.createRange();
        range.selectNodeContents(mount);
        return { snapshot, fragment: range.extractContents() };
    }

    // Portable serialization
    static encode(data, element, easing, { build = "", bindings = {}, compact = false } = {}, includeRoot = false) {
        const ids = StateSnapshot.validate(data);
        const root = data.rootSnapshot;
        check(typeof build === "string", "build must be a string");
        check(!element.querySelector("script"), "move scripts outside #tgjs-root before exporting");
        return {
            format: FORMAT,
            version: compact ? COMPACT_VERSION : VERSION,
            build,
            html: includeRoot ? element.outerHTML : element.innerHTML,
            dom: domManifest(element, ids),
            ...(data.scopeOid ? { scopeOid: data.scopeOid } : {}),
            appOid: data.scopeOid ?? (root.children.length === 1 ? root.children[0].oid : null),
            ...pack(data, indexFunctions(root, bindings, easing), compact)
        };
    }

    static decode(snapshot, element, easing, root, { build = "", bindings = {}, app, definitions = {}, bootstrapApp } = {}, recoverStartup) {
        if (typeof snapshot === "string") { snapshot = JSON.parse(snapshot); }
        check(snapshot?.format === FORMAT &&
            [1, VERSION, COMPACT_VERSION, SHARED_VERSION, POOLED_VERSION, COMPLETION_VERSION, LAYOUT_VERSION].includes(snapshot.version),
            "unsupported format or version");
        check(snapshot.build === build, "client build mismatch");
        check(root, "initialize TargetJS before restore");
        const models = new Map();
        const instances = new Map();
        function index(model) {
            instances.set(model.oid, model);
            models.set(model.oid, model.targetDefinitions);
            for (const handle of model.childHandles ?? []) { models.set(handle.oid, handle.targets); }
            function indexGroup(node) {
                if (!node.isGpuGroup) { return; }
                models.set(node.oid, node.targets);
                node.logicalChildren?.forEach(indexGroup);
            }
            model.gpuTreeRoots?.forEach(indexGroup);
            for (const child of model.allChildrenList ?? []) { index(child); }
            for (const { child } of ownValue(ownValue(model, "_state"), "addedChildren") ?? []) { index(child); }
        }
        index(root);
        if (bootstrapApp) {
            check(snapshot.scopeOid === undefined && snapshot.appOid === bootstrapApp.oid, "different App root");
            if (instances.get(bootstrapApp.oid) !== bootstrapApp) { index(bootstrapApp); }
        }
        if (app !== undefined) {
            check(snapshot.appOid, "supply definitions by OID for multiple application roots");
            models.set(snapshot.appOid, app);
        }
        for (const [oid, definition] of Object.entries(definitions)) {
            models.set(oid, definition);
        }
        const shapes = snapshot.version >= COMPACT_VERSION ? readShapes(snapshot) : undefined;
        const hasLayout = snapshot.version === LAYOUT_VERSION;
        const compactDone = snapshot.version === COMPLETION_VERSION || (hasLayout && snapshot.completed !== undefined);
        let completion;
        if (compactDone) {
            check(Array.isArray(snapshot.completed) && snapshot.completed.length &&
                snapshot.completed.every(id => Number.isInteger(id) && shapes[id]), "invalid completion shapes");
            completion = new Set(snapshot.completed);
        }
        const pooled = snapshot.version >= COMPLETION_VERSION ? snapshot.layout !== undefined : snapshot.version === POOLED_VERSION;
        const shared = snapshot.version >= COMPLETION_VERSION ? snapshot.templates !== undefined : snapshot.version >= SHARED_VERSION;
        const state = pooled ? unpoolRecords(snapshot) : snapshot.state;
        const nodes = shared ? expandRecords({ state, templates: snapshot.templates, shapes }) : state;
        const context = { bindings, easing, definitions: models, instances, recoverStartup };
        const { data, records, finish } = unpack(nodes, context, shapes, completion);
        const ids = StateSnapshot.validate(data);
        if (hasLayout) { restoreLayout(data.rootSnapshot, snapshot.geometry); }
        if (compactDone) { restoreCompleted(data.rootSnapshot, records, snapshot); }
        check(data.scopeOid === snapshot.scopeOid, "scope mismatch");
        if (data.scopeOid !== undefined) {
            check(data.scopeOid === root.oid && snapshot.appOid === root.oid, "wrong snapshot root");
            check(Array.isArray(data.rootAttributes) && data.rootAttributes.every(pair =>
                Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === "string")),
                "invalid scoped root attributes");
        }
        check(data.rootSnapshot.oid === root.oid && data.rootSnapshot.type === root.type, "root model mismatch");
        if (bootstrapApp) {
            const children = data.rootSnapshot.children;
            check(children.length === 1 && children[0].oid === bootstrapApp.oid &&
                children[0].type === bootstrapApp.type && !!children[0].gpu === !!bootstrapApp.particleRenderer,
                "incompatible App model");
        }
        const manifest = domManifest(element, ids);
        check(JSON.stringify(manifest) === JSON.stringify(snapshot.dom), "mounted HTML does not match the snapshot");
        const pending = finish();
        return pending ? pending.then(() => data) : data;
    }

    static validate(data) {
        check(plain(data) && Number.isFinite(data.capturedAt), "invalid capture time");
        check(plain(data.oids) && Object.values(data.oids).every(n => Number.isSafeInteger(n) && n >= 0), "invalid OID counters");
        check(Array.isArray(data.runSnapshot) && data.runSnapshot.every(run => Number.isFinite(run?.delay) && run.delay >= 0), "invalid scheduler state");
        check(plain(data.loaderSnapshot) && Array.isArray(data.loaderSnapshot.entries ?? []) &&
            Array.isArray(data.loaderSnapshot.pendingRequests ?? []), "invalid loader state");
        check(!data.loaderSnapshot.pendingRequests?.length, "wait for pending requests to finish before a portable save");
        const ids = new Set();
        function visit(model) {
            check(plain(model) && typeof model.oid === "string" && model.oid.length && typeof model.type === "string", "invalid TModel");
            check(!ids.has(safeKey(model.oid)), `duplicate model ${model.oid}`);
            ids.add(model.oid);
            check(plain(model.targets) && plain(model.runtime?.state) && plain(model.runtime.fields) && Array.isArray(model.children),
                `invalid runtime for ${model.oid}`);
            const producers = model.runtime.state.callbackTargets;
            if (producers !== undefined) {
                check(producers instanceof Map, "invalid callback producer map");
                for (const [slot, key] of producers) {
                    check(typeof slot === "string" && typeof key === "string", "invalid callback producer");
                }
            }
            if (model.gpu) {
                const fields = model.runtime.fields;
                check(typeof model.gpu.texture === "boolean" && Array.isArray(model.gpu.surfaces) &&
                    model.gpu.surfaces.every(id => typeof id === "string"), "invalid GPU metadata");
                const count = fields.childHandleRuntimeStates?.length;
                check(Array.isArray(fields.childHandleRuntimeStates) &&
                    [fields.childActualValues, fields.childRuntimePrograms, fields.childRuntimeStates]
                        .every(items => Array.isArray(items) && items.length === count),
                    `incomplete GPU state for ${model.oid}`);
            }
            model.children.forEach(visit);
        }
        visit(data.rootSnapshot);
        check(Array.isArray(data.visibleOids) && data.visibleOids.every(id => typeof id === "string"), "invalid visibility list");
        return ids;
    }

    // Only the HTML preview gets fluid CSS. The memory checkpoint and the
    // portable data keep their exact saved numbers, including animation state.
    static preparePageLayout(root, saved, markup) {
        let nodes;
        function project(parent, width) {
            for (const child of parent.children) {
                const key = pageAlignment(child, width);
                if (!key) { continue; }
                markup ??= { clone: root.cloneNode(true), canvases: [] };
                nodes ??= new Map(Array.from(markup.clone.querySelectorAll("[tgjs]"), el => [el.id, el]));
                const el = nodes.get(child.oid);
                if (!el || el.parentElement !== nodes.get(parent.oid) || el.style?.left !== "0px" ||
                    el.style.width !== `${Math.floor(child.runtime.state.actualValues.width)}px` ||
                    el.style.position !== "absolute" || el.hasAttribute("data-tj-layout")) { continue; }

                if (key === "width") {
                    el.style.width = "100%";
                    project(child, width);
                } else {
                    // Keep the saved transform. Offset its rendered center
                    // against the containing block, including pixel rounding.
                    const { fields, state } = child.runtime;
                    const center = fields.tfMap.x + Math.floor(state.actualValues.width) / 2;
                    el.style.left = `calc(50% - ${center}px)`;
                }
                el.setAttribute("data-tj-layout", key);
            }
        }
        function visit(model) {
            const { fields, state } = model.runtime;
            const width = fields.domIslandSize?.width;
            if (state.actualValues?.domIsland && state.actualValues.width === "100%" &&
                Number.isFinite(width) && width > 0) {
                project(model, width);
            }
            for (const child of model.children) { visit(child); }
        }
        visit(saved);
        return markup;
    }

    // GPU capture
    // A shared canvas may appear on several renderers. Its owner draws
    // the entire stack once, including layers separated by DOM content.
    static *getGpuLayers(models) {
        for (const model of models) {
            const renderer = model.particleRenderer;
            if (!renderer?.canvas || renderer.sharedGpuOwner) { continue; }
            if (!(model.gpuChildrenEnabled || model.hasGpuPresentation?.())) { continue; }
            const shared = !!renderer.sharedGpuMembers?.size;
            yield { id: model.oid, canvas: renderer.canvas, renderer, shared };
            if (shared) {
                for (const [key, layer] of renderer.sharedGpuLayers ?? []) {
                    yield { id: model.oid + ":layer:" + key, canvas: layer.canvas, renderer, shared };
                }
            }
        }
    }

    // Save canvas positions before the asynchronous GPU readback. Never
    // mutate the rendered application while generating the server HTML.
    static prepareGpuMarkup(root, models) {
        const live = [...root.querySelectorAll(CANVASES)];
        if (!live.length) { return; }
        const clone = root.cloneNode(true);
        const copies = clone.querySelectorAll(CANVASES);
        const owners = new Map();
        for (const { id, canvas } of StateSnapshot.getGpuLayers(models)) {
            owners.set(canvas, id);
        }
        return { clone, canvases: live.map((c, i) => [copies[i], owners.get(c)]) };
    }

    static writeGpuImages(snapshot, checkpoint, markup, includeRoot = false) {
        if (markup) {
            for (const [canvas, oid] of markup.canvases) {
                const layer = canvas.closest(LAYERS) || canvas;
                const bitmap = checkpoint.gpuVisuals[oid]?.bitmap;
                if (!bitmap) {
                    layer.remove();
                    continue;
                }
                const image = document.createElement("img");
                image.alt = "";
                image.style.cssText = canvas.style.cssText;
                image.width = bitmap.width;
                image.height = bitmap.height;
                image.src = toPng(bitmap);
                canvas.replaceWith(image);
                (layer === canvas ? image : layer).setAttribute(PREVIEW, oid);
            }
            snapshot.html = includeRoot ? markup.clone.outerHTML : markup.clone.innerHTML;
        }
        const sources = Object.create(null);
        visitHosts(checkpoint.rootSnapshot, model => {
            if (!model.gpu.texture) { return; }
            const source = checkpoint.explodeSources[model.oid];
            if (!source) {
                throw new Error(`TargetJS cannot capture the explosion texture for ${model.oid}.`);
            }
            sources[model.oid] = toPng(source);
        });
        if (Object.keys(sources).length) { snapshot.gpuSources = sources; }
    }

    // GPU restoration
    static async prepareGpuRestore(checkpoint, snapshot, util) {
        const textures = [];
        let needsGpu = false;
        visitHosts(checkpoint.rootSnapshot, model => {
            if (model.gpu.texture) { textures.push(model.oid); }
            if (model.runtime.fields.gpuChildrenEnabled || model.gpu.surfaces.length || model.gpu.texture) {
                needsGpu = true;
            }
        });
        if (needsGpu && (util.webGpuDeviceFailed || (!util.webGpuAvailable && !await util.initWebGpu?.()))) {
            throw new Error("TargetJS cannot resume this snapshot without WebGPU.");
        }
        checkpoint.explodeSources = Object.create(null);
        // Decode before stop/reset. The caller frees partial results on failure.
        for (const oid of textures) {
            checkpoint.explodeSources[oid] = await fromPng(snapshot.gpuSources?.[oid]);
        }
    }

    static removeStaleGpuLayers(root) {
        const previews = [...root.querySelectorAll(`[${PREVIEW}]`)];
        for (const layer of root.querySelectorAll(LAYERS)) {
            if (!layer.hasAttribute(PREVIEW)) { layer.remove(); }
        }
        // Give fresh renderer layers their own mount points.
        for (const layer of previews) {
            layer.removeAttribute("data-targetjs-gpu-layer");
            layer.removeAttribute("data-targetjs-gpu-shared-layer");
        }
        return previews;
    }

    static async reconnectGpu(model, source) {
        const solidFragments = model.explodeChildrenState && !source;
        const surfacesOnly = !model.gpuChildrenEnabled && model.gpuSurfaceModels?.size;
        if (!solidFragments && !surfacesOnly) {
            return model.restoreRuntimeDomDerivedState(source);
        }
        // Solid-color fragments deliberately have no source image. The usual
        // restoreExplodeTexture path would wait for a texture that never existed.
        try {
            if (!model.hasDom()) { return false; }
            await model.waitForLayoutComplete();
            if (!await model.syncParticleRenderer()) { return false; }
            model.particleRuntime.markRenderReady(model.childHandles.map(child => child.index));
            if (model.gpuSurfaceModels?.size) { model.particleRenderer.render(); }
            await model.particleRenderer.waitForPresentedFrame();
            return true;
        } finally {
            model.restoringParticleRuntime = false;
        }
    }
}

export { StateSnapshot };